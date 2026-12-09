import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import type { CheckReceipt } from "./selector-contract";

const MAX_BROWSER_MS = 15_000;
export const STAGE_BROWSER_MAX_MS = 45_000;
const MAX_FILES = 96;
const MAX_FILE_BYTES = 256_000;
const MAX_TOTAL_BYTES = 2_000_000;
const MAX_ERRORS = 5;
const MAX_INTERACTION_TARGETS = 96;
const MAX_TOUCH_CONTROLS = 12;
const ALLOWED_EXTENSIONS = new Set([
  ".html", ".css", ".js", ".mjs", ".cjs", ".json", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".gif", ".ico",
  ".woff", ".woff2", ".ttf", ".otf", ".mp3", ".wav", ".ogg", ".mp4", ".webm",
]);

export interface BrowserProjectFile {
  path: string;
  text: string;
}

export interface BrowserRuntimeReceipts {
  entry: CheckReceipt;
  interaction: CheckReceipt;
  layout: CheckReceipt;
  errorSource?: { path: string; line: number; column: number };
  screenshots?: string[];
  timings?: Record<string, number>;
}

export interface BrowserLayoutElement {
  tag: string;
  id: string;
  classes: readonly string[];
  left: number;
  right: number;
  width: number;
}

export interface BrowserLayoutMeasurement {
  visualWidth: number;
  clientWidth?: number;
  deviceScaleFactor: number;
  scrollWidth: number;
  elements: readonly BrowserLayoutElement[];
}

export interface BrowserRuntimeInput {
  files: readonly BrowserProjectFile[];
  fingerprint: string;
  budgetMs: number;
  signal?: AbortSignal;
  /** Test seam; production resolves only an installed Edge or Chromium binary. */
  browserPath?: string;
  stage?: { maxMs: number; screenshotDir?: string };
}

interface SafeFile {
  path: string;
  text: string;
  bytes: number;
}

interface PageState {
  text: string;
  controls: Array<Record<string, unknown>>;
  canvases: Array<{ width: number; height: number; pixels: string[] }>;
}

interface ClickTarget {
  tag: string;
  type: string;
  id: string;
  role: string;
  index: number;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  viewportWidth: number;
  viewportHeight: number;
  disabled: boolean;
}

function receipt(
  id: "browser_entry" | "browser_interaction" | "browser_layout",
  requirementId: "R-entry" | "R-interaction" | "R-layout",
  fingerprint: string,
  outcome: CheckReceipt["outcome"],
  evidenceRef: string,
): CheckReceipt {
  return {
    verifierId: id,
    requirementIds: [requirementId],
    inputFingerprint: fingerprint,
    outcome,
    fresh: outcome === "pass",
    evidenceRef: evidenceRef.slice(0, 500),
  };
}

function missingReceipts(fingerprint: string, reason: string): BrowserRuntimeReceipts {
  return {
    entry: receipt("browser_entry", "R-entry", fingerprint, "missing", reason),
    interaction: receipt("browser_interaction", "R-interaction", fingerprint, "missing", reason),
    layout: receipt("browser_layout", "R-layout", fingerprint, "missing", reason),
  };
}

export function browserLayoutReceipt(fingerprint: string, measurement: BrowserLayoutMeasurement): CheckReceipt {
  const elements = measurement.elements.filter((element) =>
    Number.isFinite(element.left) && Number.isFinite(element.right) && Number.isFinite(element.width));
  const rightBoundary = measurement.visualWidth + 1;
  const overflowingElements = elements.filter((element) =>
    element.left < -1 || element.right > rightBoundary);
  const candidates = overflowingElements.length > 0 ? overflowingElements : elements;
  const widest = candidates.reduce<BrowserLayoutElement | undefined>(
    (current, element) => current === undefined || element.width > current.width ||
      (element.width === current.width && element.right > current.right) ? element : current,
    undefined,
  ) ?? { tag: "html", id: "", classes: [], left: 0, right: measurement.scrollWidth, width: measurement.scrollWidth };
  const name = `${widest.tag.toLowerCase()}${widest.id ? `#${widest.id}` : ""}${widest.classes.map((name) => `.${name}`).join("")}`;
  const edge = `${formatLayoutNumber(widest.right)}px`;
  const overflow = measurement.scrollWidth > rightBoundary || overflowingElements.length > 0;
  const evidence = `${formatLayoutNumber(measurement.visualWidth)}px viewport (deviceScaleFactor ${measurement.deviceScaleFactor}): ${name} right edge ${edge}, left edge ${formatLayoutNumber(widest.left)}px; document scrollWidth ${formatLayoutNumber(measurement.scrollWidth)}px.`;
  return receipt("browser_layout", "R-layout", fingerprint, overflow ? "fail" : "pass", evidence);
}

function formatLayoutNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1).replace(/\.0$/, "");
}

