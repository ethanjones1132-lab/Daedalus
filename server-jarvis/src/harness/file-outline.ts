import { extname } from "node:path";

export interface OutlineEntry {
  label: string;
  from: number;
  to: number;
}

interface OutlineAnchor {
  label: string;
  from: number;
}

const MAX_ENTRIES = 24;

function lineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\n") starts.push(index + 1);
  }
  return starts;
}

function lineAtOffset(offset: number, starts: number[]): number {
  let low = 0;
  let high = starts.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (starts[middle] <= offset) low = middle + 1;
    else high = middle;
  }
  return low;
}

function sourceLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (text.endsWith("\n")) lines.pop();
  return lines;
}

function codeAnchors(lines: string[], extension: string): OutlineAnchor[] {
  const anchors: OutlineAnchor[] = [];
  const add = (label: string, index: number) => anchors.push({ label, from: index + 1 });

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (extension === ".js" || extension === ".ts") {
      const fn = line.match(/^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s+([\w$]+)/);
      const classDeclaration = line.match(/^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([\w$]+)/);
      const arrow = line.match(/^\s*(?:export\s+)?(?:declare\s+)?const\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/);
      if (fn) add(`function ${fn[1]}`, index);
      else if (classDeclaration) add(`class ${classDeclaration[1]}`, index);
      else if (arrow) add(`const ${arrow[1]} = (...) =>`, index);
    } else if (extension === ".py") {
      const fn = line.match(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
      const classDeclaration = line.match(/^\s*class\s+([A-Za-z_]\w*)\b/);
      if (fn) add(`def ${fn[1]}`, index);
      else if (classDeclaration) add(`class ${classDeclaration[1]}`, index);
    } else if (extension === ".rs") {
      const fn = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:const\s+)?(?:async\s+)?(?:unsafe\s+)?fn\s+([A-Za-z_]\w*)\b/);
      const struct = line.match(/^\s*(?:(?:pub(?:\([^)]*\))?)\s+)?struct\s+([A-Za-z_]\w*)\b/);
      const impl = line.match(/^\s*(?:unsafe\s+)?impl\b([^{}]*)/);
      if (fn) add(`fn ${fn[1]}`, index);
      else if (struct) add(`struct ${struct[1]}`, index);
      else if (impl) add(`impl ${impl[1].trim().replace(/\s+/g, " ")}`, index);
    }
  }

  return anchors;
}

function cssAnchors(text: string): OutlineAnchor[] {
  const anchors: OutlineAnchor[] = [];
  const starts = lineStarts(text);
  // Mask comments without changing offsets or touching quoted values.
  const css = text.replace(/\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gs, (token) =>
    token.startsWith("/*") ? token.replace(/[^\r\n]/g, " ") : token,
  );
  let depth = 0;
  let selectorStart = 0;
  let quote = "";

  for (let index = 0; index < css.length; index += 1) {
    const character = css[index];
    if (character === "\\") {
      index += 1;
      continue;
    }
    if (quote) {
      if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      continue;
    }
    if (character === "{") {
      if (depth === 0) {
        const selector = css.slice(selectorStart, index).trimStart();
        if (selector && !selector.startsWith("@")) {
          anchors.push({
            label: selector.trimEnd().replace(/\s+/g, " "),
            from: lineAtOffset(index - selector.length, starts),
          });
        }
      }
      depth += 1;
    } else if (character === "}") {
      depth = Math.max(0, depth - 1);
      if (depth === 0) selectorStart = index + 1;
    } else if (character === ";" && depth === 0) {
      selectorStart = index + 1;
    }
  }

  return anchors;
}

function htmlAnchors(text: string, starts: number[]): OutlineAnchor[] {
  const anchors: OutlineAnchor[] = [];
  const scriptCode: OutlineAnchor[] = [];
  const scripts = /<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi;

  for (const match of text.matchAll(scripts)) {
    const fullMatch = match[0];
    const matchStart = match.index ?? 0;
    const contentOffset = matchStart + fullMatch.indexOf(">") + 1;
    const closingOffset = matchStart + fullMatch.toLowerCase().lastIndexOf("</script");
    const content = text.slice(contentOffset, closingOffset);
    const localAnchors = codeAnchors(sourceLines(content), ".js");
    const contentLine = lineAtOffset(contentOffset, starts);
    for (const anchor of localAnchors) {
      scriptCode.push({ label: anchor.label, from: contentLine + anchor.from - 1 });
    }
  }

  const includeBody = scriptCode.length === 0;
  const tags = /<(head|style|body|script)\b[^>]*>/gi;
  for (const match of text.matchAll(tags)) {
    const name = match[1].toLowerCase();
    if (name === "body" && !includeBody) continue;
    anchors.push({ label: `<${name}>`, from: lineAtOffset(match.index ?? 0, starts) });
  }

  anchors.push(...scriptCode);
  return anchors;
}

function assignRanges(anchors: OutlineAnchor[], totalLines: number): OutlineEntry[] {
  return anchors.map(({ label, from }, index) => {
    const next = anchors[index + 1];
    return { label, from, to: next ? Math.max(from, next.from - 1) : totalLines };
  });
}

function finish(anchors: OutlineAnchor[], totalLines: number): OutlineEntry[] {
  const ordered = anchors.sort((left, right) => left.from - right.from);
  const complete = assignRanges(ordered, totalLines);
  if (complete.length <= MAX_ENTRIES) return complete;

  const selected = complete
    .map((entry, index) => ({ entry, index, span: entry.to - entry.from + 1 }))
    .sort((left, right) => right.span - left.span || left.index - right.index)
    .slice(0, MAX_ENTRIES)
    .sort((left, right) => left.index - right.index)
    .map(({ entry }) => entry);
  return assignRanges(selected, totalLines);
}

export function outlineFile(path: string, text: string): OutlineEntry[] {
  const lines = sourceLines(text);
  if (lines.length === 0) return [];

  const extension = extname(path).toLowerCase();
  let anchors: OutlineAnchor[];

  if (extension === ".html" || extension === ".htm") {
    anchors = htmlAnchors(text, lineStarts(text));
  } else if (extension === ".css") {
    anchors = cssAnchors(text);
  } else if ([".js", ".ts", ".py", ".rs"].includes(extension)) {
    anchors = codeAnchors(lines, extension);
  } else {
    anchors = [];
    for (let from = 1; from <= lines.length; from += 50) {
      const to = Math.min(from + 49, lines.length);
      anchors.push({ label: `Lines ${from}-${to}`, from });
    }
  }

  return finish(anchors, lines.length);
}
