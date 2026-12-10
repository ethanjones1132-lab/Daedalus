import type { SeenRange } from "../work-ledger";

/** Return true only when same-content read ranges continuously cover the requested edit. */
export function seenRangesCover(ranges: readonly SeenRange[], from: number, to: number, sha256: string): boolean {
  let coveredThrough = from - 1;
  for (const range of ranges.filter((item) => item.sha256 === sha256).sort((a, b) => a.from - b.from)) {
    if (range.from > coveredThrough + 1) break;
    coveredThrough = Math.max(coveredThrough, range.to);
    if (coveredThrough >= to) return true;
  }
  return false;
}
