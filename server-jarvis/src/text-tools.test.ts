import { describe, expect, test } from "bun:test";
import {
  extractTextToolCalls,
  createStageStreamSanitizer,
  buildTextToolInstructions,
  hasExplicitWebSearchIntent,
  textToolParseSignals,
  textToolResultsPrompt,
  TextToolCallStreamSanitizer,
  VisibleAnswerStreamSanitizer,
  webSearchQueryFromPrompt,
} from "./text-tools";
import { toApiTools } from "./tool-runtime";
import type { ToolDefinition, ToolResult } from "./tool-types";
import { createRunCodeTool } from "./code-mode/run-code";

const tools: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "read_file",
      description: "Read a file",
      parameters: { type: "object", properties: { path: { type: "string", description: "Path" } }, required: ["path"] },
    },
    requires_approval: false,
    dangerous: false,
  },
  {
    type: "function",
    function: {
      name: "glob",
      description: "Find files",
      parameters: { type: "object", properties: { pattern: { type: "string", description: "Pattern" }, path: { type: "string", description: "Path" } }, required: ["pattern"] },
    },
    requires_approval: false,
    dangerous: false,
  },
  {
    type: "function",
    function: {
      name: "list_directory",
      description: "List a directory",
      parameters: { type: "object", properties: { path: { type: "string", description: "Path" } }, required: ["path"] },
    },
    requires_approval: false,
    dangerous: false,
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "Fetch a URL",
      parameters: { type: "object", properties: { url: { type: "string", description: "URL" } }, required: ["url"] },
    },
    requires_approval: false,
    dangerous: false,
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description: "Search web",
      parameters: { type: "object", properties: { query: { type: "string", description: "Query" } }, required: ["query"] },
    },
    requires_approval: false,
    dangerous: false,
  },
  {
    type: "function",
    function: {
      name: "mcp_call_tool",
      description: "Call MCP",
      parameters: { type: "object", properties: { server: { type: "string", description: "Server" }, tool: { type: "string", description: "Tool" } }, required: ["server", "tool"] },
    },
    requires_approval: true,
    dangerous: true,
  },
  {
    type: "function",
    function: {
      name: "agent",
      description: "Run agent",
      parameters: { type: "object", properties: { prompt: { type: "string", description: "Prompt" } }, required: ["prompt"] },
    },
    requires_approval: true,
    dangerous: false,
  },
];

test("the text-tool protocol instructions describe run_code for local models", () => {
  const runCode = createRunCodeTool({
    available: new Set(["read_file", "write_file"]),
    invoke: async () => ({ ok: true, output: "" }),
    wallDeadlineAt: () => Date.now() + 10_000,
  });
  const instructions = buildTextToolInstructions([runCode.definition]);
  expect(instructions).toContain("- run_code:");
  expect(instructions).toContain("ws.read(path, { offset?, limit? }?)");
  expect(instructions).toContain("ws.write(path, content)");
});

// DD-087: a write_file-shaped example needs a real write_file in the offered
// list, otherwise the name filter alone would mask the fence bug.
const writeTools: ToolDefinition[] = [
  {
    type: "function",
    function: {
      name: "write_file",
      description: "Write a file",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "Path" }, content: { type: "string", description: "Content" } },
        required: ["path", "content"],
      },
    },
    requires_approval: false,
    dangerous: false,
  },
];

function sanitizeVisibleAnswer(chunks: string[]): string {
  const sanitizer = new VisibleAnswerStreamSanitizer();
  return chunks.map((chunk) => sanitizer.push(chunk)).join("") + sanitizer.flush();
}

