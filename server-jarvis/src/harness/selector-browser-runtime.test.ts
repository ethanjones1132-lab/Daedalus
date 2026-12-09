import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { fingerprintTextFiles, runBrowserInteractionVerifier } from "./selector-verify";
import { browserLayoutReceipt } from "./selector-browser-runtime";
import { runSelectorLoop } from "./selector-loop";
import { deriveContract } from "./selector-contract";

const workingPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Interaction proof</title></head>
<body><main><h1>Counter</h1><button id="start">Start</button><output id="state">Idle</output></main>
<script>document.querySelector('#start').addEventListener('click', () => { document.querySelector('#state').textContent = 'Running'; });</script>
</body></html>`;

const brokenPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Inert control</title></head>
<body><main><h1>Counter</h1><button id="start" onclick="">Start</button><output id="state">Idle</output></main></body></html>`;

const errorPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Page error</title></head>
<body><main><h1>Counter</h1><button id="start">Start</button><output id="state">Idle</output></main>
<script>throw new Error('intentional-page-error');</script></body></html>`;

const externalPage = `<!doctype html>
<html><head><meta charset="utf-8"><title>Offline network guard</title><script src="http://192.0.2.1/private.js"></script></head>
<body><main><h1>Counter</h1><button id="start">Start</button><output id="state">Idle</output></main>
<script>document.querySelector('#start').addEventListener('click', () => { document.querySelector('#state').textContent = 'Running'; });</script></body></html>`;

const touchWorkingPage = `<!doctype html><html><head><meta charset="utf-8"><title>Touch controls</title>
<style>#touch-controls{display:none}@media (pointer: coarse){#touch-controls{display:flex}}</style></head>
<body><button id="desktop-start">Start</button><output id="state">Idle</output>
<div id="fillers">${Array.from({ length: 10 }, (_, index) => `<button id="filler-${index}">Filler ${index}</button>`).join("")}</div>
<div style="height:1100px"></div><div id="touch-controls"><button id="rotate-left" aria-label="Rotate left">Rotate left</button></div>
<script>let paused=false;document.querySelector('#desktop-start').addEventListener('click',()=>{paused=true;document.querySelector('#state').textContent='Paused'});
document.querySelector('#rotate-left').addEventListener('pointerdown',e=>{e.preventDefault();if(paused)throw new Error('desktop probe paused the game');document.querySelector('#state').textContent='Rotated left'});</script></body></html>`;

const touchBrokenPage = `<!doctype html><html><head><meta charset="utf-8"><title>Broken touch control</title>
<style>#touch-controls{display:none}@media (pointer: coarse){#touch-controls{display:flex}}</style></head>
<body><button id="desktop-start">Start</button><output id="state">Idle</output>
<div id="fillers">${Array.from({ length: 10 }, (_, index) => `<button id="broken-filler-${index}">Filler ${index}</button>`).join("")}</div>
<div style="height:1100px"></div><div id="touch-controls"><button id="rotate-left" aria-label="Rotate left">Rotate left</button></div>
<script>document.querySelector('#desktop-start').addEventListener('click',()=>{document.querySelector('#state').textContent='Started'});
document.querySelector('#rotate-left').addEventListener('pointerdown',e=>{e.preventDefault();rotateCCW()});</script></body></html>`;

const overflowPage = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0"><main id="wide-board" class="board play-area" style="width:458px;height:80px">Wide board</main></body></html>`;

const idleAnimationPage = `<!doctype html><html><body><output id="counter">0</output><script>
let count = 0; setInterval(() => document.querySelector('#counter').textContent = String(++count), 80);
</script></body></html>`;

const keyboardPage = `<!doctype html><html><body><output id="state">Idle</output><script>
document.addEventListener('keydown', event => { if (event.key === 'ArrowLeft') document.querySelector('#state').textContent = 'Moved'; });
</script></body></html>`;

test("layout receipt rejects an element wider than a 390-pixel viewport", () => {
  const result = browserLayoutReceipt("fingerprint", {
    visualWidth: 390,
    deviceScaleFactor: 3,
    scrollWidth: 458,
    elements: [{ tag: "main", id: "wide-board", classes: ["board", "play-area"], left: 0, right: 458, width: 458 }],
  });
  expect(result).toMatchObject({ verifierId: "browser_layout", requirementIds: ["R-layout"], outcome: "fail", fresh: false });
  expect(result.evidenceRef).toContain("main#wide-board.board.play-area");
  expect(result.evidenceRef).toContain("right edge 458px");
  const leftOverflow = browserLayoutReceipt("fingerprint", {
    visualWidth: 390,
    deviceScaleFactor: 3,
    scrollWidth: 390,
    elements: [{ tag: "section", id: "shifted", classes: [], left: -10, right: 390, width: 400 }],
  });
  expect(leftOverflow.outcome).toBe("fail");
  expect(leftOverflow.evidenceRef).toContain("section#shifted right edge 390px");
});

