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
}

const MAX_ENTRIES = 24;
const MAX_LABEL_LENGTH = 120;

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

function maskComments(lines: string[], style: CommentStyle): string[] {
  let inBlockComment = false;
  return lines.map((line) => {
    const output = [...line];
    let quote = "";
    for (let index = 0; index < line.length; index += 1) {
      const character = line[index];
      const next = line[index + 1];
      if (inBlockComment) {
        output[index] = " ";
        if (character === "*" && next === "/") {
          output[index + 1] = " ";
          index += 1;
          inBlockComment = false;
        }
        continue;
      }
      if (quote) {
        if (character === "\\") index += 1;
        else if (character === quote) quote = "";
        continue;
      }
      if (character === '"' || character === "'" || character === "`") {
        quote = character;
        continue;
      }
      if (style === "slash" || style === "php") {
        if (character === "/" && next === "*") {
          output[index] = " ";
          output[index + 1] = " ";
          index += 1;
          inBlockComment = true;
        } else if (character === "/" && next === "/") {
          for (let rest = index; rest < line.length; rest += 1) output[rest] = " ";
          break;
        } else if (style === "php" && character === "#") {
          for (let rest = index; rest < line.length; rest += 1) output[rest] = " ";
          break;
        }
      } else if (style === "hash" && character === "#") {
        for (let rest = index; rest < line.length; rest += 1) output[rest] = " ";
        break;
      }
    }
    return output.join("");
  });
}

function braceDelta(line: string, rustLifetimes = false): number {
  let delta = 0;
  let quote = "";
  for (let index = 0; index < line.length; index += 1) {
    const character = line[index];
    if (quote) {
      if (character === "\\") index += 1;
      else if (character === quote) quote = "";
      continue;
    }
    if (character === '"' || character === "`") {
      quote = character;
    } else if (character === "'") {
      if (rustLifetimes) {
        const close = line.indexOf("'", index + 1);
        if (close > index + 1 && close - index <= 5) {
          quote = "'";
        }
      } else {
        quote = "'";
      }
    } else if (character === "{") {
      delta += 1;
    } else if (character === "}") {
      delta -= 1;
    }
  }
  return delta;
}

function braceDepths(lines: string[], rustLifetimes = false): number[] {
  let depth = 0;
  return lines.map((line) => {
    const start = depth;
    depth = Math.max(0, depth + braceDelta(line, rustLifetimes));
    return start;
  });
}

function bracedAnchors(
  lines: string[],
  options: {
    commentStyle: CommentStyle;
    rustLifetimes?: boolean;
    topLevel(line: string, index: number): OutlineAnchor | OutlineAnchor[] | undefined;
    container(line: string): string | undefined;
    member(line: string, container: string): string | undefined;
    allowNestedDeclaration?(depth: number, containers: readonly BraceContainer[]): boolean;
  },
): OutlineAnchor[] {
  const code = maskComments(lines, options.commentStyle);
  const depths = braceDepths(code, options.rustLifetimes);
  const containers: BraceContainer[] = [];
  const anchors: OutlineAnchor[] = [];

  for (let index = 0; index < lines.length; index += 1) {
    const depth = depths[index];
    while (containers.length > 0 && containers.at(-1)!.bodyDepth > depth) containers.pop();
    const line = code[index];

    if (depth === 0 || options.allowNestedDeclaration?.(depth, containers)) {
      const top = options.topLevel(line, index);
      if (top) anchors.push(...(Array.isArray(top) ? top : [top]));
      const name = options.container(line);
      if (name && braceDelta(line, options.rustLifetimes) > 0) {
        containers.push({ name, bodyDepth: depth + 1 });
      }
      continue;
    }

    const container = containers.at(-1);
    if (!container || container.bodyDepth !== depth) continue;
    const name = options.member(line, container.name);
    if (name) anchors.push({ label: `${container.name}.${name}`, from: index + 1 });
  }

  return anchors;
}

