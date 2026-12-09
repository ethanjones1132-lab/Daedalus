/**
 * mini-md — a tiny, dependency-free subset of Markdown -> HTML.
 *
 * Supported: `#`..`###` headings, blank-line separated paragraphs, unordered
 * lists (`- `), `**bold**`, `*italic*`, `` `code` ``, links `[text](url)`.
 *
 * Text is escaped (`<`, `>`, `&`) and a link whose URL starts with
 * `javascript:` is rendered as plain text instead of an `<a>`.
 */

export interface RenderOptions {
  /** Wrap consecutive `- ` list items in a `<ul>` (default true). */
  lists?: boolean;
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
};

/** Escape `&`, `<` and `>` so text is safe to embed in HTML. */
export function escapeHtml(text: string): string {
  return text.replace(/[&<>]/g, (ch) => ESCAPES[ch] as string);
}

const HR_RE = /^[-*_]{3,}\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const LIST_RE = /^[-*+]\s+(.*)$/;
const UNSAFE_URL_RE = /^(?:javascript|vbscript|data)\s*:/i;
const CODE_RE = /`+([^`]*?)`+/g;
const URL_SAFE_RE = /^[a-z][a-z0-9+.-]*:/i;

interface Piece {
  text: string;
  html?: string;
}

/** Split text into escaped text / raw HTML pieces ready to be concatenated. */
function parseInline(src: string): Piece[] {
  const pieces: Piece[] = [];
  let buf = "";

  const flush = () => {
    if (buf) {
      pieces.push({ text: buf });
      buf = "";
    }
  };

  let i = 0;
  while (i < src.length) {
    const ch = src[i] as string;

    // Inline code: contents are literal, nothing else is parsed inside.
    if (ch === "`") {
      const run = /^`+/.exec(src.slice(i)) as RegExpExecArray;
      const fence = run[0];
      const close = src.indexOf(fence, i + fence.length);
      if (close !== -1) {
        const code = src.slice(i + fence.length, close).replace(/[ \n]+/g, " ");
        flush();
        pieces.push({ html: `<code>${escapeHtml(code)}</code>` });
        i = close + fence.length;
        continue;
      }
      buf += fence;
      i += fence.length;
      continue;
    }

    // Links: `[text](url)`.
    if (ch === "[") {
      const m = /^\[([^\]\n]*)\]\(([^\s)]*)\)/.exec(src.slice(i));
      if (m) {
        const label = m[1] as string;
        let url = (m[2] as string).trim();
        const safe = /^\s*(?:javascript|java|vbscript|data)\s*:/i.test(url) === false;
        flush();
        if (safe) {
          pieces.push({ html: `<a href="${escapeHtml(url)}">${renderInline(label)}</a>` });
        } else {
          // Unsafe URL: emit the literal source as plain, escaped text.
          pieces.push({ text: m[0] as string });
        }
        i += m[0].length;
        continue;
      }
    }

    // Bold before italic so `**x**` is not eaten as two `*`.
    if (ch === "*") {
      const bold = /^\*\*([^*]+)\*\*/.exec(src.slice(i));
      const italic = /^\*([^*]+)\*/.exec(src.slice(i));
      if (bold) {
        flush();
        pieces.push({ html: `<strong>${renderInline(bold[1] as string)}</strong>` });
        i += bold[0].length;
        continue;
      }
      if (italic) {
        flush();
        pieces.push({ html: `<em>${renderInline(italic[1] as string)}</em>` });
        i += italic[0].length;
        continue;
      }
    }

    if (ch === "\\" && i + 1 < src.length) {
      const next = src[i + 1] as string;
      if ("\\`*_[ ]<>".includes(next)) {
        buf += next;
        i += 2;
        continue;
      }
    }

    buf += ch;
    i += 1;
  }

  flush();
  return pieces;
}

function renderInline(src: string): string {
  return parseInline(src)
    .map((p) => (p.html !== undefined ? p.html : escapeHtml(p.text)))
    .join("");
}

interface Block {
  type: "heading" | "paragraph" | "list" | "hr";
  level?: number;
  items?: string[];
  text?: string;
}

function toBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: string[] = [];

  const flushPara = () => {
    if (para.length) {
      blocks.push({ type: "paragraph", text: para.join(" ").trim() });
      para = [];
    }
  };
  const flushList = () => {
    if (list.length) {
      blocks.push({ type: "list", items: list });
      list = [];
    }
  };

  for (const raw of lines) {
    const line = (raw as string).trimEnd();

    if (line.trim() === "") {
      flushPara();
      flushList();
      continue;
    }

    const heading = HEADING_RE.exec(line);
    if (heading && (heading[1] as string).length <= 3) {
      flushPara();
      flushList();
      blocks.push({ type: "heading", level: (heading[1] as string).length, text: heading[2] as string });
      continue;
    }

    if (HR_RE.test(line)) {
      flushPara();
      flushList();
      blocks.push({ type: "hr" });
      continue;
    }

    const item = LIST_RE.exec(line);
    if (item) {
      flushPara();
      list.push(item[1] as string);
      continue;
    }

    // Anything outside this subset (ordered lists, 4+ space indents) is plain text.
    flushList();
    if (!(raw as string).startsWith("    ")) {
      para.push((raw as string).trim());
    } else {
      para.push(raw as string);
    }
  }

  flushPara();
  flushList();
  return blocks;
}

/** Convert a Markdown subset string into HTML. */
export function render(markdown: string, options: RenderOptions = {}): string {
  if (markdown === null || markdown === undefined) return "";
  const useLists = options.lists !== false;
  const blocks = toBlocks(String(markdown));
  const out: string[] = [];

  for (const block of blocks) {
    if (block.type === "heading") {
      const level = Math.min(Math.max(block.level as number, 1), 6);
      out.push(`<h${level}>${renderInline(block.text as string)}</h${level}>`);
    } else if (block.type === "hr") {
      out.push("<hr />");
    } else if (block.type === "list") {
      const items = (block.items as string[]).map((t) => `  <li>${renderInline(t)}</li>`);
      if (useLists) {
        out.push(`<ul>\n${items.join("\n")}\n</ul>`);
      } else {
        out.push(...items.map((li) => li.replace(/^\s+/, "")));
      }
    } else {
      const body = (block.text as string)
        .split(/\n/)
        .map((l) => renderInline(l))
        .join("\n");
      out.push(`<p>${body}</p>`);
    }
  }

  return `${out.join("\n\n")}\n`.replace(/\n$/, "") + "\n";
}

export default render;