function safeProjectPath(value: string): string | undefined {
  const slash = value.replace(/\\/g, "/").trim();
  if (!slash || slash.startsWith("/") || /^[a-z]:\//i.test(slash) || slash.includes("\0")) return;
  const parts = slash.split("/").filter((part) => part && part !== ".");
  if (parts.some((part) => part === "..")) return;
  return parts.join("/") || undefined;
}

function boundedSnapshot(files: readonly BrowserProjectFile[]): { files: Map<string, SafeFile>; entry?: string; error?: string } {
  const candidates = new Map<string, SafeFile>();
  for (const file of files) {
    const relative = safeProjectPath(file.path);
    if (!relative) continue;
    const extension = path.posix.extname(relative).toLowerCase();
    const bytes = Buffer.byteLength(file.text, "utf8");
    if (!ALLOWED_EXTENSIONS.has(extension) || bytes > MAX_FILE_BYTES) continue;
    candidates.set(relative, { path: relative, text: file.text, bytes });
  }
  const entries = [...candidates.keys()].filter((file) => /(?:^|\/)index\.html$/i.test(file));
  if (!entries.length) return { files: new Map(), error: "No index.html entry is available to load." };
  entries.sort((a, b) => Number(a.includes("/")) - Number(b.includes("/")) || a.localeCompare(b));
  const entry = entries[0]!;
  const ordered = [candidates.get(entry)!, ...[...candidates.values()].filter((file) => file.path !== entry)
    .sort((a, b) => a.path.localeCompare(b.path))];
  const selected = new Map<string, SafeFile>();
  let total = 0;
  for (const file of ordered) {
    if (selected.size >= MAX_FILES || total + file.bytes > MAX_TOTAL_BYTES) continue;
    selected.set(file.path, file);
    total += file.bytes;
  }
  if (!selected.has(entry)) return { files: new Map(), error: "The bounded browser snapshot could not include index.html." };
  return { files: selected, entry };
}

function findBrowserExecutable(): string | undefined {
  const candidates = process.platform === "win32" ? [
    path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
  ] : process.platform === "darwin" ? [
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ] : ["/usr/bin/microsoft-edge", "/usr/bin/microsoft-edge-stable", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  for (const candidate of candidates) if (candidate && existsSync(candidate)) return candidate;
  return undefined;
}

function contentType(filePath: string): string {
  const extension = path.posix.extname(filePath).toLowerCase();
  return ({
    ".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8", ".cjs": "text/javascript; charset=utf-8", ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
    ".gif": "image/gif", ".ico": "image/x-icon", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf",
    ".otf": "font/otf", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg", ".mp4": "video/mp4", ".webm": "video/webm",
  } as Record<string, string>)[extension] ?? "application/octet-stream";
}

function createOfflineServer(files: Map<string, SafeFile>, entry: string): Server {
  const server = createServer((request, response) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      response.writeHead(405, { Allow: "GET, HEAD" }).end();
      return;
    }
    let url: URL;
    try { url = new URL(request.url ?? "/", "http://127.0.0.1"); }
    catch { response.writeHead(400).end(); return; }
    let relative: string;
    try { relative = decodeURIComponent(url.pathname.replace(/^\//, "")); }
    catch { response.writeHead(400).end(); return; }
    if (relative.toLowerCase() === "favicon.ico") { response.writeHead(204, { "Cache-Control": "no-store" }).end(); return; }
    const key = relative ? safeProjectPath(relative) : entry;
    const file = key ? files.get(key) : undefined;
    if (!file) { response.writeHead(404, { "Cache-Control": "no-store" }).end(); return; }
    response.writeHead(200, {
      "Content-Type": contentType(file.path),
      "Content-Length": String(file.bytes),
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Content-Security-Policy": [
        "default-src 'self' data: blob:",
        "script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' data: blob:",
        "font-src 'self' data:",
        "connect-src 'self'",
        "media-src 'self' data: blob:",
        "object-src 'none'",
        "frame-src 'none'",
        "worker-src 'none'",
        "form-action 'none'",
        "base-uri 'self'",
        "sandbox allow-scripts allow-same-origin",
      ].join("; "),
    });
    response.end(request.method === "HEAD" ? undefined : file.text);
  });
  server.on("upgrade", (_request, socket) => socket.destroy());
  return server;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForDevToolsPort(profile: string, deadline: number, browser: ChildProcess, signal?: AbortSignal): Promise<number> {
  const activePort = path.join(profile, "DevToolsActivePort");
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (browser.exitCode !== null) throw new Error("Browser exited before opening its local debugging port.");
    try {
      const [rawPort] = (await readFile(activePort, "utf8")).split(/\r?\n/);
      const port = Number(rawPort);
      if (Number.isInteger(port) && port > 0 && port < 65_536) return port;
    } catch { /* Edge/Chromium creates the port file after starting the profile. */ }
    await delay(50);
  }
  throw new Error("Browser did not start within the bounded runtime window.");
}

interface CdpMessage {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: Record<string, unknown>;
  error?: { message?: string };
}

class CdpSession {
  private nextId = 0;
  private readonly pending = new Map<number, { resolve(value: Record<string, unknown>): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> }>();
  private readonly listeners = new Map<string, Set<(params: Record<string, unknown>) => void>>();

  constructor(private readonly socket: WebSocket, private readonly deadline: number) {
    socket.addEventListener("message", (event) => {
      let message: CdpMessage;
      try { message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) as CdpMessage; }
      catch { return; }
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        clearTimeout(pending.timer);
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message ?? "Chrome DevTools command failed."));
        else pending.resolve(message.result ?? {});
      } else if (message.method) {
        for (const listener of this.listeners.get(message.method) ?? []) {
          try { listener(message.params ?? {}); } catch { /* Event observation cannot break the browser session. */ }
        }
      }
    });
    socket.addEventListener("close", () => this.rejectPending("Browser DevTools connection closed."));
    socket.addEventListener("error", () => this.rejectPending("Browser DevTools connection failed."));
  }

  on(method: string, listener: (params: Record<string, unknown>) => void): () => void {
    const listeners = this.listeners.get(method) ?? new Set();
    listeners.add(listener);
    this.listeners.set(method, listeners);
    return () => listeners.delete(listener);
  }

  once(method: string, timeoutMs: number): Promise<Record<string, unknown>> {
    return new Promise((resolve, reject) => {
      const remove = this.on(method, (params) => { clearTimeout(timer); remove(); resolve(params); });
      const timer = setTimeout(() => { remove(); reject(new Error(`Timed out waiting for ${method}.`)); }, timeoutMs);
    });
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 4_000): Promise<Record<string, unknown>> {
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) return Promise.reject(new Error("Browser verification budget ended."));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out running ${method}.`));
      }, Math.max(1, Math.min(timeoutMs, remaining)));
      this.pending.set(id, { resolve, reject, timer });
      try { this.socket.send(JSON.stringify({ id, method, params })); }
      catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  close(): void {
    try { this.socket.close(); } catch { /* The browser may already have exited. */ }
    this.rejectPending("Browser DevTools connection closed.");
    this.listeners.clear();
  }

  private rejectPending(message: string): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(message));
    }
    this.pending.clear();
  }
}

async function openCdpSocket(url: string, timeoutMs: number, deadline: number): Promise<CdpSession> {
  const endpoint = new URL(url);
  if (endpoint.protocol !== "ws:" || !["127.0.0.1", "localhost", "[::1]"].includes(endpoint.hostname)) {
    throw new Error("The browser debugging endpoint was not loopback.");
  }
  endpoint.hostname = "127.0.0.1";
  const socket = new WebSocket(endpoint);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => { socket.close(); reject(new Error("Timed out connecting to browser DevTools.")); }, Math.max(1, timeoutMs));
    socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
    socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Could not connect to browser DevTools.")); }, { once: true });
  });
  return new CdpSession(socket, deadline);
}

async function createPageTarget(port: number, timeoutMs: number): Promise<{ webSocketDebuggerUrl: string }> {
  const url = `http://127.0.0.1:${port}/json/new?about:blank`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: "PUT", signal: controller.signal });
    if (!response.ok) throw new Error("Browser did not create an isolated page target.");
    const target = await response.json() as { webSocketDebuggerUrl?: unknown };
    if (typeof target.webSocketDebuggerUrl !== "string") throw new Error("Browser returned no page debugging endpoint.");
    return { webSocketDebuggerUrl: target.webSocketDebuggerUrl };
  } finally { clearTimeout(timer); }
}

