import { expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { runInNewContext } from "node:vm";

const page = await readFile(new URL("./index.html", import.meta.url), "utf8");
const script = page.match(/<script>([\s\S]*?)<\/script>/)?.[1];
if (!script) throw new Error("game script is missing");

function launchBrowserGame(): { score: { textContent: string }; keydown: (key: string) => void; step: () => void } {
  const callbacks = new Map<string, (event: { key: string; code: string }) => void>();
  const frames: Array<() => void> = [];
  const score = { textContent: "00000" };
  const status = { textContent: "SYSTEM READY" };
  const overlay = { hidden: false };
  const canvas = {
    getContext: () => ({
      clearRect() {}, fillRect() {}, beginPath() {}, moveTo() {}, lineTo() {}, stroke() {}, arc() {}, fill() {}, closePath() {},
      set fillStyle(_value: string) {}, set strokeStyle(_value: string) {}, set lineWidth(_value: number) {},
    }),
  };
  const button = (selector: string) => ({ addEventListener: (event: string, callback: () => void) => callbacks.set(`${selector}:${event}`, callback) });
  const nodes: Record<string, { addEventListener?: (event: string, callback: () => void) => void; textContent?: string; hidden?: boolean; getContext?: () => unknown }> = {
    "#game": canvas,
    "#score": score,
    "#status": status,
    "#overlay": overlay,
    "#start": button("#start"),
    "#pause": button("#pause"),
    "#restart": button("#restart"),
  };
  const document = {
    querySelector: (selector: string) => nodes[selector],
    addEventListener: (event: string, callback: (input: { key: string; code: string }) => void) => callbacks.set(`document:${event}`, callback),
  };
  const window = { addEventListener() {} };
  runInNewContext(script, { document, window, Math, Set, requestAnimationFrame: (callback: () => void) => frames.push(callback) });
  callbacks.get("#start:click")?.();
  return {
    score,
    keydown: (key) => callbacks.get("document:keydown")?.({ key, code: key === " " ? "Space" : key }),
    step: () => frames.shift()?.(),
  };
}

test("browser interaction: launch and steer the ship into a salvage pod", () => {
  const game = launchBrowserGame();
  game.keydown("ArrowUp");
  for (let frame = 0; frame < 60 && game.score.textContent === "00000"; frame += 1) game.step();
  expect(game.score.textContent).toBe("00050");
});

test("browser shell: responsive canvas, keyboard controls and restart remain present", () => {
  expect(page).toContain('<canvas id="game"');
  expect(page).toContain("@media (max-width: 720px)");
  expect(page).toContain("document.querySelector('#restart').addEventListener");
  expect(page).toContain('keys.has("ArrowUp")');
});