describe("text tool extraction", () => {
  test("non-tool orchestration stages suppress bare tool markup before activity is emitted", () => {
    const sanitizer = createStageStreamSanitizer(false);

    expect(sanitizer.push('{"name":"read_file","arguments":{"path":"README.md"}}\n')).toBe("");
    expect(sanitizer.push("Planner summary follows.\n")).toBe("Planner summary follows.\n");
    expect(sanitizer.flush()).toBe("");
  });

  test("extracts tagged tool calls without leaking the block", () => {
    const parsed = extractTextToolCalls(
      'I will check.\n<tool_call>{"name":"read_file","arguments":{"path":"README.md"}}</tool_call>',
      tools,
    );

    expect(parsed.cleanedText).toBe("I will check.");
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("read_file");
    expect(parsed.calls[0].arguments).toEqual({ path: "README.md" });
  });

  test("strips a hallucinated tool_call tag even with an empty tools list (no stage-appropriate tools offered)", () => {
    // Regression for the 2026-07-01 live incident: the synthesizer stage
    // never passes `tools` (it has none), so it never runs this extraction —
    // but a free-tier model can still hallucinate <tool_call> syntax from
    // prior context (e.g. echoing the executor's tool-heavy activity log).
    // Calling extractTextToolCalls with an empty tools array must still
    // strip the tag (nothing CAN match against an empty allow-list, so
    // `calls` stays empty, but the cleanup regex fires independently of
    // whether any call actually matched).
    const parsed = extractTextToolCalls(
      '<tool_call>{"name":"list_directory","arguments":{"path":"C:\\\\Projects\\\\Versutus\\\\src\\\\lib\\\\gateway"}}</tool_call>',
      [],
    );

    expect(parsed.calls).toHaveLength(0);
    expect(parsed.cleanedText).toBe("");
  });

  test("strips bare tool JSON lines with an empty tools list (2026-07-02 synthesizer spill)", () => {
    const spill =
      '{"name":"read_file","arguments":{"path":"C:\\\\Projects\\\\Versutus\\\\src\\\\lib\\\\gateway\\\\client.ts"}}\n' +
      '{"name":"read_file","arguments":{"path":"C:\\\\Projects\\\\Versutus\\\\src\\\\lib\\\\gateway\\\\types.ts"}}';
    const parsed = extractTextToolCalls(spill, []);

    expect(parsed.calls).toHaveLength(0);
    expect(parsed.cleanedText).toBe("");
  });

  test("strips the exact persisted Tool Call Result transcript from the 2026-07-05 session", () => {
    const spill = `[Tool Call Result (read_file)]: {
  "name": "Versutus",
  "version": "1.0.0",
  "main": "expo-router/entry",
  "scripts": {
    "start": "expo start",
    "android": "expo run:android"
  }
}`;

    const parsed = extractTextToolCalls(spill, []);
    expect(parsed.calls).toHaveLength(0);
    expect(parsed.cleanedText).toBe("");
  });

  test("strips explicitly bounded internal tool evidence from post-turn content", () => {
    const echoed = `<jarvis_internal_tool_result name="read_file">
[Tool Call Result (read_file)]: arbitrary multiline output
that must never become assistant prose
</jarvis_internal_tool_result>
Here is the actual answer.`;

    expect(extractTextToolCalls(echoed, []).cleanedText).toBe("Here is the actual answer.");
  });

  // ── 2026-07-05 follow-up: textToolResultsPrompt now wraps each result
  // in the bounded <jarvis_internal_tool_result> tags (same wrap the
  // orchestrator path uses via stage-output). The text-tool / agent-loop
  // path's old free-form `Tool result (status) for X [id]: body` shape was
  // NOT matched by the legacy `[Tool Call Result (...)]` stripper, so a
  // model echoing that shape back into its next response could leak
  // internal evidence. The wrap makes the existing bounded-tag stripper
  // catch the transcript on both the streaming and post-turn paths.
  test("textToolResultsPrompt wraps each result in bounded internal tags (text-tool gap, 2026-07-05 follow-up)", () => {
    const result: ToolResult = {
      call_id: "call_abc",
      name: "read_file",
      output: "file contents here",
      is_error: false,
      duration_ms: 12,
    };
    const prompt = textToolResultsPrompt([result]);
    // Wrapped in the bounded tags so the streaming + post-turn strippers
    // recognize it as private evidence.
    expect(prompt).toContain('<jarvis_internal_tool_result name="read_file"');
    expect(prompt).toContain('call_id="call_abc"');
    expect(prompt).toContain('status="success"');
    expect(prompt).toContain("</jarvis_internal_tool_result>");
    // Inner transcript is still readable to the model.
    expect(prompt).toContain("Tool result (success) for read_file [call_abc]");
    expect(prompt).toContain("file contents here");
  });

  test("textToolResultsPrompt wraps error results with status=error and surfaces the error body", () => {
    const result: ToolResult = {
      call_id: "call_err",
      name: "bash",
      output: "",
      error: "exit 1",
      is_error: true,
      error_code: "execution_error",
      duration_ms: 5,
    };
    const prompt = textToolResultsPrompt([result]);
    expect(prompt).toContain('<jarvis_internal_tool_result name="bash"');
    expect(prompt).toContain('status="error"');
    expect(prompt).toContain("Tool result (error) for bash [call_err]");
    expect(prompt).toContain("exit 1");
  });

  // ── DD-046 (DD-T2): the text protocol must bound tool results the same
  // way the native tool-call loop does (2000 chars). Before this, a
  // successful large read was echoed back to the model in full on both the
  // text fallback and the "retry without tools" recovery path, blowing the
  // context window on the very next turn.
  test("textToolResultsPrompt caps a result longer than 2000 chars (DD-046)", () => {
    const output = `HEAD_MARKER-${"x".repeat(3000)}-MIDDLE_SENTINEL-${"y".repeat(3000)}-TAIL_MARKER`;
    const result: ToolResult = {
      call_id: "call_long",
      name: "read_file",
      output,
      is_error: false,
      duration_ms: 30,
    };
    const prompt = textToolResultsPrompt([result]);

    // The wrapper is preserved so the streaming sanitizer and the post-turn
    // stripper still recognize the transcript as private evidence.
    expect(prompt).toContain('<jarvis_internal_tool_result name="read_file"');
    expect(prompt).toContain('call_id="call_long"');
    expect(prompt).toContain('status="success"');
    expect(prompt).toContain("</jarvis_internal_tool_result>");
    expect(prompt).toContain("Tool result (success) for read_file [call_long]");

    // The body handed to the model is bounded and says so.
    expect(prompt).toContain("[...truncated -");
    expect(prompt).not.toContain("MIDDLE_SENTINEL");
    expect(prompt).not.toContain(output);

    // Head and tail slices survive so the model still sees the edges.
    expect(prompt).toContain("HEAD_MARKER-");
    expect(prompt).toContain("-TAIL_MARKER");

    // The bounded body (between the transcript header line and the closing
    // tag) never exceeds the 2000-character native budget.
    const header = "Tool result (success) for read_file [call_long]:\n";
    const bodyStart = prompt.indexOf(header) + header.length;
    const bodyEnd = prompt.indexOf("\n</jarvis_internal_tool_result>");
    expect(bodyStart).toBeGreaterThan(0);
    expect(bodyEnd).toBeGreaterThan(bodyStart);
    expect(bodyEnd - bodyStart).toBeLessThanOrEqual(2000);
  });

  test("textToolResultsPrompt leaves a result of exactly 2000 chars unchanged (DD-046 boundary)", () => {
    const output = "z".repeat(2000);
    const result: ToolResult = {
      call_id: "call_edge",
      name: "read_file",
      output,
      is_error: false,
      duration_ms: 2,
    };
    const prompt = textToolResultsPrompt([result]);

    expect(prompt).toContain("z".repeat(2000));
    expect(prompt).not.toContain("[...truncated -");
  });

  test("post-turn stripper removes an echoed textToolResultsPrompt transcript (text-tool gap, regression)", () => {
    // Simulate a model that quotes the tool-result user message back as part
    // of its response. Before the 2026-07-05 follow-up, the inner
    // `Tool result (success) for X [id]: body` line would survive the
    // post-turn stripper because the legacy `[Tool Call Result (...)]` shape
    // did not match it. After the wrap, the bounded tags catch it.
    const result: ToolResult = {
      call_id: "call_xyz",
      name: "read_file",
      output: '{"hello":"world"}',
      is_error: false,
      duration_ms: 1,
    };
    const echoed = `Here is what I read.\n\n${textToolResultsPrompt([result])}\n\nThe file is short.`;
    const parsed = extractTextToolCalls(echoed, []);
    expect(parsed.cleanedText).not.toContain("Tool result (success) for read_file");
    expect(parsed.cleanedText).not.toContain("call_xyz");
    expect(parsed.cleanedText).not.toContain("<jarvis_internal_tool_result");
    expect(parsed.cleanedText).toContain("Here is what I read.");
    expect(parsed.cleanedText).toContain("The file is short.");
  });

  test("strips an UNCLOSED tool_call tag on the same line as the JSON (2026-07-03 live leak)", () => {
    // Exact reproduction of session 1d4727cf / run_81091960: the synthesizer
    // emitted `<tool_call>{json}` with no closing tag. The cosmetic line-strip
    // skipped the line (removing the JSON leaves the tag as a non-empty
    // remainder — "mixed prose" protection), then the lone-tag cleanup deleted
    // the tag, leaving the naked JSON as the user-visible answer. An unclosed
    // open tag must suppress everything after it, mirroring the stream
    // sanitizer's semantics.
    const leaked =
      '<tool_call>{"name":"list_directory","arguments":{"path":"C:\\\\Projects\\\\Versutus\\\\src"}}';

    const parsed = extractTextToolCalls(leaked, []);
    expect(parsed.calls).toHaveLength(0);
    expect(parsed.cleanedText).toBe("");

    // Prose before the unclosed block survives; the block itself never leaks.
    const withProse = extractTextToolCalls(`Checking the src folder now.\n${leaked}`, []);
    expect(withProse.cleanedText).toBe("Checking the src folder now.");

    // Unclosed tag with the JSON on the NEXT line is equally suppressed.
    const nextLine = extractTextToolCalls(
      '<tool_call>\n{"name":"list_directory","arguments":{"path":"C:\\\\Projects\\\\Versutus\\\\src"}}',
      [],
    );
    expect(nextLine.cleanedText).toBe("");
  });

  test("stray closing tag cannot un-mix a line into a leaking tool echo", () => {
    // Tag removal can turn `</tool_call>{json}` into a pure tool-echo line;
    // the post-removal cosmetic re-run must strip it.
    const parsed = extractTextToolCalls(
      '</tool_call>{"name":"read_file","arguments":{"path":"README.md"}}',
      [],
    );
    expect(parsed.cleanedText).toBe("");
  });

  test("unclosed tag still yields the executable call for stages WITH tools", () => {
    // Executor-protocol models sometimes stop before emitting </tool_call>.
    // The call must still be extracted (bare-JSON candidate scan) and the
    // visible text must not leak the payload.
    const parsed = extractTextToolCalls(
      'Reading it now.\n<tool_call>{"name":"read_file","arguments":{"path":"README.md"}}',
      tools,
    );
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("read_file");
    expect(parsed.cleanedText).toBe("Reading it now.");
  });

  test("preserves non-tool JSON in answers when tools list is empty", () => {
    const parsed = extractTextToolCalls('Config: {"theme":"dark","fontSize":14}', []);

    expect(parsed.calls).toHaveLength(0);
    expect(parsed.cleanedText).toContain("theme");
  });

  test("strips cosmetic tool echoes only when they occupy a complete line", () => {
    const toolJson = '{"name":"read_file","arguments":{"path":"README.md"}}';
    const parsed = extractTextToolCalls(`Before\n${toolJson}\nAfter`, []);

    expect(parsed.calls).toHaveLength(0);
    expect(parsed.cleanedText).toBe("Before\nAfter");
  });

  test("preserves cosmetic-tool-shaped JSON in fenced examples but strips mixed-prose echoes", () => {
    const toolJson = '{"name":"read_file","arguments":{"path":"README.md"}}';
    const fenced = `\`\`\`json\n${toolJson}\n\`\`\``;

    expect(extractTextToolCalls(fenced, []).cleanedText).toBe(fenced);
    expect(extractTextToolCalls(`Here: ${toolJson}`, []).cleanedText).toBe("Here:");
  });

  // ── DD-087: a JSON object the model writes inside a fenced code block is an
  // *example*, not a tool call. The documented protocol block
  // (`<tool_call>{...}</tool_call>`) is the only executable form; a bare
  // object in prose or a fence must not act as one. An unterminated fence
  // runs to end of text, so an example the model never closed stays inert.
  test("a fenced JSON example is not a tool call and stays in the text (DD-087)", () => {
    const example = '{"name":"write_file","arguments":{"path":"notes.txt","content":"hello"}}';
    const text = `Here is the shape I will use:\n\n\`\`\`json\n${example}\n\`\`\`\n\nThen I will call it.`;

    const parsed = extractTextToolCalls(text, writeTools);

    expect(parsed.calls).toHaveLength(0);
    // Nothing is spliced out: the example remains part of the assistant text.
    expect(parsed.cleanedText).toBe(text);
    expect(parsed.cleanedText).toContain(example);
  });

  test("the same object inside an explicit <tool_call> block still executes (DD-087)", () => {
    const example = '{"name":"write_file","arguments":{"path":"notes.txt","content":"hello"}}';
    const text = `Calling it now.\n<tool_call>${example}</tool_call>`;

    const parsed = extractTextToolCalls(text, writeTools);

    expect(parsed.cleanedText).toBe("Calling it now.");
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("write_file");
    expect(parsed.calls[0].arguments).toEqual({ path: "notes.txt", content: "hello" });
  });

  test("an unterminated fence runs to end of text and yields no bare-object call (DD-087)", () => {
    const example = '{"name":"write_file","arguments":{"path":"notes.txt","content":"hello"}}';
    const text = `The shape looks like this:\n\n\`\`\`json\n${example}\n`;

    const parsed = extractTextToolCalls(text, writeTools);

    expect(parsed.calls).toHaveLength(0);
    expect(parsed.cleanedText).toBe(text);
  });

  test("post-turn cleanup removes cosmetic tool JSON embedded in prose while keeping the prose", () => {
    const toolJson = '{"tool":"list_directory","arguments":{"path":"."}}';

    expect(extractTextToolCalls(`Checking the folder now: ${toolJson}`, []).cleanedText)
      .toBe("Checking the folder now:");
    expect(extractTextToolCalls('Config is {"name":"search","query":"x"}', []).cleanedText)
      .toBe('Config is {"name":"search","query":"x"}');
    expect(extractTextToolCalls('Use {"tool":"hammer","arguments":{}} carefully', []).cleanedText)
      .toBe('Use {"tool":"hammer","arguments":{}} carefully');
  });

  test("keeps generic name JSON but strips legacy flat tool-key echoes", () => {
    const generic = 'Search metadata: {"name":"search","query":"x"}';
    const legacy = '{"tool":"find_files","path":"."}';

    expect(extractTextToolCalls(generic, []).cleanedText).toBe(generic);
    expect(extractTextToolCalls(legacy, []).cleanedText).toBe("");
  });

  // ── isCosmeticToolEchoPayloadStrict — pinned contract for the post-turn ──
  // cosmetic-strip predicate. The streaming sanitizer uses a looser
  // predicate (isCosmeticToolEchoPayload) because it has to commit line-by-line,
  // but the post-turn extractor has the full picture and can afford to be
  // stricter — these three tests pin the cases where they differ.

  test("strict predicate: generic search JSON in prose is KEPT (no args)", () => {
    const { cleanedText } = extractTextToolCalls(`{"name":"search","query":"x"}\n`, []);
    expect(cleanedText).toContain("search");
  });

  test("strict predicate: legacy flat block with payload is stripped", () => {
    const { cleanedText } = extractTextToolCalls(`{"tool":"find_files","path":"."}\n`, []);
    expect(cleanedText).toBe("");
  });

  test("strict predicate: bare legacy block with no payload is KEPT", () => {
    const { cleanedText } = extractTextToolCalls(`{"tool":"read_file"}\n`, []);
    expect(cleanedText).toContain("read_file");
  });

  test("supports legacy find_files blocks with only a closing tag", () => {
    const parsed = extractTextToolCalls(
      '{"tool":"find_files","path":".","limit":100}\n</tool_call>',
      tools,
    );

    expect(parsed.cleanedText).toBe("");
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("list_directory");
    expect(parsed.calls[0].arguments).toMatchObject({ path: "." });
  });

  test("maps browse blocks to web_fetch", () => {
    // `browse` was never a registered tool — the alias resolved to a name
    // nothing could dispatch, so a model that emitted a browse block got an
    // "unknown tool" error that read like a model mistake. web_fetch is the
    // real capability; text-tools-aliases.test.ts pins that no alias target
    // can go dangling again.
    const parsed = extractTextToolCalls(
      '<tool_call>{"tool":"browse","url":"example.com"}</tool_call>',
      tools,
    );

    expect(parsed.cleanedText).toBe("");
    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("web_fetch");
    expect(parsed.calls[0].arguments).toEqual({ url: "example.com" });
  });

  test("maps websearch aliases to web_search", () => {
    const parsed = extractTextToolCalls(
      '<tool_call>{"tool":"websearch","query":"Jarvis MCP tools"}</tool_call>',
      tools,
    );

    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("web_search");
    expect(parsed.calls[0].arguments).toEqual({ query: "Jarvis MCP tools" });
  });

  test("keeps MCP server and target tool arguments", () => {
    const parsed = extractTextToolCalls(
      '<tool_call>{"tool":"mcp_call_tool","server":"github","tool_name":"list_issues","arguments":{"state":"open"}}</tool_call>',
      tools,
    );

    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("mcp_call_tool");
    expect(parsed.calls[0].arguments).toMatchObject({
      server: "github",
      tool: "list_issues",
      arguments: { state: "open" },
    });
  });

  test("maps legacy Task blocks to agent", () => {
    const parsed = extractTextToolCalls(
      '<tool_call>{"tool":"Task","description":"Explore code","prompt":"Find the tools"}</tool_call>',
      tools,
    );

    expect(parsed.calls).toHaveLength(1);
    expect(parsed.calls[0].name).toBe("agent");
    expect(parsed.calls[0].arguments).toMatchObject({ prompt: "Find the tools" });
  });

  test("api tool schemas exclude Jarvis-only metadata", () => {
    const apiTools = toApiTools(tools);

    expect(apiTools.length).toBeGreaterThan(0);
    expect(apiTools.some(tool => "requires_approval" in tool)).toBe(false);
    expect(apiTools.some(tool => "dangerous" in tool)).toBe(false);
  });
});