test("layout receipts use the measured visual width without requiring an exact 390px", () => {
  const layout = { visualWidth: 375, deviceScaleFactor: 3, scrollWidth: 376, elements: [] };
  expect(browserLayoutReceipt("fingerprint", layout).outcome).toBe("pass");
  expect(browserLayoutReceipt("fingerprint", { ...layout, scrollWidth: 377 }).outcome).toBe("fail");
  expect(browserLayoutReceipt("fingerprint", {
    ...layout,
    elements: [{ tag: "main", id: "shifted", classes: [], left: 2, right: 377, width: 375 }],
  }).outcome).toBe("fail");
});

describe("isolated browser runtime verifier", () => {
  test("stage absent preserves the existing interaction receipt text", async () => {
    const files = [{ path: "index.html", text: brokenPage }];
    const result = await runBrowserInteractionVerifier({ files, fingerprint: fingerprintTextFiles(files), budgetMs: 12_000 });
    expect(result.interaction.evidenceRef).toBe("No visible page state changed after real pointer and keyboard input.; blocked=0; resourceErrors=0.");
    expect(result.screenshots).toBeUndefined();
    expect(result.timings).toBeUndefined();
  }, 20_000);

  test.skipIf(!hasInstalledBrowser())("stage mode reports budget, idle animation, actual keyboard input, measured width and screenshots", async () => {
    const animatedFiles = [{ path: "index.html", text: idleAnimationPage }];
    const animated = await runBrowserInteractionVerifier({
      files: animatedFiles, fingerprint: fingerprintTextFiles(animatedFiles), budgetMs: 12_000, stage: { maxMs: 12_000 },
    });
    expect(animated.interaction.outcome).toBe("missing");
    expect(animated.interaction.evidenceRef).toContain("The page animates while idle, so the effect of input could not be isolated.");
    expect(animated.timings).toBeDefined();
    expect(Object.values(animated.timings!).every((duration) => duration >= 0)).toBe(true);

    const keyboardFiles = [{ path: "index.html", text: keyboardPage }];
    const keyboard = await runBrowserInteractionVerifier({
      files: keyboardFiles, fingerprint: fingerprintTextFiles(keyboardFiles), budgetMs: 12_000, stage: { maxMs: 12_000 },
    });
    expect(keyboard.interaction.outcome).toBe("pass");
    expect(keyboard.interaction.evidenceRef).toContain("ArrowLeft input changed the visible page state");

    const inertFiles = [{ path: "index.html", text: brokenPage }];
    const inert = await runBrowserInteractionVerifier({
      files: inertFiles, fingerprint: fingerprintTextFiles(inertFiles), budgetMs: 12_000, stage: { maxMs: 12_000 },
    });
    expect(inert.interaction.outcome).toBe("fail");
    expect(inert.interaction.evidenceRef).toMatch(/No visible page state changed after real pointer and keyboard input\. \(attempted: (pointer, keyboard|keyboard)\);/);

    const tallFiles = [{ path: "index.html", text: `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0;height:2000px">Tall page</body></html>` }];
    const screenshotDir = await mkdtemp(path.join(tmpdir(), "jarvis-stage-screenshots-"));
    try {
      const fingerprint = fingerprintTextFiles(tallFiles);
      const tall = await runBrowserInteractionVerifier({
        files: tallFiles, fingerprint, budgetMs: 12_000, stage: { maxMs: 12_000, screenshotDir },
      });
      expect(tall.layout.evidenceRef).toContain("measured 390px of 390px requested");
      expect(tall.layout.outcome).toBe("pass");
      expect(tall.timings).toEqual(expect.objectContaining({ startup: expect.any(Number), desktopPass: expect.any(Number), mobilePass: expect.any(Number), idle: expect.any(Number), input: expect.any(Number), total: expect.any(Number) }));
      expect(tall.screenshots).toEqual([
        path.join(screenshotDir, `${fingerprint.slice(0, 8)}-desktop.png`),
        path.join(screenshotDir, `${fingerprint.slice(0, 8)}-390.png`),
      ]);
      for (const screenshot of tall.screenshots!) expect((await readFile(screenshot)).subarray(0, 8)).toEqual(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    } finally { await rm(screenshotDir, { recursive: true, force: true }); }
  }, 60_000);

  test.skipIf(!hasInstalledBrowser())("stage deadline reports input not attempted as missing", async () => {
    const files = [{ path: "index.html", text: workingPage }];
    const result = await runBrowserInteractionVerifier({
      files, fingerprint: fingerprintTextFiles(files), budgetMs: 12_000, stage: { maxMs: 500 },
    });
    expect(result.interaction.outcome).toBe("missing");
    expect(result.interaction.evidenceRef).toContain("Input was not attempted before the deadline.");
  }, 20_000);

  test("a missing browser leaves both browser requirements explicitly unverified", async () => {
    const files = [{ path: "index.html", text: workingPage }];
    const receipts = await runBrowserInteractionVerifier({
      files,
      fingerprint: fingerprintTextFiles(files),
      budgetMs: 2_000,
      browserPath: path.join(tmpdir(), `jarvis-no-browser-${randomUUID()}.exe`),
    });
    expect(receipts.entry).toMatchObject({ verifierId: "browser_entry", outcome: "missing", fresh: false });
    expect(receipts.interaction).toMatchObject({ verifierId: "browser_interaction", outcome: "missing", fresh: false });
    expect(receipts.layout).toMatchObject({ verifierId: "browser_layout", requirementIds: ["R-layout"], outcome: "missing", fresh: false });
    expect(receipts.interaction.evidenceRef).toContain("No installed Edge or Chromium");
  });

  test.skipIf(!hasInstalledBrowser())("a real isolated browser accepts a visible click change and rejects an inert control", async () => {
    const workingFiles = [{ path: "index.html", text: workingPage }];
    const working = await runBrowserInteractionVerifier({
      files: workingFiles,
      fingerprint: fingerprintTextFiles(workingFiles),
      budgetMs: 12_000,
    });
    expect(working.entry).toMatchObject({ verifierId: "browser_entry", outcome: "pass", fresh: true });
    expect(working.entry.evidenceRef).toContain("Loaded index.html");
    expect(working.interaction).toMatchObject({ verifierId: "browser_interaction", outcome: "pass", fresh: true });
    expect(working.interaction.evidenceRef).toContain("input changed the visible page state");

    const brokenFiles = [{ path: "index.html", text: brokenPage }];
    const broken = await runBrowserInteractionVerifier({
      files: brokenFiles,
      fingerprint: fingerprintTextFiles(brokenFiles),
      budgetMs: 12_000,
    });
    expect(broken.entry.outcome).toBe("pass");
    expect(broken.interaction.outcome).toBe("fail");
    expect(broken.interaction.evidenceRef).toContain("No visible page state changed");
  }, 30_000);

  test.skipIf(!hasInstalledBrowser())("touch-only controls are exercised at their on-screen position", async () => {
    const workingFiles = [{ path: "index.html", text: touchWorkingPage }];
    const working = await runBrowserInteractionVerifier({
      files: workingFiles,
      fingerprint: fingerprintTextFiles(workingFiles),
      budgetMs: 12_000,
    });
    expect(working.entry.outcome).toBe("pass");
    expect(working.interaction.outcome).toBe("pass");
    expect(working.interaction.evidenceRef).toContain("Coarse-pointer controls exercised:");
    expect(working.interaction.evidenceRef).toMatch(/Rotate left \(touch at [\d.]+, [\d.]+\)/);
    expect(working.layout).toMatchObject({ verifierId: "browser_layout", requirementIds: ["R-layout"], outcome: "pass", fresh: true });

    const brokenFiles = [{ path: "index.html", text: touchBrokenPage }];
    const broken = await runBrowserInteractionVerifier({
      files: brokenFiles,
      fingerprint: fingerprintTextFiles(brokenFiles),
      budgetMs: 12_000,
    });
    expect(broken.entry.outcome).toBe("pass");
    expect(broken.interaction.outcome).toBe("fail");
    expect(broken.interaction.evidenceRef).toContain('touch control "Rotate left"');
    expect(broken.interaction.evidenceRef).toContain("rotateCCW is not defined");
    expect(broken.interaction.evidenceRef).toContain("index.html:");
    expect(broken.errorSource).toMatchObject({ path: "index.html", line: expect.any(Number) });
  }, 45_000);

  test.skipIf(!hasInstalledBrowser())("wide content clipped by an overflow container or parked off-screen does not fail the layout", async () => {
    const page = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0"><div id="carousel" style="width:100%;overflow-x:auto"><div style="width:1200px;height:40px">Slides</div></div>
<div id="clip" style="width:100%;overflow:hidden"><div style="width:900px;height:40px">Clipped</div></div>
<nav id="drawer" style="position:fixed;top:0;left:100%;width:300px;height:100px">Closed drawer</nav>
<button id="go" onclick="document.body.dataset.done='1';this.textContent='Done'">Go</button></body></html>`;
    const files = [{ path: "index.html", text: page }];
    const receipts = await runBrowserInteractionVerifier({ files, fingerprint: fingerprintTextFiles(files), budgetMs: 12_000 });
    expect(receipts.entry.outcome).toBe("pass");
    expect(receipts.layout).toMatchObject({ verifierId: "browser_layout", outcome: "pass" });
  }, 20_000);

  test.skipIf(!hasInstalledBrowser())("a 390-pixel viewport with horizontal overflow fails the layout receipt", async () => {
    const files = [{ path: "index.html", text: overflowPage }];
    const receipts = await runBrowserInteractionVerifier({ files, fingerprint: fingerprintTextFiles(files), budgetMs: 12_000 });
    expect(receipts.entry.outcome).toBe("pass");
    expect(receipts.layout).toMatchObject({ verifierId: "browser_layout", requirementIds: ["R-layout"], outcome: "fail", fresh: false });
    expect(receipts.layout.evidenceRef).toContain("390px viewport (deviceScaleFactor 3)");
    expect(receipts.layout.evidenceRef).toContain("main#wide-board.board.play-area");
    expect(receipts.layout.evidenceRef).toContain("right edge 458px");
  }, 20_000);

  test.skipIf(!hasInstalledBrowser())("an HTML entry truncated inside its script reports a repairable location", async () => {
    const files = [{ path: "index.html", text: "<button>Play</button>\n<script>function start() {}" }];
    const result = await runBrowserInteractionVerifier({ files, fingerprint: fingerprintTextFiles(files), budgetMs: 12_000 });
    expect(result.entry.outcome).toBe("pass");
    expect(result.interaction.outcome).toBe("fail");
    expect(result.interaction.evidenceRef).toContain("unclosed <script> at line 2");
  }, 20_000);

  test.skipIf(!hasInstalledBrowser())("page exceptions are captured in the runtime receipt", async () => {
    const files = [{ path: "index.html", text: errorPage }];
    const receipts = await runBrowserInteractionVerifier({
      files,
      fingerprint: fingerprintTextFiles(files),
      budgetMs: 12_000,
    });
    expect(receipts.entry.outcome).toBe("pass");
    expect(receipts.interaction.outcome).toBe("fail");
    expect(receipts.interaction.evidenceRef).toContain("Browser captured a page error");
    expect(receipts.interaction.evidenceRef).toContain("intentional-page-error");
    expect(receipts.errorSource).toMatchObject({ path: "index.html", line: expect.any(Number) });
  }, 20_000);

  test.skipIf(!hasInstalledBrowser())("external project dependencies are blocked and cannot certify interaction", async () => {
    const files = [{ path: "index.html", text: externalPage }];
    const receipts = await runBrowserInteractionVerifier({
      files,
      fingerprint: fingerprintTextFiles(files),
      budgetMs: 12_000,
    });
    expect(receipts.entry.outcome).toBe("pass");
    expect(receipts.interaction.outcome).toBe("fail");
    expect(receipts.interaction.evidenceRef).toMatch(/Browser captured a page error|Browser blocked/);
    expect(receipts.interaction.evidenceRef).not.toContain("192.0.2.1");
  }, 20_000);

  test("selector emits browser check progress and an explicit missing receipt", async () => {
    let choices = 0;
    const checks: string[] = [];
    const request = "Create a browser game with working controls";
    const result = await runSelectorLoop({
      request,
      readOnly: false,
      planning: false,
      gaps: [],
      requiredIds: [],
      contract: deriveContract({ request, audit: false, readOnly: false, requiredVerifierIds: [] }),
      browserFiles: () => [],
      onCheck: (line) => { checks.push(line); },
      deadlineAt: Date.now() + 180_000,
      signal: new AbortController().signal,
      choose: async () => JSON.stringify({ choice: choices++ === 0 ? "worker" : "request_complete" }),
      runAttachment: async () => ({
        harnessId: "worker", run_id: "test-run", stop_reason: "passed", rounds: 1,
        narrative: "Done D1: created the browser entry.", written_paths: ["index.html"],
      }),
    });

    expect(result.subtype).toBe("partial");
    expect(checks.some((line) => line.includes("Browser interaction · running"))).toBe(true);
    expect(checks.some((line) => line.includes("Browser entry · missing · No index.html entry"))).toBe(true);
    expect(checks.some((line) => line.includes("Browser interaction · missing · No index.html entry"))).toBe(true);
    expect(checks.some((line) => line.includes("Browser layout · missing · No index.html entry"))).toBe(true);
  });
});

function hasInstalledBrowser(): boolean {
  const windows = [
    path.join(process.env["ProgramFiles(x86)"] ?? "C:\\Program Files (x86)", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.ProgramFiles ?? "C:\\Program Files", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA ?? "", "Microsoft", "Edge", "Application", "msedge.exe"),
    path.join(process.env.LOCALAPPDATA ?? "", "Google", "Chrome", "Application", "chrome.exe"),
  ];
  const other = process.platform === "darwin" ? [
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ] : ["/usr/bin/microsoft-edge", "/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
  return [...windows, ...other].some((candidate) => existsSync(candidate));
}
