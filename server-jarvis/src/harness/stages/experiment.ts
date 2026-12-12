import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { locateErrors } from "../locate-errors";
import type { ContractCommand, RecordDraft } from "./types";
import { workspaceContentHash } from "./workspace-hash";

const CAPTURE_BYTES = 4 * 1024 * 1024;
const TAIL_CHARS = 800;
const OFFLINE_PROXY = "http://127.0.0.1:9";
const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

/** Best-effort offline environment for one experiment; the base env (including PATH) is kept. */
export function noNetworkEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const key of PROXY_KEYS) env[key] = OFFLINE_PROXY;
  env.NO_PROXY = "";
  env.npm_config_offline = "true";
  env.PIP_NO_INDEX = "1";
  return env;
}

export interface SpawnBoundedInput {
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal: AbortSignal;
  stdin?: string;
  separate?: true;
  maxCaptureBytes?: number;
  /** A complete runner result starts the timeout for the next example. */
  stdoutProgress?: (chunk: Buffer) => boolean;
}

export interface SpawnBoundedResult {
  exitCode: number | null;
  output: string;
  stdout?: string;
  stderr?: string;
  timedOut: boolean;
  spawnError: string | null;
  durationMs: number;
}

function killTree(child: ChildProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  if (process.platform === "win32") {
    // taskkill /T follows the whole descendant tree; a detached child is still
    // a child, so a dev server's grandchildren cannot outlive the experiment.
    spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
  } else {
    // The POSIX child is detached into its own group so -pid reaches descendants.
    try { process.kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }
  try { process.kill(pid, "SIGKILL"); } catch { /* already gone */ }
}

/** Direct spawn (never a shell), with combined bounded capture, timeout and tree kill. */
export function spawnBounded(input: SpawnBoundedInput): Promise<SpawnBoundedResult> {
  const started = Date.now();
  const [executable, ...args] = input.argv;
  if (!executable || input.signal.aborted) {
    return Promise.resolve({
      exitCode: null,
      output: "",
      timedOut: false,
      spawnError: executable ? "aborted" : "Empty argv",
      durationMs: Date.now() - started,
    });
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    const captureLimit = input.maxCaptureBytes ?? CAPTURE_BYTES;
    let captured = 0;
    let timedOut = false;
    let spawnError: string | null = null;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;

    const finish = (exitCode: number | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort) input.signal.removeEventListener("abort", onAbort);
      resolve({
        exitCode,
        output: Buffer.concat(chunks, captured).toString("utf8"),
        ...(input.separate && {
          stdout: Buffer.concat(stdout).toString("utf8"),
          stderr: Buffer.concat(stderr).toString("utf8"),
        }),
        timedOut,
        spawnError,
        durationMs: Date.now() - started,
      });
    };

    let child: ChildProcess;
    try {
      child = spawn(executable, args, {
        cwd: input.cwd,
        env: input.env,
        shell: false,
        windowsHide: true,
        stdio: input.stdin !== undefined ? ["pipe", "pipe", "pipe"] : ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
    } catch (error) {
      spawnError = error instanceof Error ? error.message : String(error);
      finish(null);
      return;
    }

    // Keep draining both streams after the cap: a process writing more than the
    // cap must not block on a full pipe and then miss its own timeout.
    const capture = (chunk: Buffer, stream: Buffer[]): void => {
      if (captured >= captureLimit) return;
      const kept = chunk.subarray(0, captureLimit - captured);
      chunks.push(kept);
      if (input.separate) stream.push(kept);
      captured += kept.length;
    };
    const startTimer = (): void => {
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
        finish(null);
      }, input.timeoutMs);
    };
    child.stdout?.on("data", (chunk: Buffer) => {
      capture(chunk, stdout);
      if (!settled && input.stdoutProgress?.(chunk)) startTimer();
    });
    child.stderr?.on("data", (chunk: Buffer) => capture(chunk, stderr));
    if (input.stdin !== undefined && child.stdin) {
      // The child may exit before reading; a broken stdin pipe is not an error.
      child.stdin.on("error", () => { /* ignored */ });
      child.stdin.end(input.stdin);
    }
    child.on("error", (error: NodeJS.ErrnoException) => {
      spawnError = error.code ?? error.message;
      finish(null);
    });
    child.on("close", (code) => finish(code));

    startTimer();
    onAbort = () => {
      killTree(child);
      if (spawnError === null) spawnError = "aborted";
      finish(null);
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Run one contract command and turn its output into a ledger-ready draft. */
export async function runExperiment(input: {
  root: string;
  command: ContractCommand;
  signal: AbortSignal;
  contentHash?: () => Promise<string>;
}): Promise<RecordDraft> {
  // Sample the workspace before the command runs; a command that edits files
  // must still be attributed to the content it actually started from.
  const contentHash = input.contentHash
    ? await input.contentHash()
    : await workspaceContentHash(input.root);

  const result = await spawnBounded({
    argv: input.command.argv,
    cwd: input.root,
    env: noNetworkEnv(process.env),
    timeoutMs: input.command.timeoutMs,
    signal: input.signal,
  });

  const { errors, omitted } = locateErrors(result.output, input.root);
  const outcome = result.timedOut ? "timeout"
    : result.spawnError !== null ? "error"
    : result.exitCode === 0 ? "pass"
    : "fail";
  const tail = result.spawnError === "ENOENT"
    ? `Command not found: ${input.command.argv[0]}`
    : outcome === "error"
    ? `Command failed to start: ${result.spawnError}`
    : result.output.slice(-TAIL_CHARS);

  return {
    kind: "command",
    checkId: input.command.id,
    label: input.command.label,
    contentHash,
    outcome,
    exitCode: result.exitCode,
    durationMs: result.durationMs,
    errors,
    errorsOmitted: omitted,
    tail,
  };
}
