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

type CommentStyle = "slash" | "hash" | "php";
type AnchorReader = (text: string, lines: string[], starts: number[], extension: string) => OutlineAnchor[];

interface LanguageRule {
  id: string;
  extensions: readonly string[];
  anchors: AnchorReader;
}

interface BraceContainer {
  name: string;
  bodyDepth: number;
  scope?: boolean;
  openIndex: number;
}

const MAX_ENTRIES = 24;
const MAX_LABEL_LENGTH = 120;
const MAX_REGEX_LINE_LENGTH = 2_000;
const MAX_LITERAL_LINES = 2_000;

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

type LiteralSyntax = "js" | "go" | "rs" | "java" | "kotlin" | "py" | "swift" | "cs";

interface Literal {
  opening: string;
  closing: string;
  escapes?: "backslash" | "doubled";
  template?: boolean;
}

interface SourcePosition {
  line: number;
  column: number;
}

function multilineLiteral(line: string, index: number, syntax?: LiteralSyntax): Literal | undefined {
  const character = line[index];
  if ((syntax === "js" || syntax === "go") && character === "\x60") {
    return { opening: character, closing: character, template: syntax === "js" };
  }
  if (syntax === "rs" && character === "r" && (line[index + 1] === '"' || line[index + 1] === "#")) {
    let quote = index + 1;
    while (line[quote] === "#") quote += 1;
    if (line[quote] === '"') {
      return { opening: line.slice(index, quote + 1), closing: '"' + line.slice(index + 1, quote) };
    }
  }
  if (syntax === "cs") {
    if (character === "@") {
      const opening = line.startsWith('@"', index) ? '@"' : line.startsWith('@$"', index) ? '@$"' : undefined;
      if (opening) return { opening, closing: '"', escapes: "doubled" };
    }
    if (character === '"' && line.startsWith('"""', index)) {
      let end = index + 3;
      while (line[end] === '"') end += 1;
      const quotes = line.slice(index, end);
      return { opening: quotes, closing: quotes };
    }
  }
  if (
    (character === '"' || (syntax === "py" && character === "'"))
    && (syntax === "py" || syntax === "java" || syntax === "kotlin" || syntax === "swift")
  ) {
    const triple = character.repeat(3);
    if (line.startsWith(triple, index)) {
      return { opening: triple, closing: triple, escapes: syntax === "kotlin" ? undefined : "backslash" };
    }
  }
  return undefined;
}

function findLiteralEnd(lines: string[], startLine: number, startColumn: number, literal: Literal): SourcePosition | undefined {
  const template = literal.template ? { expressions: [0], blockComment: false } : undefined;
  const stop = Math.min(lines.length, startLine + MAX_LITERAL_LINES);
  for (let line = startLine; line < stop; line += 1) {
    const start = line === startLine ? startColumn : 0;
    if (template) {
      const column = templateEnd(lines[line], start, template);
      if (template.expressions.length === 0) return { line, column };
    } else {
      const column = quotedLiteralEnd(lines[line], start, literal);
      if (column !== undefined) return { line, column };
    }
  }
  return undefined;
}

function quotedLiteralEnd(line: string, start: number, literal: Literal): number | undefined {
  const { closing, escapes } = literal;
  if (!escapes) {
    const end = line.indexOf(closing, start);
    return end === -1 ? undefined : end + closing.length;
  }
  for (let index = start; index < line.length; index += 1) {
    if (escapes === "backslash" && line[index] === "\\") {
      index += 1;
    } else if (line.startsWith(closing, index)) {
      if (escapes === "doubled" && line[index + 1] === '"') index += 1;
      else return index + closing.length;
    }
  }
  return undefined;
}

function regexLine(line: string): string {
  // Only normalize unusually long whitespace runs.
  if (line.length <= MAX_REGEX_LINE_LENGTH && !/[ \t]{16}/.test(line)) return line;
  return line.replace(/[ \t]{16,}/g, " ").slice(0, MAX_REGEX_LINE_LENGTH);
}

interface ScannedLine {
  code: string;
  indent: number;
  depth: number;
  delta: number;
}

function scanCode(lines: string[], style: CommentStyle, syntax?: LiteralSyntax): ScannedLine[] {
  let inBlockComment = false;
  let literalEnd: (SourcePosition & { template?: boolean }) | undefined;
  let depth = 0;
  return lines.map((line, lineIndex) => {
    if (!line.trim()) return { code: "", indent: line.length, depth, delta: 0 };
    let code = "";
    let keepFrom = 0;
    let delta = 0;
    const mask = (from: number, to: number) => {
      code += line.slice(keepFrom, from) + " ".repeat(to - from);
      keepFrom = to;
    };
    for (let index = 0; index < line.length;) {
      if (literalEnd) {
        if (lineIndex < literalEnd.line) {
          mask(index, line.length);
          break;
        }
        mask(index, literalEnd.column - (literalEnd.template ? 1 : 0));
        index = literalEnd.column;
        literalEnd = undefined;
        continue;
      }
      const character = line[index];
      const next = line[index + 1];
      if (inBlockComment) {
        const end = line.indexOf("*/", index);
        inBlockComment = end === -1;
        const resume = inBlockComment ? line.length : end + 2;
        mask(index, resume);
        index = resume;
        continue;
      }
      const opening = multilineLiteral(line, index, syntax);
      if (opening) {
        const afterOpen = index + opening.opening.length;
        const end = findLiteralEnd(lines, lineIndex, afterOpen, opening);
        if (!end) {
          // Without a nearby closer, the opener is ordinary source text.
          index = afterOpen;
        } else if (end.line === lineIndex) {
          if (!opening.template) mask(index, end.column);
          index = end.column;
        } else {
          // Keep template delimiters so test.each can read the following call.
          mask(opening.template ? afterOpen : index, line.length);
          literalEnd = { ...end, template: opening.template };
          break;
        }
        continue;
      }
      const singleQuote = character === "'" && (syntax !== "rs" || next === "\\" || line[index + 2] === "'");
      if (character === '"' || character === "\x60" || singleQuote) {
        index = quotedEnd(line, index);
        continue;
      }
      if (character === "/" && next === "*" && style !== "hash") {
        inBlockComment = true;
        mask(index, index + 2);
        index += 2;
        continue;
      }
      const lineComment = (style !== "hash" && character === "/" && next === "/")
        || (style !== "slash" && character === "#");
      if (lineComment) {
        mask(index, line.length);
        break;
      }
      if (character === "{") delta += 1;
      else if (character === "}") delta -= 1;
      index += 1;
    }
    code += line.slice(keepFrom);
    const scanned = { code: regexLine(code), indent: code.length - code.trimStart().length, depth, delta };
    depth = Math.max(0, depth + delta);
    return scanned;
  });
}