function javascriptAnchors(lines: string[]): OutlineAnchor[] {
  const functionPattern = /^\s*(?:(?:export\s+)?(?:declare\s+)?(?:default\s+)?)*(?:abstract\s+)?(?:async\s+)?function\s*\*?\s+([\w$]+)/;
  const classPattern = /^\s*(?:(?:export\s+)?(?:declare\s+)?)*(?:abstract\s+)?class\s+([\w$]+)/;
  const interfacePattern = /^\s*(?:export\s+)?(?:declare\s+)?interface\s+([\w$]+)/;
  const typePattern = /^\s*(?:export\s+)?(?:declare\s+)?type\s+([\w$]+)\s*=/;
  const enumPattern = /^\s*(?:export\s+)?(?:const\s+)?enum\s+([\w$]+)/;
  const anchors = bracedAnchors(lines, {
    commentStyle: "slash",
    topLevel(line, index) {
      const result: OutlineAnchor[] = [];
      const from = index + 1;
      if (/^\s*export\s+default\b/.test(line)) result.push({ label: "export default", from });
      const fn = line.match(functionPattern);
      const classDeclaration = line.match(classPattern);
      const interfaceDeclaration = line.match(interfacePattern);
      const typeDeclaration = line.match(typePattern);
      const enumDeclaration = line.match(enumPattern);
      const arrow = line.match(/^\s*(?:export\s+)?(?:declare\s+)?(const|let)\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/);
      const assignedFunction = line.match(/^\s*(?:export\s+)?(?:declare\s+)?(const|let)\s+([\w$]+)\s*=\s*(?:async\s+)?function\s*\*?\s*(?:[\w$]+\s*)?\(/);
      if (fn) result.push({ label: `function ${fn[1]}`, from });
      else if (classDeclaration) result.push({ label: `class ${classDeclaration[1]}`, from });
      else if (interfaceDeclaration) result.push({ label: `interface ${interfaceDeclaration[1]}`, from });
      else if (typeDeclaration) result.push({ label: `type ${typeDeclaration[1]}`, from });
      else if (enumDeclaration) result.push({ label: `enum ${enumDeclaration[1]}`, from });
      else if (assignedFunction) result.push({ label: `${assignedFunction[1]} ${assignedFunction[2]} = function`, from });
      else if (arrow) result.push({ label: `${arrow[1]} ${arrow[2]} = (...) =>`, from });
      return result.length > 0 ? result : undefined;
    },
    container(line) {
      return line.match(classPattern)?.[1] ?? line.match(interfacePattern)?.[1];
    },
    member(line) {
      const arrow = line.match(/^\s*(?:static\s+|readonly\s+)*(?:async\s+)?([#$\w]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/);
      if (arrow) return arrow[1];
      const method = line.match(/^\s*(?:(?:public|private|protected|static|async|override|abstract|readonly|declare|accessor|get|set)\s+)*([#$\w]+)\??\s*(?:<[^>]+>)?\s*\(/);
      if (!method || ["if", "for", "while", "switch", "catch", "function"].includes(method[1])) return undefined;
      return method[1];
    },
  });
  return anchors;
}

function legacyJavascriptAnchors(lines: string[]): OutlineAnchor[] {
  const anchors: OutlineAnchor[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fn = line.match(/^\s*(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\s*\*?\s+([\w$]+)/);
    const classDeclaration = line.match(/^\s*(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([\w$]+)/);
    const arrow = line.match(/^\s*(?:export\s+)?(?:declare\s+)?const\s+([\w$]+)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*=>/);
    if (fn) anchors.push({ label: `function ${fn[1]}`, from: index + 1 });
    else if (classDeclaration) anchors.push({ label: `class ${classDeclaration[1]}`, from: index + 1 });
    else if (arrow) anchors.push({ label: `const ${arrow[1]} = (...) =>`, from: index + 1 });
  }
  return anchors;
}

function pythonAnchors(lines: string[]): OutlineAnchor[] {
  const code = maskComments(lines, "hash");
  const indentAt = (line: string) => line.length - line.trimStart().length;
  const classHeaders: Array<{ name: string; index: number; end: number; indent: number; memberIndent?: number }> = [];
  const anchors: OutlineAnchor[] = [];

  for (let index = 0; index < code.length; index += 1) {
    if (!code[index].trim()) continue;
    const indent = indentAt(code[index]);
    if (indent !== 0) continue;
    const classMatch = code[index].match(/^class\s+([A-Za-z_]\w*)\b/);
    const fnMatch = code[index].match(/^(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (classMatch) {
      let end = code.length;
      let memberIndent: number | undefined;
      for (let body = index + 1; body < code.length; body += 1) {
        if (!code[body].trim()) continue;
        const bodyIndent = indentAt(code[body]);
        if (bodyIndent <= indent) {
          end = body;
          break;
        }
        memberIndent = memberIndent === undefined ? bodyIndent : Math.min(memberIndent, bodyIndent);
      }
      classHeaders.push({ name: classMatch[1], index, end, indent, memberIndent });
      anchors.push({ label: `class ${classMatch[1]}`, from: decoratorStart(code, index, indent) + 1 });
    } else if (fnMatch) {
      anchors.push({ label: `def ${fnMatch[1]}`, from: decoratorStart(code, index, indent) + 1 });
    }
  }

  for (const container of classHeaders) {
    if (container.memberIndent === undefined) continue;
    for (let index = container.index + 1; index < container.end; index += 1) {
      if (indentAt(code[index]) !== container.memberIndent) continue;
      const method = code[index].match(/^(?:\s*)(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
      if (method) anchors.push({ label: `${container.name}.${method[1]}`, from: decoratorStart(code, index, container.memberIndent) + 1 });
    }
  }

  return anchors;
}

function decoratorStart(lines: string[], index: number, indent: number): number {
  let start = index;
  for (let prior = index - 1; prior >= 0; prior -= 1) {
    const line = lines[prior];
    if (!line.trim()) break;
    const lineIndent = line.length - line.trimStart().length;
    if (lineIndent !== indent || !line.trimStart().startsWith("@")) break;
    start = prior;
  }
  return start;
}

function rustAnchors(lines: string[]): OutlineAnchor[] {
  const fnMatch = (line: string) => line.match(/^\s*(?:(?:pub(?:\([^)]*\))?|const|async|unsafe|extern(?:\s+"[^"]+")?)\s+)*fn\s+([A-Za-z_]\w*)\b/);
  const typeHeader = (line: string) => line.match(/^\s*(?:pub(?:\([^)]*\))?\s+)?(?:unsafe\s+)?impl(?:\s*<[^>]*>)?\s+(.+?)(?:\s+where\b[^{}]*)?\s*\{?\s*$/);
  return bracedAnchors(lines, {
    commentStyle: "slash",
    rustLifetimes: true,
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

function jvmAnchors(lines: string[]): OutlineAnchor[] {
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
  const typePattern = /^\s*(?:(?:template\s*<[^>]+>\s*)?)(class|struct|namespace)\s+([A-Za-z_]\w*)/;
  return bracedAnchors(lines, {
    commentStyle: "slash",
    allowNestedDeclaration(depth, containers) {
      return depth > 0 && containers.at(-1)?.name.startsWith("@namespace:") === true;
    },
    topLevel(line, index) {
      const region = cpp ? line.match(/^\s*#pragma\s+region\b.*$/) : undefined;
      if (region) return { label: region[0].trim(), from: index + 1 };
      const type = line.match(typePattern);
      if (type && (cpp || type[1] === "struct")) return { label: `${type[1]} ${type[2]}`, from: index + 1 };
      if (/^\s/.test(line)) return undefined;
      const functionDefinition = line.match(/^[A-Za-z_][\w\s:*&<>]*?\s+([A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?\{/);
      return functionDefinition ? { label: `function ${functionDefinition[1]}`, from: index + 1 } : undefined;
    },
    container(line) {
      if (!cpp) return undefined;
      const type = line.match(typePattern);
      if (type?.[1] === "namespace") return `@namespace:${type[2]}`;
      return type && ["class", "struct"].includes(type[1]) ? type[2] : undefined;
    },
    member(line, container) {
      if (!cpp || container.startsWith("@namespace:")) return undefined;
      const method = line.match(/^\s*(?:(?:public|private|protected|static|virtual|override|inline|constexpr|explicit|friend|inline|const|mutable)\s+)*(?:[\w:<>,*&~]+\s+)+(~?[A-Za-z_]\w*)\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?:const\s*)?(?:noexcept\s*)?(?:;|\{)/);
      return method?.[1].replace(/^~/, "~");
    },
  });
}

function rubyAnchors(lines: string[]): OutlineAnchor[] {
  const code = maskComments(lines, "hash");
  const indentAt = (line: string) => line.length - line.trimStart().length;
  const blockStart = /\b(?:class|module|def|if|unless|case|while|until|begin|for)\b|\bdo(?:\s*\|[^|]*\|)?\s*$/;
  const anchors: OutlineAnchor[] = [];
  const containers: Array<{ name: string; index: number; end: number; indent: number; memberIndent?: number }> = [];

  for (let index = 0; index < code.length; index += 1) {
    const line = code[index];
    if (!line.trim()) continue;
    const indent = indentAt(line);
    if (indent !== 0) continue;
    const containerMatch = line.match(/^(class|module)\s+([A-Za-z_][\w:]*)/);
    const methodMatch = line.match(/^def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/);
    if (containerMatch) {
      let end = code.length;
      let depth = 1;
      let memberIndent: number | undefined;
      for (let body = index + 1; body < code.length; body += 1) {
        if (!code[body].trim()) continue;
        const bodyIndent = indentAt(code[body]);
        if (depth === 1 && bodyIndent > indent) memberIndent = memberIndent === undefined ? bodyIndent : Math.min(memberIndent, bodyIndent);
        const starts = [...code[body].matchAll(new RegExp(blockStart.source, "g"))].length;
        const ends = [...code[body].matchAll(/\bend\b/g)].length;
        depth += starts - ends;
        if (depth <= 0) {
          end = body + 1;
          break;
        }
      }
      containers.push({ name: containerMatch[2].split("::").at(-1)!, index, end, indent, memberIndent });
      anchors.push({ label: `${containerMatch[1]} ${containerMatch[2]}`, from: index + 1 });
    } else if (methodMatch) {
      anchors.push({ label: `def ${methodMatch[1]}`, from: index + 1 });
    }
  }

  for (const container of containers) {
    if (container.memberIndent === undefined) continue;
    for (let index = container.index + 1; index < container.end; index += 1) {
      if (indentAt(code[index]) !== container.memberIndent) continue;
      const method = code[index].match(/^\s*def\s+(?:self\.)?([A-Za-z_]\w*[!?=]?)/);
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
  const anchors: OutlineAnchor[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const heading = lines[index].match(/^\s*(#{1,3})\s+(.+?)\s*#*\s*$/);
    if (heading) anchors.push({ label: `${heading[1]} ${heading[2].trim()}`, from: index + 1 });
  }
  return anchors;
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
      const line = lines[index].trim();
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
    const key = lines[index].match(/^([^\s#][^:]*):(?:\s|$)/);
    if (key && !["---", "..."].includes(key[1].trim())) {
      anchors.push({ label: key[1].trim().replace(/^['"]|['"]$/g, ""), from: index + 1 });
    }
  }
  return anchors;
}

function sqlAnchors(lines: string[]): OutlineAnchor[] {
  const anchors: OutlineAnchor[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const create = lines[index].match(/^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(TABLE|VIEW|FUNCTION|PROCEDURE|INDEX)\s+(?:IF\s+NOT\s+EXISTS\s+)?[`"[]?([\w.]+)/i);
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
    const localAnchors = legacyJavascriptAnchors(sourceLines(content));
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
  { id: "jvm", extensions: [".java", ".kt", ".kts", ".scala"], anchors: (_text, lines) => jvmAnchors(lines) },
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
  const lines = sourceLines(text);
  if (lines.length === 0) return [];

  const extension = extname(path).toLowerCase();
  const rule = languageRules.find(({ extensions }) => extensions.includes(extension));
  const anchors = rule?.anchors(text, lines, lineStarts(text), extension) ?? [];
  return finish(anchors.length > 0 ? anchors : fallbackWindows(lines), lines.length);
}