const STATE_EXPRESSION = `(() => {
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0;
  };
  const shorten = (value) => String(value || '').replace(/\\s+/g, ' ').trim().slice(0, 300);
  const controls = [...document.querySelectorAll('button,input,select,textarea,[role="button"],[tabindex="0"]')]
    .filter(visible).slice(0, 24).map((element) => ({
      tag: element.tagName.toLowerCase(), type: element.type || '',
      text: shorten(element.getAttribute('aria-label') || element.innerText || element.value),
      value: shorten(element.value), checked: Boolean(element.checked), disabled: Boolean(element.disabled),
      pressed: element.getAttribute('aria-pressed'), selectedIndex: Number(element.selectedIndex ?? -1),
      className: shorten(typeof element.className === 'string' ? element.className : ''),
    }));
  const canvases = [...document.querySelectorAll('canvas')].filter(visible).slice(0, 4).map((canvas) => {
    const pixels = [];
    try {
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (context && canvas.width > 0 && canvas.height > 0) {
        for (let y = 0; y < 12; y++) for (let x = 0; x < 12; x++) {
          const px = context.getImageData(Math.min(canvas.width - 1, Math.floor((x + .5) * canvas.width / 12)), Math.min(canvas.height - 1, Math.floor((y + .5) * canvas.height / 12)), 1, 1).data;
          pixels.push([px[0], px[1], px[2], px[3]].join(','));
        }
      }
    } catch { pixels.push('unreadable'); }
    return { width: canvas.width, height: canvas.height, pixels };
  });
  return JSON.stringify({ text: shorten(document.body?.innerText), controls, canvases });
})()`;

const TARGETS_EXPRESSION = `(() => {
  const visible = (element) => {
    const rect = element.getBoundingClientRect();
    const style = getComputedStyle(element);
    return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && Number(style.opacity || 1) > 0;
  };
  return [...document.querySelectorAll('button,input,select,textarea,[role="button"],canvas')]
    .map((element, index) => ({ element, index }))
    .filter(({ element }) => visible(element) && !element.disabled).slice(0, ${MAX_INTERACTION_TARGETS}).map(({ element, index }) => {
      const rect = element.getBoundingClientRect();
      return {
        tag: element.tagName.toLowerCase(), type: element.type || '', id: element.id || '', role: element.getAttribute('role') || '',
        index, viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
        text: String(element.getAttribute('aria-label') || element.innerText || element.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
        x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, width: rect.width, height: rect.height,
        disabled: Boolean(element.disabled),
      };
    });
})()`;

function parseState(value: unknown): PageState | undefined {
  if (typeof value !== "string") return;
  try {
    const parsed = JSON.parse(value) as PageState;
    if (typeof parsed.text !== "string" || !Array.isArray(parsed.controls) || !Array.isArray(parsed.canvases)) return;
    return parsed;
  } catch { return; }
}

async function evaluate(cdp: CdpSession, expression: string): Promise<unknown> {
  const response = await cdp.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true, timeout: 2_000 });
  if (response.exceptionDetails) throw new Error("Browser page could not be inspected.");
  return (response.result as { value?: unknown } | undefined)?.value;
}

async function readPageState(cdp: CdpSession): Promise<PageState | undefined> {
  return parseState(await evaluate(cdp, STATE_EXPRESSION));
}

async function readVisibleTargets(cdp: CdpSession): Promise<ClickTarget[]> {
  const rawTargets = await evaluate(cdp, TARGETS_EXPRESSION);
  return Array.isArray(rawTargets) ? rawTargets as ClickTarget[] : [];
}

async function readMobileLayout(cdp: CdpSession): Promise<BrowserLayoutMeasurement | undefined> {
  const value = await evaluate(cdp, `JSON.stringify((() => {
    const elements = [];
    for (const element of document.querySelectorAll('html,body,body *')) {
      const style = getComputedStyle(element);
      if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse' || Number(style.opacity || 1) <= 0) continue;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      // Content inside a horizontally clipping or scrolling ancestor (carousel, scroller,
      // overflow:hidden wrapper) does not widen the page: measure only its visible part.
      let left = rect.left;
      let right = rect.right;
      let fixed = style.position === 'fixed';
      for (let ancestor = element.parentElement; ancestor && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
        const ancestorStyle = getComputedStyle(ancestor);
        if (ancestorStyle.position === 'fixed') fixed = true;
        if (ancestor === document.body || ancestorStyle.overflowX === 'visible') continue;
        const box = ancestor.getBoundingClientRect();
        left = Math.max(left, box.left);
        right = Math.min(right, box.right);
      }
      if (right - left <= 0) continue;
      const viewWidth = window.visualViewport?.width ?? window.innerWidth;
      // A fixed element entirely off-screen (a closed drawer) is invisible and cannot be scrolled to.
      if (fixed && (right <= 0 || left >= viewWidth)) continue;
      elements.push({
        tag: element.tagName.toLowerCase(), id: element.id || '', classes: [...element.classList].slice(0, 8),
        left, right, width: right - left,
      });
    }
    return {
      visualWidth: window.visualViewport?.width ?? window.innerWidth, clientWidth: document.documentElement.clientWidth, deviceScaleFactor: window.devicePixelRatio,
      scrollWidth: document.documentElement.scrollWidth, elements,
    };
  })())`);
  if (typeof value !== "string") return;
  try {
    const parsed = JSON.parse(value) as BrowserLayoutMeasurement;
    if (typeof parsed.visualWidth !== "number" || typeof parsed.deviceScaleFactor !== "number" ||
        typeof parsed.scrollWidth !== "number" || !Array.isArray(parsed.elements)) return;
    return parsed;
  } catch { return; }
}

function targetKey(target: ClickTarget): string {
  return Number.isInteger(target.index) ? `dom-index:${target.index}`
    : target.id ? `id:${target.id}` : `${target.tag}:${target.role}:${target.type}:${target.text.toLowerCase()}`;
}

function targetLabel(target: ClickTarget): string {
  return target.text || (target.id ? `#${target.id}` : `${target.tag}${target.type ? ` (${target.type})` : ""}`);
}

function isButtonTarget(target: ClickTarget): boolean {
  return target.tag === "button" || target.role === "button" ||
    (target.tag === "input" && ["button", "submit", "reset"].includes(target.type));
}

