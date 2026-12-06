import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export function isolatedTestStateRoot(): string | undefined {
  // Bun's production build folds direct NODE_ENV reads. The explicit test
  // environment must still be checked at process launch in a packaged smoke.
  const { NODE_ENV: mode, JARVIS_TEST_STATE_ROOT: root } = process.env;
  return mode === "test" && root && isAbsolute(root) ? root : undefined;
}

export function jarvisStateRoot(): string {
  return isolatedTestStateRoot() ?? join(homedir(), ".openclaw", "jarvis");
}