describe("textToolParseSignals", () => {
  test("omits flags when not using text tools", () => {
    expect(textToolParseSignals(false, 0)).toEqual({});
    expect(textToolParseSignals(false, 3)).toEqual({});
  });

  test("marks attempt without failure when calls were extracted", () => {
    expect(textToolParseSignals(true, 1)).toEqual({ _toolParseAttempted: true });
    expect(textToolParseSignals(true, 5)).toEqual({ _toolParseAttempted: true });
  });

  test("marks attempt and failure when zero calls extracted", () => {
    expect(textToolParseSignals(true, 0)).toEqual({
      _toolParseAttempted: true,
      _toolParseFailed: true,
    });
  });
});

describe("text tool stream sanitizer", () => {
  test("suppresses tagged tool calls split across stream chunks", () => {
    const sanitizer = new TextToolCallStreamSanitizer();

    expect(sanitizer.push("Checking now.\n<tool_")).toBe("Checking now.\n");
    expect(sanitizer.push('call>{"name":"web_search","arguments":{"query":"Dillard restaurants"}}')).toBe("");
    expect(sanitizer.push("</tool_")).toBe("");
    expect(sanitizer.push("call>\nDone.")).toBe("\nDone.");
    expect(sanitizer.flush()).toBe("");
  });

  test("passes normal streamed text through without buffering whole responses", () => {
    const sanitizer = new TextToolCallStreamSanitizer();

    expect(sanitizer.push("A normal response")).toBe("A normal response");
    expect(sanitizer.push(" keeps streaming.")).toBe(" keeps streaming.");
    expect(sanitizer.flush()).toBe("");
  });

  test("suppresses bare tool JSON lines split across stream chunks", () => {
    const sanitizer = new VisibleAnswerStreamSanitizer();

    expect(sanitizer.push('{"name":"read_file","arguments":{"path":"a.ts"}}\n')).toBe("");
    expect(sanitizer.push('{"name":"read_file","arguments":{"path":"b.ts"}}\n')).toBe("");
    expect(sanitizer.push("Here is the summary.")).toBe("Here is the summary.");
    expect(sanitizer.flush()).toBe("");
  });

  test("is chunking-invariant and byte-faithful for clean multi-paragraph markdown", () => {
    const markdown = "# Heading\n\nIntro paragraph.\n\n- first item\n\n- second item\n";
    const chunkings = [
      [markdown],
      [...markdown],
      markdown.match(/\S+|\s+/g) ?? [],
      ["# Heading", "\n", "\nIntro paragraph.", "\n\n", "- first item\n", "\n- second item", "\n"],
      Array.from({ length: Math.ceil(markdown.length / 3) }, (_, index) => markdown.slice(index * 3, index * 3 + 3)),
    ];

    for (const chunks of chunkings) {
      expect(sanitizeVisibleAnswer(chunks)).toBe(markdown);
    }
  });

  test("preserves paragraph breaks, chunk-boundary newlines, and loose-list spacing", () => {
    expect(sanitizeVisibleAnswer(["Hello\n\nWorld\n"])).toBe("Hello\n\nWorld\n");
    expect(sanitizeVisibleAnswer(["Hello", "\nWorld"])).toBe("Hello\nWorld");
    expect(sanitizeVisibleAnswer(["- one\n\n- two\n"])).toBe("- one\n\n- two\n");
  });

  test("drops complete bare tool-JSON lines under arbitrary chunking", () => {
    const toolJson = '{"name":"read_file","arguments":{"path":"README.md"}}';
    const chunkings = [
      [toolJson + "\n"],
      ["{", toolJson.slice(1), "\n"],
      [...toolJson, "\n"],
      [toolJson],
    ];

    for (const chunks of chunkings) {
      expect(sanitizeVisibleAnswer(chunks)).toBe("");
    }
  });

  test("never streams a legacy Tool Call Result JSON transcript under arbitrary chunking", () => {
    const spill = `[Tool Call Result (read_file)]: {
  "name": "Versutus",
  "version": "1.0.0",
  "dependencies": {
    "expo": "~52.0.0"
  }
}`;
    const chunkings = [
      [spill],
      [...spill],
      spill.match(/\S+|\s+/g) ?? [],
      Array.from({ length: Math.ceil(spill.length / 5) }, (_, index) => spill.slice(index * 5, index * 5 + 5)),
    ];

    for (const chunks of chunkings) {
      expect(sanitizeVisibleAnswer(chunks)).toBe("");
    }
  });

  test("never streams an echoed textToolResultsPrompt transcript under arbitrary chunking (text-tool gap, 2026-07-05 follow-up)", () => {
    // Streaming regression: the wrap put on by textToolResultsPrompt now
    // produces `<jarvis_internal_tool_result ...>Tool result (status) for X [id]: body</jarvis_internal_tool_result>`.
    // If the model echoes that wrap back into its next response, the
    // streaming layer must drop the entire bounded block on every
    // chunking — the bounded-tag handling already covers this via
    // SUPPRESSED_STREAM_TAGS, but pin the contract with a real wrapped
    // payload so a future regression that drops the wrap re-surfaces
    // immediately.
    const result = {
      call_id: "call_stream",
      name: "read_file",
      output: '{"hello":"world"}',
      is_error: false,
      duration_ms: 1,
    };
    const wrapped = textToolResultsPrompt([result]);
    const full = `Here is the read.\n\n${wrapped}\n\nThat's the answer.`;
    const chunkings = [
      [full],
      [...full],
      full.match(/\S+|\s+/g) ?? [],
      Array.from({ length: Math.ceil(full.length / 5) }, (_, index) => full.slice(index * 5, index * 5 + 5)),
    ];

    for (const chunks of chunkings) {
      const visible = sanitizeVisibleAnswer(chunks);
      expect(visible).not.toContain("Tool result (success) for read_file");
      expect(visible).not.toContain("call_stream");
      expect(visible).not.toContain("<jarvis_internal_tool_result");
      expect(visible).toContain("Here is the read.");
      expect(visible).toContain("That's the answer.");
    }
  });

  test("never streams explicitly bounded internal tool evidence", () => {
    const echoed = `<jarvis_internal_tool_result name="read_file">
[Tool Call Result (read_file)]: arbitrary multiline output
</jarvis_internal_tool_result>
Here is the actual answer.`;

    expect(sanitizeVisibleAnswer([...echoed])).toBe("\nHere is the actual answer.");
  });

  test("drops multiple cosmetic tool objects when they occupy one complete line", () => {
    const toolJson = '{"name":"read_file","arguments":{"path":"README.md"}}';
    expect(sanitizeVisibleAnswer([`${toolJson} ${toolJson}\n`])).toBe("");
  });

  test("strips cosmetic tool JSON from mixed prose lines regardless of chunk boundaries (2026-07-05 leak)", () => {
    // Deliberate inversion for the 2026-07-05 P0a batch: mixed prose used to
    // protect an embedded tool echo, which let the live synthesizer spill it.
    const toolJson = '{"name":"read_file","arguments":{"path":"README.md"}}';
    const full = `Result: ${toolJson}`;
    const chunkings = [
      [full],
      ["Result: ", toolJson],
      [...full],
      Array.from({ length: Math.ceil(full.length / 3) }, (_, index) => full.slice(index * 3, index * 3 + 3)),
    ];

    for (const chunks of chunkings) {
      expect(sanitizeVisibleAnswer(chunks)).toBe("Result:");
    }
  });

  test("strips today's exact {tool,arguments} leak from pure and mixed lines under arbitrary chunking", () => {
    const toolJson = '{"tool":"list_directory","arguments":{"path":"."}}';
    const mixed = `Checking the folder now: ${toolJson}`;
    const chunkings = [
      [mixed],
      ["Checking the folder now: ", toolJson],
      [...mixed],
      Array.from({ length: Math.ceil(mixed.length / 4) }, (_, index) => mixed.slice(index * 4, index * 4 + 4)),
    ];

    expect(sanitizeVisibleAnswer([toolJson])).toBe("");
    for (const chunks of chunkings) {
      expect(sanitizeVisibleAnswer(chunks)).toBe("Checking the folder now:");
    }
  });

  test("keeps non-tool and unknown-tool JSON embedded in prose", () => {
    const generic = 'Config is {"name":"search","query":"x"}';
    const unknown = 'Use {"tool":"hammer","arguments":{}} carefully';

    expect(sanitizeVisibleAnswer([...generic])).toBe(generic);
    expect(sanitizeVisibleAnswer([...unknown])).toBe(unknown);
  });

  test("preserves fenced cosmetic tool JSON examples with fences intact", () => {
    const toolJson = '{"name":"read_file","arguments":{"path":"README.md"}}';
    const fenced = `\`\`\`json\n${toolJson}\n\`\`\`\n`;

    expect(sanitizeVisibleAnswer([fenced])).toBe(fenced);
    expect(sanitizeVisibleAnswer([...fenced])).toBe(fenced);
  });

  test("does not emit whitespace-only partial chunks", () => {
    const sanitizer = new VisibleAnswerStreamSanitizer();

    expect(sanitizer.push("   ")).toBe("");
    expect(sanitizer.push("\t")).toBe("");
    expect(sanitizer.flush()).toBe("");
  });
});

describe("explicit web search intent", () => {
  test("detects explicit web requests and keeps ordinary answers opt-in", () => {
    expect(hasExplicitWebSearchIntent("Please search the web for restaurants near Dillard, Georgia.")).toBe(true);
    expect(hasExplicitWebSearchIntent("Look it up online and tell me what changed.")).toBe(true);
    expect(hasExplicitWebSearchIntent("What are some restaurants near Dillard, Georgia?")).toBe(false);
  });

  test("derives a focused query from an explicit web-search request", () => {
    expect(webSearchQueryFromPrompt("Please use a web search for restaurants near Dillard, Georgia. and answer from the results."))
      .toBe("restaurants near Dillard, Georgia.");
  });
});