async function prepareTarget(cdp: CdpSession, target: ClickTarget): Promise<ClickTarget | undefined> {
  if (!Number.isInteger(target.index) || target.index < 0 || target.index >= 10_000) return;
  const expression = `(async () => {
    const element = document.querySelectorAll('button,input,select,textarea,[role="button"],canvas')[${target.index}];
    if (!element || !element.isConnected || element.disabled) return null;
    const style = getComputedStyle(element);
    if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity || 1) <= 0) return null;
    element.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const rect = element.getBoundingClientRect();
    const left = Math.max(0, rect.left), right = Math.min(window.innerWidth, rect.right);
    const top = Math.max(0, rect.top), bottom = Math.min(window.innerHeight, rect.bottom);
    if (rect.width <= 0 || rect.height <= 0 || right <= left || bottom <= top) return null;
    const points = [
      [(left + right) / 2, (top + bottom) / 2],
      [left + Math.min(12, (right - left) / 2), top + Math.min(12, (bottom - top) / 2)],
      [right - Math.min(12, (right - left) / 2), bottom - Math.min(12, (bottom - top) / 2)],
    ];
    const point = points.find(([x, y]) => {
      const hit = document.elementFromPoint(x, y);
      return hit === element || Boolean(hit && element.contains(hit));
    });
    if (!point) return null;
    return {
      tag: element.tagName.toLowerCase(), type: element.type || '', id: element.id || '', role: element.getAttribute('role') || '',
      index: ${target.index}, text: String(element.getAttribute('aria-label') || element.innerText || element.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
      x: point[0], y: point[1], width: rect.width, height: rect.height,
      viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, disabled: Boolean(element.disabled),
    };
  })()`;
  const result = await evaluate(cdp, expression);
  return result && typeof result === "object" ? result as ClickTarget : undefined;
}

function sourceHasCoarsePointerControls(files: Map<string, SafeFile>): boolean {
  return [...files.values()].some((file) => /(?:pointer|any-pointer)\s*:\s*coarse/i.test(file.text));
}

function semanticState(state: PageState): string {
  return JSON.stringify({ text: state.text, controls: state.controls });
}

function canvasDistance(left: PageState, right: PageState): number {
  let compared = 0;
  let different = 0;
  const canvasCount = Math.max(left.canvases.length, right.canvases.length);
  for (let index = 0; index < canvasCount; index++) {
    const a = left.canvases[index];
    const b = right.canvases[index];
    if (!a || !b || a.width !== b.width || a.height !== b.height) { different += 144; compared += 144; continue; }
    const pixelCount = Math.max(a.pixels.length, b.pixels.length);
    for (let pixel = 0; pixel < pixelCount; pixel++) {
      compared++;
      if (a.pixels[pixel] !== b.pixels[pixel]) different++;
    }
  }
  return compared === 0 ? 0 : different / compared;
}

function visibleChange(idleA: PageState, idleB: PageState, afterA: PageState, afterB: PageState): boolean {
  const baselineA = semanticState(idleA);
  const baselineB = semanticState(idleB);
  const changedSemantic = semanticState(afterA) === semanticState(afterB) &&
    semanticState(afterA) !== baselineA && semanticState(afterA) !== baselineB;
  const idleMotion = canvasDistance(idleA, idleB);
  const threshold = Math.max(2 / 144, idleMotion * 1.5 + 1 / 144);
  const changesAfterInput = Math.min(canvasDistance(idleA, afterA), canvasDistance(idleB, afterA),
    canvasDistance(idleA, afterB), canvasDistance(idleB, afterB));
  return changedSemantic || changesAfterInput > threshold;
}

function stageVisibleChange(idle: readonly PageState[], afterA: PageState, afterB: PageState): boolean {
  const reference = idle[0]!;
  const stableText = idle.every((state) => state.text === reference.text);
  const stableControls = reference.controls.map((control, index) => {
    const keys = Object.keys(control).filter((key) =>
      idle.every((state) => JSON.stringify(state.controls[index]?.[key]) === JSON.stringify(control[key])));
    return keys;
  });
  const semantic = (state: PageState) => JSON.stringify({
    ...(stableText ? { text: state.text } : {}),
    controls: state.controls.map((control, index) => Object.fromEntries(
      (stableControls[index] ?? []).filter((key) => key in control).map((key) => [key, control[key]]),
    )),
  });
  const baseline = semantic(reference);
  const changedSemantic = semantic(afterA) === semantic(afterB) && semantic(afterA) !== baseline;
  let idleMotion = 0;
  for (let left = 0; left < idle.length; left++) for (let right = left + 1; right < idle.length; right++) {
    idleMotion = Math.max(idleMotion, canvasDistance(idle[left]!, idle[right]!));
  }
  const threshold = Math.max(2 / 144, idleMotion * 1.5 + 1 / 144);
  const changesAfterInput = Math.min(...idle.flatMap((state) => [canvasDistance(state, afterA), canvasDistance(state, afterB)]));
  return changedSemantic || changesAfterInput > threshold;
}

async function clickAt(cdp: CdpSession, target: ClickTarget): Promise<void> {
  const x = Math.max(1, Math.min(Math.max(1, target.viewportWidth - 1), target.x));
  const y = Math.max(1, Math.min(Math.max(1, target.viewportHeight - 1), target.y));
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y });
  await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", clickCount: 1 });
  await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", clickCount: 1 });
}