function templateEnd(line: string, index: number, template: { expressions: number[]; blockComment: boolean }): number {
  const { expressions } = template;
  while (index < line.length) {
    const character = line[index++];
    const frame = expressions.length - 1;
    if (expressions[frame] === 0) {
      if (character === "\\") index = Math.min(line.length, index + 1);
      else if (character === "\x60") {
        expressions.pop();
        if (!expressions.length) return index;
      } else if (character === "$" && line[index] === "{") {
        expressions[frame] = 1;
        index += 1;
      }
    } else if (template.blockComment) {
      const end = line.indexOf("*/", index - 1);
      if (end === -1) return line.length;
      template.blockComment = false;
      index = end + 2;
    } else if (character === "/" && line[index] === "/") {
      return line.length;
    } else if (character === "/" && line[index] === "*") {
      template.blockComment = true;
      index += 1;
    } else if (character === "'" || character === '"') {
      index = quotedEnd(line, index - 1);
    } else if (character === "\x60") {
      expressions.push(0);
    } else if (character === "{") {
      expressions[frame] += 1;
    } else if (character === "}") {
      expressions[frame] -= 1;
    }
  }
  return line.length;
}

function quotedEnd(line: string, start: number): number {
  let index = start + 1;
  while (index < line.length) {
    const inside = line[index++];
    if (inside === "\\") index += 1;
    else if (inside === line[start]) break;
  }
  return index;
}

function maskComments(lines: string[], style: CommentStyle): string[] {
  return scanCode(lines, style).map(({ code }) => code);
}