async function pressKey(cdp: CdpSession, key: string, code: string, keyCode: number): Promise<void> {
  const params = { key, code, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
  await cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyDown" });
  await cdp.send("Input.dispatchKeyEvent", { ...params, type: "keyUp" });
}

async function sampleAfterInput(cdp: CdpSession): Promise<[PageState, PageState] | undefined> {
  await delay(100);
  const first = await readPageState(cdp);
  await delay(120);
  const second = await readPageState(cdp);
  return first && second ? [first, second] : undefined;
}

async function tryVisibleInput(
  cdp: CdpSession,
  idleA: PageState,
  idleB: PageState,
  setActiveControl: (value: string | undefined) => void,
  deadline: number,
  stageMode = false,
  idleSamples: readonly PageState[] = [idleA, idleB],
): Promise<string | undefined> {
  const targets = await readVisibleTargets(cdp);
  for (const target of targets.slice(0, 4)) {
    if (Date.now() >= deadline) break;
    if (!stageMode) setActiveControl(`mouse control "${targetLabel(target)}"`);
    try {
      const positioned = await prepareTarget(cdp, target);
      if (!positioned) continue;
      if (stageMode) setActiveControl(`mouse control "${targetLabel(target)}"`);
      await clickAt(cdp, positioned);
      if (positioned.tag === "input" && !["checkbox", "radio", "button", "submit", "reset", "range"].includes(positioned.type)) {
        await pressKey(cdp, "a", "KeyA", 65);
        await cdp.send("Input.insertText", { text: "1" });
      } else if (positioned.tag === "select") {
        await pressKey(cdp, "ArrowDown", "ArrowDown", 40);
        await pressKey(cdp, "Enter", "Enter", 13);
      }
      const after = await sampleAfterInput(cdp);
      if (after && (stageMode ? stageVisibleChange(idleSamples, after[0], after[1]) : visibleChange(idleA, idleB, after[0], after[1]))) {
        const kind = positioned.tag === "canvas" ? "canvas" : positioned.tag;
        return `${kind} input changed the visible page state`;
      }
    } finally {
      setActiveControl(undefined);
    }
  }
  return;
}

async function tryKeyboardInput(
  cdp: CdpSession,
  idleA: PageState,
  idleB: PageState,
  setActiveControl: (value: string | undefined) => void,
  deadline: number,
  stageMode = false,
  idleSamples: readonly PageState[] = [idleA, idleB],
): Promise<string | undefined> {
  const keys: Array<[string, string, number]> = [
    ["ArrowLeft", "ArrowLeft", 37], ["ArrowRight", "ArrowRight", 39], ["Space", "Space", 32], ["Enter", "Enter", 13],
  ];
  for (const [key, code, keyCode] of keys) {
    if (Date.now() >= deadline) break;
    setActiveControl(`${key} keyboard input`);
    try {
      await pressKey(cdp, key === "Space" ? " " : key, code, keyCode);
      const after = await sampleAfterInput(cdp);
      if (after && (stageMode ? stageVisibleChange(idleSamples, after[0], after[1]) : visibleChange(idleA, idleB, after[0], after[1]))) return `${key} input changed the visible page state`;
    } finally {
      setActiveControl(undefined);
    }
  }
  return;
}

async function touchAt(cdp: CdpSession, target: ClickTarget): Promise<void> {
  const x = Math.max(1, Math.min(Math.max(1, target.viewportWidth - 1), target.x));
  const y = Math.max(1, Math.min(Math.max(1, target.viewportHeight - 1), target.y));
  await cdp.send("Input.dispatchTouchEvent", {
    type: "touchStart", touchPoints: [{ x, y, id: 1, radiusX: 1, radiusY: 1, force: 1 }],
  });
  await delay(50);
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

interface InputTraceEvent {
  type?: string;
  index?: number;
}

async function installInputTrace(cdp: CdpSession): Promise<void> {
  await evaluate(cdp, `(() => {
    const key = '__jarvisBrowserInputTrace';
    const selector = 'button,input,select,textarea,[role="button"],canvas';
    const trace = [];
    try { Object.defineProperty(window, key, { value: trace, configurable: true }); } catch { window[key] = trace; }
    for (const type of ['pointerdown', 'touchstart', 'click']) document.addEventListener(type, (event) => {
      const raw = event.target;
      const element = raw instanceof Element ? raw.closest(selector) : null;
      const index = element ? [...document.querySelectorAll(selector)].indexOf(element) : -1;
      trace.push({ type, index });
    }, true);
    return true;
  })()`);
}

async function inputTraceLength(cdp: CdpSession): Promise<number> {
  const value = await evaluate(cdp, "window.__jarvisBrowserInputTrace?.length ?? 0");
  return Number.isInteger(value) ? value as number : 0;
}

async function readInputTrace(cdp: CdpSession, from: number): Promise<InputTraceEvent[]> {
  const value = await evaluate(cdp, `JSON.stringify((window.__jarvisBrowserInputTrace || []).slice(${Math.max(0, Math.floor(from))}))`);
  if (typeof value !== "string") return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed as InputTraceEvent[] : [];
  } catch { return []; }
}

async function tryTouchOnlyButtons(
  cdp: CdpSession,
  desktopTargetKeys: ReadonlySet<string>,
  idleA: PageState,
  idleB: PageState,
  setActiveControl: (value: string | undefined) => void,
  pageErrorCount: () => number,
  deadline: number,
  stageMode = false,
): Promise<{ tested: string[]; changed: string[]; unreachable: string[]; total: number }> {
  const allTouchTargets = (await readVisibleTargets(cdp))
    .filter((target) => isButtonTarget(target) && !desktopTargetKeys.has(targetKey(target)));
  const touchTargets = allTouchTargets.slice(0, MAX_TOUCH_CONTROLS);
  const tested: string[] = [];
  const changed: string[] = [];
  const unreachable: string[] = [];
  for (const target of touchTargets) {
    if (Date.now() >= deadline) break;
    const label = targetLabel(target);
    if (!stageMode) setActiveControl(`touch control "${label}"`);
    try {
      const positioned = await prepareTarget(cdp, target);
      if (!positioned) { unreachable.push(label); continue; }
      if (stageMode) setActiveControl(`touch control "${label}"`);
      const traceStart = await inputTraceLength(cdp);
      const errorsBeforeInput = pageErrorCount();
      await touchAt(cdp, positioned);
      let after = await sampleAfterInput(cdp);
      const touchEvents = await readInputTrace(cdp, traceStart);
      const touchPointerDown = touchEvents.some((event) => event.type === "pointerdown" && event.index === positioned.index);
      let method = "touch";
      let fallbackEvents: InputTraceEvent[] = [];
      if (!touchPointerDown && !(after && visibleChange(idleA, idleB, after[0], after[1])) &&
          pageErrorCount() === errorsBeforeInput && Date.now() < deadline) {
        method = "mouse fallback";
        const fallbackTraceStart = await inputTraceLength(cdp);
        await clickAt(cdp, positioned);
        after = await sampleAfterInput(cdp);
        fallbackEvents = await readInputTrace(cdp, fallbackTraceStart);
      }
      if (process.env.JARVIS_TOUCH_DEBUG === "1") console.log("touch-debug", JSON.stringify({
        label, index: positioned.index, point: [positioned.x, positioned.y], viewport: [positioned.viewportWidth, positioned.viewportHeight],
        touchEvents, fallbackEvents, changed: Boolean(after && visibleChange(idleA, idleB, after[0], after[1])),
      }));
      tested.push(`${label} (${method} at ${formatLayoutNumber(positioned.x)}, ${formatLayoutNumber(positioned.y)})`);
      if (after && visibleChange(idleA, idleB, after[0], after[1])) changed.push(label);
    } finally {
      setActiveControl(undefined);
    }
  }
  return { tested, changed, unreachable, total: allTouchTargets.length };
}

function boundedError(value: unknown): string {
  const firstLine = String(value ?? "Browser error").split(/\r?\n/, 1)[0]!
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>]+/gi, "[remote URL]")
    .replace(/\s+/g, " ").trim();
  return Array.from(firstLine).slice(0, 180).join("");
}

async function stopBrowser(browser: ChildProcess | undefined): Promise<void> {
  if (!browser || browser.exitCode !== null) return;
  try { browser.kill(); } catch { return; }
  await Promise.race([
    new Promise<void>((resolve) => browser.once("exit", () => resolve())),
    delay(1_000),
  ]);
  if (browser.exitCode === null) try { browser.kill("SIGKILL"); } catch { /* Already gone. */ }
}

async function removeDisposableProfile(profile: string): Promise<void> {
  const tempRoot = path.resolve(tmpdir());
  const target = path.resolve(profile);
  const relative = path.relative(tempRoot, target);
  if (!path.basename(target).startsWith("jarvis-browser-check-") || !relative || relative === ".." ||
      relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return;
  await delay(150);
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 250 }).catch(() => {});
}

export async function runBrowserInteractionVerifier(input: BrowserRuntimeInput): Promise<BrowserRuntimeReceipts> {
  const unavailable = (reason: string) => missingReceipts(input.fingerprint, reason);
  const snapshot = boundedSnapshot(input.files);
  if (snapshot.error || !snapshot.entry) return unavailable(snapshot.error ?? "No browser entry was selected.");
  const browserPath = input.browserPath ?? findBrowserExecutable();
  if (!browserPath || !existsSync(browserPath)) return unavailable("No installed Edge or Chromium browser; browser interaction is unverified.");
  if (input.signal?.aborted) return unavailable("Browser check was cancelled before launch; interaction is unverified.");
  const budgetMs = input.stage
    ? Math.min(Math.max(0, input.stage.maxMs), Math.max(0, input.budgetMs))
    : Math.min(MAX_BROWSER_MS, Math.max(0, input.budgetMs));
  if (budgetMs < 500) {
    const missing = unavailable("No browser check budget remained; interaction is unverified.");
    if (input.stage) {
      missing.interaction = receipt("browser_interaction", "R-interaction", input.fingerprint, "missing", "Input was not attempted before the deadline.");
      missing.timings = { total: 0 };
    }
    return missing;
  }
  const deadline = Date.now() + budgetMs;
  const stageTimings: Record<string, number> = {};
  const stageScreenshots: string[] = [];
  const markStage = (name: string, startedAt: number) => { if (input.stage) stageTimings[name] = Date.now() - startedAt; };
  const stageExtras = () => input.stage ? { timings: { ...stageTimings, total: Date.now() - stageStartedAt }, ...(stageScreenshots.length ? { screenshots: [...stageScreenshots] } : {}) } : {};
  const stageStartedAt = Date.now();

  let server: Server | undefined;
  let profile: string | undefined;
  let browser: ChildProcess | undefined;
  let cdp: CdpSession | undefined;
  try {
    const startupStartedAt = Date.now();
    server = createOfflineServer(snapshot.files, snapshot.entry);
    await new Promise<void>((resolve, reject) => {
      server!.once("error", reject);
      server!.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo;
    const origin = `http://127.0.0.1:${address.port}`;
    profile = await mkdtemp(path.join(tmpdir(), "jarvis-browser-check-"));
    const args = [
      `--user-data-dir=${profile}`,
      "--remote-debugging-address=127.0.0.1",
      "--remote-debugging-port=0",
      "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
      "--headless=new",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      "--disable-sync",
      "--disable-extensions",
      "--disable-default-apps",
      "--disable-translate",
      "--disable-features=MediaRouter,OptimizationHints,AutofillServerCommunication",
      "--metrics-recording-only",
      "--window-size=1024,768",
    ];
    browser = spawn(browserPath, args, { stdio: "ignore", windowsHide: true });
    const port = await waitForDevToolsPort(profile, deadline, browser, input.signal);
    if (Date.now() >= deadline) throw new Error("Browser startup used the full verification budget.");
    const target = await createPageTarget(port, Math.min(2_000, deadline - Date.now()));
    cdp = await openCdpSocket(target.webSocketDebuggerUrl, Math.min(2_000, deadline - Date.now()), deadline);

    const pageErrors: { text: string; source?: BrowserRuntimeReceipts["errorSource"]; control?: string }[] = [];
    let activeControl: string | undefined;
    const attempted = new Set<string>();
    const setActiveControl = (value: string | undefined) => {
      activeControl = value;
      if (input.stage && value) attempted.add(value.includes("keyboard") ? "keyboard" : value.includes("touch") ? "touch" : "pointer");
    };
    let blockedRequests = 0;
    let failedResources = 0;
    const allowedOrigin = origin;
    cdp.on("Runtime.exceptionThrown", (params) => {
      if (pageErrors.length >= MAX_ERRORS) return;
      const details = params.exceptionDetails as { text?: string; url?: string; lineNumber?: number;
        columnNumber?: number; exception?: { description?: string } } | undefined;
      const message = boundedError(details?.exception?.description ?? details?.text);
      let source: BrowserRuntimeReceipts["errorSource"];
      if (details?.url && Number.isInteger(details.lineNumber)) {
        try {
          const url = new URL(details.url);
          const file = decodeURIComponent(url.pathname.slice(1)) || snapshot.entry;
          if (url.origin === origin && file && snapshot.files.has(file)) {
            source = { path: file, line: details.lineNumber! + 1, column: (details.columnNumber ?? 0) + 1 };
          }
        } catch { /* Missing or external locations have no workspace source. */ }
      }
      pageErrors.push({ text: message, source, ...(activeControl ? { control: activeControl } : {}) });
    });
    cdp.on("Log.entryAdded", (params) => {
      const entry = params.entry as { level?: unknown; source?: unknown; text?: unknown } | undefined;
      if (entry?.level === "error" && entry.source !== "network" && pageErrors.length < MAX_ERRORS) {
        pageErrors.push({ text: boundedError(entry.text), ...(activeControl ? { control: activeControl } : {}) });
      }
    });
    cdp.on("Network.loadingFailed", () => { failedResources++; });
    cdp.on("Network.responseReceived", (params) => {
      const response = params.response as { status?: unknown; url?: unknown } | undefined;
      if (typeof response?.status === "number" && response.status >= 400 &&
          !(typeof response.url === "string" && response.url.endsWith("/favicon.ico"))) failedResources++;
    });
    cdp.on("Fetch.requestPaused", (params) => {
      const requestId = typeof params.requestId === "string" ? params.requestId : "";
      const rawUrl = typeof (params.request as { url?: unknown } | undefined)?.url === "string"
        ? (params.request as { url: string }).url : "";
      let allow = false;
      try { allow = new URL(rawUrl).origin === allowedOrigin; } catch { /* Fail closed. */ }
      if (allow) void cdp?.send("Fetch.continueRequest", { requestId }).catch(() => {});
      else {
        blockedRequests++;
        void cdp?.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
      }
    });

    await cdp.send("Page.enable");
    await cdp.send("Page.bringToFront");
    await cdp.send("Runtime.enable");
    await cdp.send("Log.enable");
    await cdp.send("Network.enable", { maxTotalBufferSize: 1_000_000, maxResourceBufferSize: 256_000 });
    await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] });
    await cdp.send("Page.addScriptToEvaluateOnNewDocument", { source: `(() => {
      const denied = () => { throw new DOMException('This disposable check has no network access.', 'NotAllowedError'); };
      for (const name of ['WebSocket', 'EventSource']) {
        try { Object.defineProperty(window, name, { value: class { constructor() { denied(); } }, configurable: false, writable: false }); } catch {}
      }
      for (const name of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
        try { Object.defineProperty(window, name, { value: undefined, configurable: false, writable: false }); } catch {}
      }
      try { Object.defineProperty(window, 'open', { value: () => null, configurable: false, writable: false }); } catch {}
      try { Object.defineProperty(navigator, 'sendBeacon', { value: () => false, configurable: false, writable: false }); } catch {}
      try { if (navigator.serviceWorker) Object.defineProperty(navigator.serviceWorker, 'register', { value: () => Promise.reject(new DOMException('Workers are disabled.', 'NotAllowedError')) }); } catch {}
    })()` });
    const load = cdp.once("Page.loadEventFired", Math.max(1, Math.min(4_000, deadline - Date.now())));
    void load.catch(() => {});
    const encodedEntry = snapshot.entry.split("/").map(encodeURIComponent).join("/");
    const entryUrl = `${origin}/${encodedEntry}`;
    await cdp.send("Page.navigate", { url: entryUrl }, Math.min(3_000, deadline - Date.now()));
    await load;
    await delay(Math.min(250, Math.max(0, deadline - Date.now())));
    markStage("startup", startupStartedAt);
    input.signal?.throwIfAborted();

    const documentState = await evaluate(cdp, `JSON.stringify({ready: document.readyState, path: location.pathname, hasBody: Boolean(document.body)})`);
    let entryLoaded = false;
    try {
      const state = JSON.parse(String(documentState)) as { ready?: string; path?: string; hasBody?: boolean };
      entryLoaded = state.ready === "complete" && state.path === `/${snapshot.entry}` && state.hasBody === true;
    } catch { /* Not a loaded entry. */ }
    const entryReceipt = receipt(
      "browser_entry", "R-entry", input.fingerprint,
      entryLoaded ? "pass" : "fail",
      entryLoaded ? `Loaded ${snapshot.entry} in an isolated local ${path.basename(browserPath)} page.` : "The selected index.html did not load as the active page.",
    );
    const desktopScreenshot = input.stage?.screenshotDir
      ? path.join(input.stage.screenshotDir, `${input.fingerprint.slice(0, 8)}-desktop.png`) : undefined;
    const mobileScreenshot = input.stage?.screenshotDir
      ? path.join(input.stage.screenshotDir, `${input.fingerprint.slice(0, 8)}-390.png`) : undefined;
    const captureScreenshot = async (destination: string | undefined) => {
      if (!destination || !input.stage) return;
      await mkdir(input.stage.screenshotDir!, { recursive: true });
      const capture = await cdp!.send("Page.captureScreenshot", { format: "png", fromSurface: true });
      if (typeof capture.data !== "string") throw new Error("Browser screenshot did not return image data.");
      await writeFile(destination, Buffer.from(capture.data, "base64"));
      stageScreenshots.push(destination);
    };
    const desktopStartedAt = Date.now();
    if (entryLoaded) await captureScreenshot(desktopScreenshot);
    let layoutReceipt = receipt("browser_layout", "R-layout", input.fingerprint, "missing", "The 390px mobile layout was not inspected.");
    if (!entryLoaded) {
      markStage("desktopPass", desktopStartedAt);
      return {
        entry: entryReceipt,
        interaction: receipt("browser_interaction", "R-interaction", input.fingerprint, "missing", "Browser entry did not load; interaction was not verified."),
        layout: layoutReceipt,
        ...stageExtras(),
      };
    }

    // Browsers can load an HTML page without executing an unterminated script
    // and emit no exception. Report the source boundary to the repair worker.
    const html = snapshot.files.get(snapshot.entry)!.text;
    let openScripts = 0;
    await new HTMLRewriter().on("script", { element(element) {
      openScripts++;
      element.onEndTag(() => { openScripts--; });
    } }).transform(new Response(html)).text();
    const unclosedScriptLine = openScripts > 0 ? html.split("\n").length : undefined;

    const desktopTargets = await readVisibleTargets(cdp);
    const desktopTargetKeys = new Set(desktopTargets.map(targetKey));
    markStage("desktopPass", desktopStartedAt);
    let touchCheck: { tested: string[]; changed: string[]; unreachable: string[]; total: number } = {
      tested: [], changed: [], unreachable: [], total: 0,
    };
    let touchVerificationError: string | undefined;
    const hasTouchControls = sourceHasCoarsePointerControls(snapshot.files);
    const mobileStartedAt = Date.now();
    if (Date.now() >= deadline - 600) {
      layoutReceipt = receipt("browser_layout", "R-layout", input.fingerprint, "missing", "390px mobile layout was not checked before the browser verification deadline.");
      if (hasTouchControls) touchVerificationError = "Touch controls were not checked because the browser verification deadline was near.";
    } else {
      try {
        // Mobile layout mode can widen the CSS viewport to fit the page.
        await cdp.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: Boolean(input.stage) });
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 5 });
        if (await evaluate(cdp, "matchMedia('(pointer: coarse)').matches") !== true) {
          await cdp.send("Emulation.setEmulatedMedia", { features: [
            { name: "pointer", value: "coarse" },
            { name: "any-pointer", value: "coarse" },
            { name: "hover", value: "none" },
          ] });
        }
        const mobileLoad = cdp.once("Page.loadEventFired", Math.max(1, Math.min(2_500, deadline - Date.now())));
        void mobileLoad.catch(() => {});
        await cdp.send("Page.navigate", { url: entryUrl }, Math.min(2_000, deadline - Date.now()));
        await mobileLoad;
        await delay(Math.min(100, Math.max(0, deadline - Date.now())));
        const measurement = await readMobileLayout(cdp);
        layoutReceipt = measurement
          ? browserLayoutReceipt(input.fingerprint, measurement)
          : receipt("browser_layout", "R-layout", input.fingerprint, "missing", "The visible elements could not be measured at 390px.");
        if (input.stage && measurement) layoutReceipt = {
          ...layoutReceipt,
          evidenceRef: `measured ${formatLayoutNumber(measurement.clientWidth ?? measurement.visualWidth)}px of 390px requested; ${layoutReceipt.evidenceRef}`.slice(0, 500),
        };
        await captureScreenshot(mobileScreenshot);
        if (hasTouchControls) {
          const touchIdleA = await readPageState(cdp);
          await delay(Math.min(120, Math.max(0, deadline - Date.now())));
          const touchIdleB = await readPageState(cdp);
          if (touchIdleA && touchIdleB) {
            await installInputTrace(cdp);
            touchCheck = await tryTouchOnlyButtons(
              cdp, desktopTargetKeys, touchIdleA, touchIdleB, setActiveControl, () => pageErrors.length, deadline, Boolean(input.stage),
            );
          } else touchVerificationError = "Touch controls could not be inspected before input.";
        }
      } catch (error) {
        if (layoutReceipt.outcome === "missing") {
          layoutReceipt = receipt("browser_layout", "R-layout", input.fingerprint, "missing", `390px mobile layout could not be checked (${boundedError(error)}).`);
        }
        if (hasTouchControls) touchVerificationError = `Touch input could not be verified (${boundedError(error)}).`;
      } finally {
        await cdp.send("Emulation.setTouchEmulationEnabled", { enabled: false }).catch(() => {});
        await cdp.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
        await cdp.send("Emulation.setEmulatedMedia", { media: "", features: [] }).catch(() => {});
        if (Date.now() < deadline) {
          try {
            const desktopLoad = cdp.once("Page.loadEventFired", Math.max(1, Math.min(2_500, deadline - Date.now())));
            void desktopLoad.catch(() => {});
            await cdp.send("Page.navigate", { url: entryUrl }, Math.min(2_000, deadline - Date.now()));
            await desktopLoad;
          } catch (error) {
            if (hasTouchControls) touchVerificationError ??= `Desktop verification could not restart after touch checks (${boundedError(error)}).`;
          }
        }
      }
    }
    markStage("mobilePass", mobileStartedAt);

    if (unclosedScriptLine !== undefined) return {
      entry: entryReceipt,
      interaction: receipt("browser_interaction", "R-interaction", input.fingerprint, "fail",
        `${snapshot.entry} ends inside an unclosed <script> at line ${unclosedScriptLine}. Complete the missing code and initialization at the end of the file and close the script.`),
      layout: layoutReceipt,
      ...stageExtras(),
    };

    const idleStartedAt = Date.now();
    const idleA = await readPageState(cdp);
    await delay(Math.min(120, Math.max(0, deadline - Date.now())));
    const idleB = await readPageState(cdp);
    let idleC: PageState | undefined;
    if (input.stage) {
      await delay(Math.min(250, Math.max(0, deadline - Date.now())));
      idleC = await readPageState(cdp);
    }
    markStage("idle", idleStartedAt);
    if (!idleA || !idleB || (input.stage && !idleC)) return {
      entry: entryReceipt,
      interaction: receipt("browser_interaction", "R-interaction", input.fingerprint, "fail", "The browser could not inspect the visible page state."),
      layout: layoutReceipt,
    };
    const inputStartedAt = Date.now();
    let changedBy: string | undefined;
    const idleSamples = input.stage ? [idleA, idleB, idleC!] : [idleA, idleB];
    if (Date.now() < deadline) changedBy = await tryVisibleInput(cdp, idleA, idleB, setActiveControl, deadline, Boolean(input.stage), idleSamples);
    if (!changedBy && Date.now() < deadline) changedBy = await tryKeyboardInput(cdp, idleA, idleB, setActiveControl, deadline, Boolean(input.stage), idleSamples);
    markStage("input", inputStartedAt);
    await delay(Math.min(150, Math.max(0, deadline - Date.now())));

    const error = pageErrors.find((candidate) => candidate.control) ?? pageErrors[0];
    const attemptedTouchControls = touchCheck.tested.length + touchCheck.unreachable.length;
    const touchFailure = touchVerificationError
      ?? (touchCheck.unreachable.length > 0 ? `Touch-only control "${touchCheck.unreachable[0]}" could not be brought into the viewport.` : undefined)
      ?? (attemptedTouchControls < touchCheck.total
        ? `Touch controls were only partially tested (${attemptedTouchControls}/${touchCheck.total}) before the verifier bound.` : undefined)
      ?? (touchCheck.tested.length > 0 && touchCheck.changed.length === 0
        ? `No tested touch-only controls changed the visible page state (${touchCheck.tested.length} checked).` : undefined);
    const idleAnimation = Boolean(input.stage && idleC && (
      semanticState(idleA) !== semanticState(idleB) || semanticState(idleB) !== semanticState(idleC) ||
      canvasDistance(idleA, idleB) > 0 || canvasDistance(idleB, idleC) > 0
    ));
    const noInputAttempted = Boolean(input.stage && attempted.size === 0);
    const outcome: CheckReceipt["outcome"] = noInputAttempted || (idleAnimation && !changedBy && !touchCheck.changed.length)
      ? "missing" : error || blockedRequests > 0 || failedResources > 0 || (!changedBy && !touchCheck.changed.length) || touchFailure ? "fail" : "pass";
    const detail = error
      ? `Browser captured a page error${error.control ? ` during ${error.control}` : ""}: ${error.text}${error.source ? ` at ${error.source.path}:${error.source.line}:${error.source.column}` : ""}`
      : blockedRequests > 0
        ? `Browser blocked ${blockedRequests} non-local network request(s); interaction is not accepted offline.`
        : failedResources > 0
          ? `Browser failed to load ${Math.min(failedResources, 99)} local resource(s).`
          : noInputAttempted ? "Input was not attempted before the deadline."
            : idleAnimation && !changedBy && !touchCheck.changed.length ? "The page animates while idle, so the effect of input could not be isolated."
              : touchFailure ?? changedBy ?? (touchCheck.changed.length ? `Touch input changed the visible page using "${touchCheck.changed[0]}".` : "No visible page state changed after real pointer and keyboard input.");
    const touchSummary = touchCheck.tested.length
      ? ` Coarse-pointer controls exercised: ${touchCheck.tested.slice(0, 6).join(", ")}${touchCheck.tested.length > 6 ? ` (+${touchCheck.tested.length - 6} more)` : ""}.`
      : "";
    const attemptedSummary = input.stage && attempted.size && !changedBy && !touchCheck.changed.length ? ` (attempted: ${["pointer", "keyboard", "touch"].filter((kind) => attempted.has(kind)).join(", ")})` : "";
    const interactionReceipt = receipt("browser_interaction", "R-interaction", input.fingerprint, outcome,
      `${detail}${attemptedSummary}${touchSummary}; blocked=${blockedRequests}; resourceErrors=${Math.min(failedResources, 99)}.`);
    markStage("totalBeforeCleanup", stageStartedAt);
    return { entry: entryReceipt, interaction: interactionReceipt, layout: layoutReceipt, ...(error?.source ? { errorSource: error.source } : {}), ...stageExtras() };
  } catch (error) {
    if (input.stage && (Date.now() >= deadline || /Timed out waiting for Page\.loadEventFired|verification budget|full verification budget/.test(String(error)))) {
      const missing = missingReceipts(input.fingerprint, "Browser verification budget ended before inspection completed.");
      missing.interaction = receipt("browser_interaction", "R-interaction", input.fingerprint, "missing", "Input was not attempted before the deadline.");
      stageTimings["totalBeforeCleanup"] = Date.now() - stageStartedAt;
      return { ...missing, ...stageExtras() };
    }
    const reason = input.signal?.aborted
      ? "Browser check was cancelled; interaction is unverified."
      : `Browser runtime unavailable; interaction is unverified (${boundedError(error)}).`;
    return unavailable(reason);
  } finally {
    cdp?.close();
    await stopBrowser(browser);
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server!.close(() => resolve()));
    }
    if (profile) await removeDisposableProfile(profile);
  }
}