function bracedAnchors(
  lines: string[],
  options: {
    commentStyle: CommentStyle;
    literals?: LiteralSyntax;
    anyDepth?: boolean;
    topLevel(line: string, index: number, code: ScannedLine[]): OutlineAnchor | OutlineAnchor[] | undefined;
    container(line: string): string | { name: string; scope: boolean } | undefined;
    member(line: string, container: string): string | undefined;
  },
): OutlineAnchor[] {
  const code = scanCode(lines, options.commentStyle, options.literals);
  const containers: BraceContainer[] = [];
  const anchors: OutlineAnchor[] = [];

  for (let index = 0; index < code.length; index += 1) {
    const { depth, delta, code: line } = code[index];
    while (containers.length > 0 && containers.at(-1)!.bodyDepth > depth && containers.at(-1)!.openIndex < index) {
      containers.pop();
    }
    if (!line.trim()) continue;
    const container = containers.at(-1);

    if (depth === 0 || (container?.scope && depth === 1) || options.anyDepth) {
      const top = options.topLevel(line, index, code);
      if (top) anchors.push(...(Array.isArray(top) ? top : [top]));
      const declared = options.container(line);
      if (declared) {
        const openIndex = delta > 0 ? index : nextCodeIndex(code, index);
        if (openIndex !== undefined && (openIndex === index || /^\s*\{/.test(code[openIndex].code))) {
          const candidate = typeof declared === "string" ? { name: declared } : declared;
          containers.push({ ...candidate, bodyDepth: depth + 1, openIndex });
        }
      }
      continue;
    }

    if (!container || container.bodyDepth !== depth) continue;
    const name = options.member(line, container.name);
    if (name) anchors.push({ label: container.name + "." + name, from: index + 1 });
  }

  return anchors;
}

function nextCodeIndex(code: ScannedLine[], index: number): number | undefined {
  for (let next = index + 1; next < code.length; next += 1) {
    if (code[next].code.trim()) return next;
  }
  return undefined;
}

function javascriptAnchors(lines: string[], embeddedHtml = false): OutlineAnchor[] {
  const functionPattern = /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function(?:\s*\*\s*|\s+)([\w$]+)/;
  const classPattern = /^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([\w$]+)/;
  const interfacePattern = /^\s*(?:export\s+)?(?:declare\s+)?interface\s+([\w$]+)/;
  return bracedAnchors(lines, {
    commentStyle: "slash",
    literals: "js",
    // Inline scripts historically include declarations inside IIFE wrappers.
    anyDepth: embeddedHtml,
    topLevel(line, index, code) {
      const labels: string[] = [];
      if (!embeddedHtml && /^\s*export\s+default\b/.test(line)) labels.push("export default");

      const fn = line.match(functionPattern);
      const type = line.match(classPattern);
      const binding = line.match(/^\s*(export\s+)?(declare\s+)?(const|let|var)\s+([\w$]+)(?![\w$])/);
      const bindingLabel = binding && javascriptBinding(line, binding, embeddedHtml);
      if (fn) labels.push("function " + fn[1]);
      else if (type) labels.push("class " + type[1]);
      else if (bindingLabel) labels.push(bindingLabel);
      else if (!embeddedHtml) {
        const declaration = line.match(interfacePattern);
        const alias = line.match(/^\s*(?:export\s+)?(?:declare\s+)?type\s+([\w$]+)(?:<[^;]+>)?\s*=/);
        const enumeration = line.match(/^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([\w$]+)/);
        const ambient = line.match(/^\s*(?:export\s+)?declare\s+(module|namespace)\s+("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[\w$.]+)/);
        const test = javascriptTestLabel(code, index);
        if (declaration) labels.push("interface " + declaration[1]);
        else if (alias) labels.push("type " + alias[1]);
        else if (enumeration) labels.push("enum " + enumeration[1]);
        else if (ambient) labels.push(ambient[1] + " " + ambient[2]);
        else if (/^\s*module\s*\.\s*exports\s*=(?!=)/.test(line)) labels.push("module.exports");
        else if (test) labels.push(test);
      }
      return labels.map((label) => ({ label, from: index + 1 }));
    },
    container(line) {
      if (embeddedHtml) return undefined;
      return line.match(classPattern)?.[1] ?? line.match(interfacePattern)?.[1];
    },
    member(line) {
      const arrow = line.match(/^\s*(?:(?:static|readonly|public|private|protected|override)\s+)*([#$\w]+)(?![#$\w])/);
      if (arrow && isArrowInitializer(bindingInitializer(line.slice(arrow[0].length)))) return arrow[1];
      const method = line.match(/^\s*(?:(?:public|private|protected|static|async|override|abstract|readonly|declare|accessor|get|set)\s+)*([#$\w]+)\??\s*(?:<[^>]+>)?\s*\(/);
      if (!method || ["if", "for", "while", "switch", "catch", "function"].includes(method[1])) return undefined;
      return method[1];
    },
  });
}

function javascriptBinding(line: string, binding: RegExpMatchArray, embeddedHtml: boolean): string | undefined {
  const [, exported, declared, keyword, name] = binding;
  const initializer = bindingInitializer(line.slice(binding[0].length));
  const label = keyword + " " + name;
  if (keyword !== "var" && (!embeddedHtml || keyword === "const") && isArrowInitializer(initializer)) {
    return label + " = (...) =>";
  }
  if (embeddedHtml) return undefined;
  if (keyword !== "var" && /^(?:async\s+)?function(?:\s*\*\s*|\s*)(?:[\w$]+\s*)?\(/.test(initializer ?? "")) {
    return label + " = function";
  }
  if ((exported || declared) && name !== "enum") return label;
  return undefined;
}

function bindingInitializer(tail: string): string | undefined {
  const source = tail.trimStart();
  if (source.startsWith("=") && !source.startsWith("=>")) return source.slice(1).trimStart();
  if (!source.startsWith(":")) return undefined;
  const closing: string[] = [];
  const pairs: Record<string, string> = { "<": ">", "(": ")", "[": "]", "{": "}" };
  for (let index = 1; index < source.length; index += 1) {
    const character = source[index];
    if (character === '"' || character === "'" || character === "\x60") {
      index = quotedEnd(source, index) - 1;
    } else if (character === "=" && source[index + 1] === ">") {
      index += 1;
    } else if (character === "=" && closing.length === 0) {
      return source.slice(index + 1).trimStart();
    } else if (pairs[character]) {
      closing.push(pairs[character]);
    } else if (closing.at(-1) === character) {
      closing.pop();
    }
  }
  return undefined;
}

function matchingParen(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"' || character === "'" || character === "\x60") index = quotedEnd(text, index) - 1;
    else if (character === "(") depth += 1;
    else if (character === ")" && --depth === 0) return index;
  }
  return -1;
}

function isArrowInitializer(initializer: string | undefined): boolean {
  const head = initializer?.replace(/^async\s*(?=[\w$(])/, "") ?? "";
  if (!head.startsWith("(")) return /^[\w$]+\s*=>/.test(head);
  const close = matchingParen(head, 0);
  return close >= 0 && /^\s*(?::[^=]+)?=>/.test(head.slice(close + 1));
}

function javascriptTestLabel(lines: ScannedLine[], index: number): string | undefined {
  const call = lines[index].code.match(/^\s*(describe|test|it)((?:\s*\.\s*(?:each|skip|only))*)\s*([(\x60])/);
  if (!call) return undefined;
  const open = call[0].length - 1;
  const each = /\.\s*each\b/.test(call[2]);
  const tagged = call[3] === "\x60";
  if (tagged && !each) return undefined;
  const invocation = lines.slice(index, index + 16).map(({ code }) => code).join("\n").slice(0, MAX_REGEX_LINE_LENGTH);
  let args = invocation.slice(open + 1);
  if (each) {
    const end = tagged ? quotedEnd(invocation, open) - 1 : matchingParen(invocation, open);
    if (end >= 0) {
      const afterTable = invocation.slice(end + 1).trimStart();
      if (afterTable.startsWith("(")) args = afterTable.slice(1);
      else if (tagged) return undefined;
    }
  }
  const string = args.match(/^\s*(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|\x60((?:\\.|[^\x60\\\r\n])*)\x60)\s*(?=[,)])/);
  if (!string) return undefined;
  if (string[3]?.includes("\x24{")) return undefined;
  const name = (string[1] ?? string[2] ?? string[3]).replace(/\\(['"\x60\\])/g, "$1");
  const prefix = call[1] === "describe" ? "describe " : "test ";
  const quoted = JSON.stringify(name);
  const limit = MAX_LABEL_LENGTH - prefix.length;
  if (quoted.length <= limit) return prefix + quoted;
  return prefix + quoted.slice(0, limit - 1).replace(/\\+$/, "") + '"';
}

function pythonAnchors(lines: string[]): OutlineAnchor[] {
  const code = scanCode(lines, "hash", "py");
  const classHeaders: Array<{ name: string; index: number; end: number; memberIndent?: number }> = [];
  const anchors: OutlineAnchor[] = [];

  for (let index = 0; index < code.length; index += 1) {
    const { code: line, indent } = code[index];
    if (indent !== 0) continue;
    const classMatch = line.match(/^class\s+([A-Za-z_]\w*)\b/);
    const fnMatch = line.match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (classMatch) {
      let end = code.length;
      let memberIndent: number | undefined;
      for (let body = index + 1; body < code.length; body += 1) {
        if (!code[body].code.trim()) continue;
        const bodyIndent = code[body].indent;
        if (bodyIndent <= indent) {
          end = body;
          break;
        }
        memberIndent = memberIndent === undefined ? bodyIndent : Math.min(memberIndent, bodyIndent);
      }
      classHeaders.push({ name: classMatch[1], index, end, memberIndent });
      anchors.push({ label: `class ${classMatch[1]}`, from: decoratorStart(code, index, indent) + 1 });
    } else if (fnMatch) {
      anchors.push({ label: `def ${fnMatch[1]}`, from: decoratorStart(code, index, indent) + 1 });
    }
  }

  for (const container of classHeaders) {
    if (container.memberIndent === undefined) continue;
    for (let index = container.index + 1; index < container.end; index += 1) {
      if (code[index].indent !== container.memberIndent) continue;
      const method = code[index].code.match(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
      if (method) anchors.push({ label: `${container.name}.${method[1]}`, from: decoratorStart(code, index, container.memberIndent) + 1 });
    }
  }

  return anchors;
}

function decoratorStart(lines: ScannedLine[], index: number, indent: number): number {
  let start = index;
  for (let prior = index - 1; prior >= 0; prior -= 1) {
    const line = lines[prior];
    if (line.indent !== indent || !line.code.trimStart().startsWith("@")) break;
    start = prior;
  }
  return start;
}

function rustAnchors(lines: string[]): OutlineAnchor[] {
  const fnMatch = (line: string) => line.match(/^\s*(?:(?:pub(?:\([^)]*\))?|const|async|unsafe|extern(?:\s+"[^"]+")?)\s+)*fn\s+([A-Za-z_]\w*)\b/);
  const typeHeader = (line: string) => line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+(.+?)(?:\s+where\b[^{}]*)?\s*\{?\s*$/);
  return bracedAnchors(lines, {
    commentStyle: "slash",
    literals: "rs",
    topLevel(line, index) {
      const fn = fnMatch(line);
      if (fn) return { label: `fn ${fn[1]}`, from: index + 1 };
      const struct = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?struct\s+([A-Za-z_]\w*)\b/);
      if (struct) return { label: `struct ${struct[1]}`, from: index + 1 };
      const enumDeclaration = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?enum\s+([A-Za-z_]\w*)\b/);
      if (enumDeclaration) return { label: `enum ${enumDeclaration[1]}`, from: index + 1 };
      const trait = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)\b/);
      if (trait) return { label: `trait ${trait[1]}`, from: index + 1 };
      const impl = typeHeader(line);
      if (impl) return { label: `impl ${impl[1].replace(/\s*\{.*$/, "").trim().replace(/\s+/g, " ")}`, from: index + 1 };
      const mod = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?mod\s+([A-Za-z_]\w*)\b/);
      if (mod) return { label: `mod ${mod[1]}`, from: index + 1 };
      const macro = line.match(/^\s*macro_rules!\s*([A-Za-z_]\w*)/);
      if (macro) return { label: `macro_rules! ${macro[1]}`, from: index + 1 };
      const alias = line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?type\s+([A-Za-z_]\w*)\s*=/);
      if (alias) return { label: `type ${alias[1]}`, from: index + 1 };
      return undefined;
    },
    container(line) {
      const impl = typeHeader(line);
      if (impl) {
        const target = impl[1].replace(/\s*\{.*$/, "").split(/\s+for\s+/).at(-1)!.replace(/<.*$/, "").trim().split("::").at(-1);
        return target || undefined;
      }
      return line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?trait\s+([A-Za-z_]\w*)\b/)?.[1];
    },
    member(line) {
      return fnMatch(line)?.[1];
    },
  });
}

function goAnchors(lines: string[]): OutlineAnchor[] {
  return bracedAnchors(lines, {
    commentStyle: "slash",
    literals: "go",
    topLevel(line, index) {
      const receiver = line.match(/^\s*func\s*\(\s*\w+\s+\*?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)?)(?:\[[^\]]+\])?\s*\)\s*(?:\[[^\]]+\]\s*)?([A-Za-z_]\w*)\s*\(/);
      if (receiver) return { label: `${receiver[1].split(".").at(-1)}.${receiver[2]}`, from: index + 1 };
      const fn = line.match(/^\s*func\s+([A-Za-z_]\w*)\s*\(/);
      if (fn) return { label: `func ${fn[1]}`, from: index + 1 };
      const type = line.match(/^\s*type\s+([A-Za-z_]\w*)\s+(struct|interface)\b/);
      if (type) return { label: `type ${type[1]}`, from: index + 1 };
      return undefined;
    },
    container(line) {
      return line.match(/^\s*type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\s*\{/)?.[1];
    },
    member(line, container) {
      const method = line.match(/^\s*([A-Za-z_]\w*)\s*(?:\[[^\]]+\])?\s*\(/);
      return method && method[1] !== container ? method[1] : undefined;
    },
  });
}

function jvmAnchors(lines: string[], extension: string): OutlineAnchor[] {
  const typePattern = /^\s*(?:(?:public|protected|private|abstract|final|sealed|open|data|value|case|static|partial)\s+)*(?:case\s+)?(class|interface|enum|record|object|trait)\s+([A-Za-z_$][\w$]*)\b/;
  const methodName = (line: string, container: string): string | undefined => {
    const kotlin = line.match(/^\s*(?:(?:public|protected|private|internal|override|open|final|abstract|suspend|inline|operator|tailrec|infix|external|static)\s+)*fun\s+(?:<[^>]+>\s*)?([A-Za-z_$][\w$]*)\s*\(/);
    if (kotlin) return kotlin[1];
    const scala = line.match(/^\s*(?:(?:override|private|protected|final|abstract|implicit|inline)\s+)*def\s+([A-Za-z_$][\w$]*)\s*(?:\([^)]*\))?/);
    if (scala) return scala[1];
    const constructor = line.match(new RegExp(`^\\s*(?:(?:public|protected|private|internal|static)\\s+)*${escapeRegExp(container)}\\s*\\(`));
    if (constructor) return container;
    const java = line.match(/^\s*(?:(?:public|protected|private|internal|static|final|abstract|synchronized|native|default|override|open|sealed|inline|suspend)\s+)*(?:<[^>]+>\s*)?(?:[\w.$<>?,\[\]&]+\s+)+([A-Za-z_$][\w$]*)\s*(?:<[^>]+>)?\s*\(/);
    return java?.[1];
  };

  return bracedAnchors(lines, {
    commentStyle: "slash",
    literals: extension === ".java" ? "java" : "kotlin",
    topLevel(line, index) {
      const type = line.match(typePattern);
      if (type) return { label: `${type[1]} ${type[2]}`, from: index + 1 };
      const kotlin = line.match(/^\s*(?:(?:public|protected|private|internal|suspend|inline|tailrec|operator)\s+)*fun\s+(?:<[^>]+>\s*)?([A-Za-z_$][\w$]*)\s*\(/);
      if (kotlin) return { label: `fun ${kotlin[1]}`, from: index + 1 };
      const scala = line.match(/^\s*(?:(?:override|private|protected|final|abstract|implicit|inline)\s+)*def\s+([A-Za-z_$][\w$]*)\s*(?:\([^)]*\))?/);
      if (scala) return { label: `def ${scala[1]}`, from: index + 1 };
      return undefined;
    },
    container(line) {
      const type = line.match(typePattern);
      return type?.[2];
    },
    member: methodName,
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function csharpAnchors(lines: string[]): OutlineAnchor[] {
  const typePattern = /^\s*(?:(?:public|internal|private|protected|abstract|sealed|static|partial|file|readonly|ref)\s+)*(?:record\s+struct|record\s+class|class|interface|struct|record|enum|namespace)\s+([\w.]+)/;
  const typeLabel = (line: string) => {
    const match = line.match(typePattern);
    if (!match) return undefined;
    const keyword = line.match(/\b(record\s+struct|record\s+class|class|interface|struct|record|enum|namespace)\b/)?.[1];
    return keyword ? { keyword, name: match[1] } : undefined;
  };
  return bracedAnchors(lines, {
    commentStyle: "slash",
    literals: "cs",
    topLevel(line, index) {
      const type = typeLabel(line);
      return type ? { label: `${type.keyword} ${type.name}`, from: index + 1 } : undefined;
    },
    container(line) {
      const type = typeLabel(line);
      return type && ["class", "interface", "struct", "record", "record class", "record struct"].includes(type.keyword)
        ? type.name.split(".").at(-1)
        : undefined;
    },
    member(line) {
      const method = line.match(/^\s*(?:(?:public|private|protected|internal|static|virtual|override|abstract|async|new|sealed|extern|unsafe|partial)\s+)*(?:[\w.<>,?\[\]&*]+\s+)+([A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\(/);
      return method?.[1];
    },
  });
}

function swiftAnchors(lines: string[]): OutlineAnchor[] {
  const typePattern = /^\s*(?:(?:public|private|fileprivate|internal|open|final|indirect|actor)\s+)*(class|struct|enum|protocol|extension)\s+([\w.]+)/;
  const typeName = (line: string) => line.match(typePattern)?.[2].split(".").at(-1);
  return bracedAnchors(lines, {
    commentStyle: "slash",
    literals: "swift",
    topLevel(line, index) {
      const type = line.match(typePattern);
      if (type) return { label: `${type[1]} ${type[2]}`, from: index + 1 };
      const fn = line.match(/^\s*(?:(?:public|private|fileprivate|internal|open|static|class|override|mutating|nonmutating|async|throws|rethrows)\s+)*func\s+([\w$]+)/);
      if (fn) return { label: `func ${fn[1]}`, from: index + 1 };
      return undefined;
    },
    container: typeName,
    member(line) {
      const method = line.match(/^\s*(?:(?:public|private|fileprivate|internal|open|static|class|override|mutating|nonmutating|async|throws|rethrows)\s+)*func\s+([\w$]+)/);
      return method?.[1];
    },
  });
}

function cFamilyAnchors(lines: string[], extension: string): OutlineAnchor[] {
  const cpp = extension !== ".c";
  const typePattern = /^\s*(?:template\s*<[^>]+>\s*)?(?:typedef\s+)?(class|struct)\s+([A-Za-z_]\w*)/;
  const namespacePattern = /^\s*(?:inline\s+)?namespace(?:\s+([A-Za-z_]\w*(?:::\w+)*))?\s*(?:\{|$)/;
  return bracedAnchors(lines, {
    commentStyle: "slash",
    topLevel(line, index, code) {
      const from = index + 1;
      const region = cpp && line.match(/^\s*#pragma\s+region\b.*$/);
      if (region) return { label: region[0].trim(), from };
      const namespace = cpp && line.match(namespacePattern);
      if (namespace) return { label: "namespace " + (namespace[1] ?? "(anonymous)"), from };
      const type = line.match(typePattern);
      if (type && (cpp || type[1] === "struct")) return { label: type[1] + " " + type[2], from };
      if (/^\s*typedef\s+struct\s*(?:\{|$)/.test(line)) {
        const name = cStructAlias(code, index);
        if (name) return { label: "struct " + name, from };
      }
      const test = line.match(/^\s*(TEST(?:_[FP])?)\s*\(\s*(\w+)\s*,\s*(\w+)\s*\)/);
      if (test) return { label: test[1] + "(" + test[2] + ", " + test[3] + ")", from };
      if (code[index].depth === 0 && code[index].indent > 0) return undefined;
      return cFunctionAnchor(code, index);
    },
    container(line) {
      if (!cpp) return undefined;
      if (namespacePattern.test(line)) return { name: "", scope: true };
      return line.match(typePattern)?.[2];
    },
    member(line) {
      if (!cpp) return undefined;
      const method = line.match(/^\s*(?:[\w:<>,*&~]+\s+)+(~?[A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:final\s*)?(?:;|\{)/);
      return method?.[1];
    },
  });
}

function cStructAlias(code: ScannedLine[], index: number): string | undefined {
  const first = code[index];
  const close = /}\s*([A-Za-z_]\w*)\s*;/;
  const inline = first.code.match(close);
  if (inline) return inline[1];

  const opening = first.delta > 0 ? index : nextCodeIndex(code, index);
  if (opening === undefined || code[opening].delta <= 0 || !code[opening].code.includes("{")) return undefined;
  for (let next = opening + 1; next < code.length && code[next].depth > first.depth; next += 1) {
    if (code[next].depth + code[next].delta !== first.depth) continue;
    return code[next].code.match(close)?.[1];
  }
  return undefined;
}

function cFunctionAnchor(code: ScannedLine[], index: number): OutlineAnchor | undefined {
  const signature = code[index].code.match(/^\s*(?:([\w:<>,*&]+(?:\s+[\w:<>,*&]+)*?)[\s*&]+)?((?:[A-Za-z_]\w*::)*~?[A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\(/);
  if (!signature) return undefined;
  const [, returnType, qualifiedName] = signature;
  const names = qualifiedName.split("::");
  const name = names.pop()!;
  const owner = names.at(-1);
  if (["if", "while", "for", "switch", "catch"].includes(name)) return undefined;
  let from = index + 1;
  if (!returnType && (!owner || name.replace(/^~/, "") !== owner)) {
    const prior = code[index - 1];
    if (!prior || prior.depth !== code[index].depth || !/^\s*[\w:<>,*&]+(?:\s+[\w:<>,*&]+)*\s*$/.test(prior.code)) {
      return undefined;
    }
    from = index;
  }

  const open = signature[0].length - 1;
  let header = code[index].code;
  let lastLine = index;
  let close = matchingParen(header, open);
  while (close < 0 && lastLine + 1 < Math.min(index + 16, code.length) && header.length < MAX_REGEX_LINE_LENGTH) {
    lastLine += 1;
    header = (header + "\n" + code[lastLine].code).slice(0, MAX_REGEX_LINE_LENGTH);
    close = matchingParen(header, open);
  }
  if (close < 0) return undefined;

  const suffix = header.slice(close + 1);
  const body = /^\s*(?:(?:const|volatile|noexcept|override|final)\b\s*|[&]+\s*)*\{/;
  const qualifiers = /^\s*(?:(?:const|volatile|noexcept|override|final)\b\s*|[&]+\s*)*$/;
  const next = qualifiers.test(suffix) ? nextCodeIndex(code, lastLine) : undefined;
  if (!body.test(suffix) && (next === undefined || !/^\s*\{/.test(code[next].code))) return undefined;
  return { label: owner ? owner + "." + name : "function " + name, from };
}

function rubyBlockCode(line: string): string {
  return line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\x60(?:\\.|[^\x60\\])*\x60/g, '""');
}

function rubyInlineEndCount(line: string): number {
  // Symbols and method calls can use the same spelling as the keyword.
  return line.match(/(?<![\w.:@$])end\b(?![:!?=])/g)?.length ?? 0;
}

function rubyAnchors(lines: string[]): OutlineAnchor[] {
  const code = scanCode(lines, "hash");
  const blockStart = /^\s*(?:class|module|def|if|unless|case|while|until|begin|for)\b/;
  // Comparisons and shifts do not start an assignment expression.
  const blockExpression = /(?:(?<![=!<>])=(?!=|>)|\()\s*(?:if|unless|case|while|until|begin)\b/;
  const returnedBlock = /(?<![\w.:@$])return\s+(if|unless|while|until|case|begin)\b/;
  const doBlock = /(?<![\w.:@$])do(?=[\s|;]|$)/;
  const anchors: OutlineAnchor[] = [];
  const containers: Array<{ name: string; index: number; end: number; memberIndent?: number }> = [];

  for (let index = 0; index < code.length; index += 1) {
    const { code: line, indent } = code[index];
    if (indent !== 0) continue;
    const containerMatch = line.match(/^(class|module)\s+([A-Za-z_][\w:]*)/);
    const methodMatch = line.match(/^def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/);
    if (containerMatch) {
      anchors.push({ label: containerMatch[1] + " " + containerMatch[2], from: index + 1 });
      if (rubyInlineEndCount(rubyBlockCode(line.slice(containerMatch[0].length))) > 0) continue;
      let end = code.length;
      let depth = 1;
      let memberIndent: number | undefined;
      for (let body = index + 1; body < code.length; body += 1) {
        if (!code[body].code.trim()) continue;
        const bodyIndent = code[body].indent;
        if (depth === 1 && bodyIndent > indent) memberIndent = memberIndent === undefined ? bodyIndent : Math.min(memberIndent, bodyIndent);
        const line = rubyBlockCode(code[body].code);
        let opener = line.match(blockStart) ?? line.match(blockExpression);
        if (!opener) {
          const returned = line.match(returnedBlock);
          if (returned) {
            // A bare return can also have a trailing modifier. Check for a body.
            const next = nextCodeIndex(code, body);
            const following = next === undefined ? undefined : code[next];
            const tail = line.slice((returned.index ?? 0) + returned[0].length);
            const hasBody = returned[1] === "case" || returned[1] === "begin" || rubyInlineEndCount(tail) > 0 || (
              following !== undefined && (
                following.indent > bodyIndent
                || (following.indent === bodyIndent && /^\s*(?:else|elsif|end)\b/.test(following.code))
              )
            );
            if (hasBody) opener = returned;
          }
        }
        opener ??= line.match(doBlock);
        if (opener) {
          const afterOpener = (opener.index ?? 0) + opener[0].length;
          const earlierEnds = line.slice(0, afterOpener).match(/(?:^|;)\s*end\b/g)?.length ?? 0;
          depth += 1 - earlierEnds - rubyInlineEndCount(line.slice(afterOpener));
        } else {
          depth -= line.match(/(?:^|;)\s*end\b/g)?.length ?? 0;
        }
        if (depth <= 0) {
          end = body + 1;
          break;
        }
      }
      containers.push({ name: containerMatch[2].split("::").at(-1)!, index, end, memberIndent });
    } else if (methodMatch) {
      anchors.push({ label: `def ${methodMatch[1]}`, from: index + 1 });
    }
  }

  for (const container of containers) {
    if (container.memberIndent === undefined) continue;
    for (let index = container.index + 1; index < container.end; index += 1) {
      if (code[index].indent !== container.memberIndent) continue;
      const method = code[index].code.match(/^\s*def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/);
      if (method) anchors.push({ label: `${container.name}.${method[1]}`, from: index + 1 });
    }
  }
  return anchors;
}

function phpAnchors(lines: string[]): OutlineAnchor[] {
  const typePattern = /^\s*(?:(?:abstract|final|readonly)\s+)*(class|interface|trait)\s+([A-Za-z_]\w*)\b/;
  return bracedAnchors(lines, {
    commentStyle: "php",
    topLevel(line, index) {
      const type = line.match(typePattern);
      if (type) return { label: `${type[1]} ${type[2]}`, from: index + 1 };
      const fn = line.match(/^\s*(?:(?:public|protected|private|static|final|abstract)\s+)*function\s*&?\s*([A-Za-z_]\w*)\s*\(/);
      return fn ? { label: `function ${fn[1]}`, from: index + 1 } : undefined;
    },
    container(line) {
      return line.match(typePattern)?.[2];
    },
    member(line) {
      return line.match(/^\s*(?:(?:public|protected|private|static|final|abstract|readonly)\s+)*function\s*&?\s*([A-Za-z_]\w*)\s*\(/)?.[1];
    },
  });
}

function shellAnchors(lines: string[]): OutlineAnchor[] {
  const code = maskComments(lines, "hash");
  const anchors: OutlineAnchor[] = [];
  for (let index = 0; index < code.length; index += 1) {
    const powershell = code[index].match(/^\s*(?:function|filter)\s+([\w.-]+)/i);
    const shell = code[index].match(/^\s*([A-Za-z_][\w.-]*)\s*\(\s*\)\s*(?:\{|$)/);
    const name = powershell?.[1] ?? shell?.[1];
    if (name) anchors.push({ label: `function ${name}`, from: index + 1 });
  }
  return anchors;
}

function markdownAnchors(lines: string[]): OutlineAnchor[] {
  const code = lines.map((line) => line.startsWith("    ") || line.startsWith("\t") ? "" : regexLine(line));
  const markers = markdownFenceMarkers(code);
  const anchors: OutlineAnchor[] = [];
  let fence: string | undefined;
  for (let index = 0; index < code.length; index += 1) {
    const line = code[index];
    const marker = markers[index];
    if (fence) {
      if (marker?.closes && marker.token.startsWith(fence)) fence = undefined;
      continue;
    }
    if (marker?.opens) {
      fence = marker.token;
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,3})[ \t]+(.*)$/);
    if (heading) {
      const label = heading[2].replace(/[ \t]+#+[ \t]*$/, "").trim();
      if (label) anchors.push({ label: heading[1] + " " + label, from: index + 1 });
    }
  }
  return anchors;
}

function markdownFenceMarkers(code: string[]) {
  const markers: Array<{ token: string; opens: boolean; closes: boolean } | undefined> = [];
  const longestCloser = { "\x60": 0, "~": 0 };
  // A fence can only open if a matching closer occurs later in the file.
  for (let index = code.length - 1; index >= 0; index -= 1) {
    const match = code[index].match(/^ {0,3}(\x60{3,}|~{3,})(.*)$/);
    if (!match) continue;
    const [, token, rest] = match;
    const delimiter = token[0] === "~" ? "~" : "\x60";
    const closes = !rest.trim();
    const opens = token.length <= longestCloser[delimiter] && (delimiter === "~" || !rest.includes("\x60"));
    markers[index] = { token, opens, closes };
    if (closes) longestCloser[delimiter] = Math.max(longestCloser[delimiter], token.length);
  }
  return markers;
}

function jsonPropertyOffsets(text: string): Array<{ key: string; offset: number }> {
  const properties: Array<{ key: string; offset: number }> = [];
  let depth = 0;
  for (let index = 0; index < text.length; index += 1) {
    const character = text[index];
    if (character === '"') {
      const start = index;
      index += 1;
      while (index < text.length) {
        if (text[index] === "\\") index += 2;
        else if (text[index] === '"') break;
        else index += 1;
      }
      if (depth === 1) {
        let next = index + 1;
        while (/\s/.test(text[next] ?? "")) next += 1;
        if (text[next] === ":") {
          const key = JSON.parse(text.slice(start, index + 1)) as string;
          properties.push({ key, offset: start });
        }
      }
    } else if (character === "{" || character === "[") {
      depth += 1;
    } else if (character === "}" || character === "]") {
      depth -= 1;
    }
  }
  return properties;
}

function dataAnchors(text: string, lines: string[], starts: number[], extension: string): OutlineAnchor[] {
  if (extension === ".json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return [];
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const keys = Object.keys(parsed);
    const properties = jsonPropertyOffsets(text);
    const anchors: OutlineAnchor[] = [];
    for (const key of keys) {
      const property = properties.find((candidate) => candidate.key === key);
      if (property) anchors.push({ label: key, from: lineAtOffset(property.offset, starts) });
    }
    return anchors;
  }

  if (extension === ".toml") {
    const anchors: OutlineAnchor[] = [];
    let inTable = false;
    for (let index = 0; index < lines.length; index += 1) {
      const line = regexLine(lines[index]).trim();
      const table = line.match(/^(\[\[?[^\]]+\]\]?)\s*(?:#.*)?$/);
      if (table) {
        anchors.push({ label: table[1], from: index + 1 });
        inTable = true;
      } else if (!inTable) {
        const key = line.match(/^([A-Za-z0-9_"'-]+)\s*=/);
        if (key) anchors.push({ label: key[1].replace(/^['"]|['"]$/g, ""), from: index + 1 });
      }
    }
    return anchors;
  }

  const anchors: OutlineAnchor[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const key = regexLine(lines[index]).match(/^([^\s#][^:]*):(?:\s|$)/);
    if (key && !["---", "..."].includes(key[1].trim())) {
      anchors.push({ label: key[1].trim().replace(/^['"]|['"]$/g, ""), from: index + 1 });
    }
  }
  return anchors;
}

function sqlAnchors(lines: string[]): OutlineAnchor[] {
  const anchors: OutlineAnchor[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const create = regexLine(lines[index]).match(/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(TABLE|VIEW|FUNCTION|PROCEDURE|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?[\x60"\[]?([\w.]+)/i);
    if (create) anchors.push({ label: `CREATE ${create[1].toUpperCase()} ${create[2]}`, from: index + 1 });
  }
  return anchors;
}

function sfcAnchors(text: string, starts: number[]): OutlineAnchor[] {
  const anchors: OutlineAnchor[] = [];
  const blocks = /<(template|script|style)\b[^>]*>/gi;
  for (const match of text.matchAll(blocks)) {
    const name = match[1].toLowerCase();
    const openOffset = match.index ?? 0;
    anchors.push({ label: `<${name}>`, from: lineAtOffset(openOffset, starts) });
    if (name !== "script") continue;
    const fullOpen = match[0];
    const contentOffset = openOffset + fullOpen.length;
    const afterOpen = text.slice(contentOffset);
    const closeMatch = afterOpen.match(/<\/script\s*>/i);
    const content = closeMatch ? afterOpen.slice(0, closeMatch.index) : afterOpen;
    const local = javascriptAnchors(sourceLines(content));
    const contentLine = lineAtOffset(contentOffset, starts);
    for (const anchor of local) anchors.push({ label: anchor.label, from: contentLine + anchor.from - 1 });
  }
  return anchors;
}

function cssAnchors(text: string): OutlineAnchor[] {
  const anchors: OutlineAnchor[] = [];
  const starts = lineStarts(text);
  const css = text.replace(/\/\*.*?\*\/|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/gs, (token) =>
    token.startsWith("/*") ? token.replace(/[^\r\n]/g, " ") : token,
  );
  let depth = 0;
  let selectorStart = 0;
  let quote = "";
  let condition = "";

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
      if (depth === 0 || (depth === 1 && condition)) {
        const selector = css.slice(selectorStart, index).trimStart();
        const label = regexLine(selector).trimEnd().replace(/\s+/g, " ");
        if (selector && !selector.startsWith("@")) {
          anchors.push({
            label: condition ? condition + " › " + label : label,
            from: lineAtOffset(index - selector.length, starts),
          });
        } else if (depth === 0 && /^@(?:media|supports)\b/i.test(label)) {
          condition = label;
          selectorStart = index + 1;
        }
      }
      depth += 1;
    } else if (character === "}") {
      depth = Math.max(0, depth - 1);
      if (depth === 0) condition = "";
      if (depth === 0 || (depth === 1 && condition)) selectorStart = index + 1;
    } else if (character === ";" && (depth === 0 || (depth === 1 && condition))) {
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
    const localAnchors = javascriptAnchors(sourceLines(content), true);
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

function fallbackWindows(lines: string[]): OutlineAnchor[] {
  const anchors: OutlineAnchor[] = [];
  for (let from = 1; from <= lines.length; from += 50) {
    const to = Math.min(from + 49, lines.length);
    anchors.push({ label: `Lines ${from}-${to}`, from });
  }
  return anchors;
}

function assignRanges(anchors: OutlineAnchor[], totalLines: number): OutlineEntry[] {
  return anchors.map(({ label, from }, index) => {
    const next = anchors[index + 1];
    const boundedFrom = Math.max(1, Math.min(totalLines, from));
    return { label, from: boundedFrom, to: next ? Math.max(boundedFrom, Math.min(totalLines, next.from - 1)) : totalLines };
  });
}

function finish(anchors: OutlineAnchor[], totalLines: number): OutlineEntry[] {
  const ordered = anchors
    .map(({ label, from }) => ({ label: label.slice(0, MAX_LABEL_LENGTH), from }))
    .sort((left, right) => left.from - right.from);
  const complete = assignRanges(ordered, totalLines);
  if (complete.length <= MAX_ENTRIES) return complete;

  const selected = complete
    .map((entry, index) => ({ entry, index, span: entry.to - entry.from + 1 }))
    .sort((left, right) => right.span - left.span || left.index - right.index)
    .slice(0, MAX_ENTRIES)
    .sort((left, right) => left.index - right.index)
    .map(({ entry }) => ({ label: entry.label, from: entry.from }));
  return assignRanges(selected, totalLines);
}

const languageRules: readonly LanguageRule[] = [
  { id: "js", extensions: [".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"], anchors: (_text, lines) => javascriptAnchors(lines) },
  { id: "py", extensions: [".py", ".pyi"], anchors: (_text, lines) => pythonAnchors(lines) },
  { id: "rs", extensions: [".rs"], anchors: (_text, lines) => rustAnchors(lines) },
  { id: "go", extensions: [".go"], anchors: (_text, lines) => goAnchors(lines) },
  { id: "jvm", extensions: [".java", ".kt", ".kts", ".scala"], anchors: (_text, lines, _starts, extension) => jvmAnchors(lines, extension) },
  { id: "cs", extensions: [".cs"], anchors: (_text, lines) => csharpAnchors(lines) },
  { id: "swift", extensions: [".swift"], anchors: (_text, lines) => swiftAnchors(lines) },
  { id: "c", extensions: [".c", ".h", ".cc", ".cpp", ".cxx", ".hpp", ".hh"], anchors: (_text, lines, _starts, extension) => cFamilyAnchors(lines, extension) },
  { id: "rb", extensions: [".rb"], anchors: (_text, lines) => rubyAnchors(lines) },
  { id: "php", extensions: [".php"], anchors: (_text, lines) => phpAnchors(lines) },
  { id: "shell", extensions: [".sh", ".bash", ".zsh", ".ps1", ".psm1"], anchors: (_text, lines) => shellAnchors(lines) },
  { id: "md", extensions: [".md", ".mdx"], anchors: (_text, lines) => markdownAnchors(lines) },
  { id: "data", extensions: [".json", ".yaml", ".yml", ".toml"], anchors: dataAnchors },
  { id: "sql", extensions: [".sql"], anchors: (_text, lines) => sqlAnchors(lines) },
  { id: "sfc", extensions: [".vue", ".svelte", ".astro"], anchors: (text, _lines, starts) => sfcAnchors(text, starts) },
  { id: "css", extensions: [".css", ".scss", ".sass", ".less"], anchors: (text) => cssAnchors(text) },
  { id: "html", extensions: [".html", ".htm"], anchors: (text, _lines, starts) => htmlAnchors(text, starts) },
];

export const OUTLINE_LANGUAGES: ReadonlyArray<{ id: string; extensions: readonly string[] }> = languageRules.map(
  ({ id, extensions }) => ({ id, extensions }),
);

export function outlineFile(path: string, text: string): OutlineEntry[] {
  if (!text) return [];
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const lines = source ? sourceLines(source) : [""];

  const extension = extname(path).toLowerCase();
  const rule = languageRules.find(({ extensions }) => extensions.includes(extension));
  const anchors = rule?.anchors(source, lines, lineStarts(source), extension) ?? [];
  return finish(anchors.length > 0 ? anchors : fallbackWindows(lines), lines.length);
}
