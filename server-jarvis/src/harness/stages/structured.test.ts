import { describe, expect, it } from "bun:test";
import { LOCAL_HARNESS_PREFIX } from "../selector-model";
import { requestStructured, type StructuredRequest } from "./structured";

const SCHEMA = {
  type: "object",
  properties: { ok: { type: "boolean" } },
  required: ["ok"],
  additionalProperties: false,
};

function baseRequest(overrides: Partial<StructuredRequest> = {}): StructuredRequest {
  return {
    url: "http://127.0.0.1:8080/v1/chat/completions",
    model: "test-model",
    system: "You are framing work.",
    user: "Frame this objective.",
    schemaName: "frame_draft",
    schema: SCHEMA,
    maxTokens: 777,
    stage: "frame",
    signal: new AbortController().signal,
    ...overrides,
  };
}

describe("requestStructured", () => {
  it("sends a strict json_schema request and returns the content", async () => {
    let requestBody: Record<string, any> | undefined;
    const content = '{"ok":true}';
    const result = await requestStructured(baseRequest({
      fetch: async (_url, init) => {
        requestBody = JSON.parse(String(init?.body));
        return Response.json({
          choices: [{ finish_reason: "stop", message: { content } }],
        });
      },
    }));

    expect(result).toBe(content);
    expect(requestBody?.response_format.json_schema.strict).toBe(true);
    expect(requestBody?.response_format.json_schema.name).toBe("frame_draft");
    expect(requestBody?.response_format.json_schema.schema).toEqual(SCHEMA);
    expect(requestBody?.response_format.type).toBe("json_schema");
    expect(requestBody?.temperature).toBe(0);
    expect(requestBody?.chat_template_kwargs.enable_thinking).toBe(false);
    expect(requestBody?.max_tokens).toBe(777);
    expect(requestBody?.stream).toBe(false);
    expect(requestBody?.cache_prompt).toBe(true);
    expect(requestBody?.model).toBe("test-model");
    expect(requestBody?.messages).toHaveLength(2);
    expect(requestBody?.messages[0].role).toBe("system");
    expect(requestBody?.messages[0].content.startsWith(LOCAL_HARNESS_PREFIX)).toBe(true);
    expect(requestBody?.messages[0].content).toBe(`${LOCAL_HARNESS_PREFIX} You are framing work.`);
    expect(requestBody?.messages[1]).toEqual({ role: "user", content: "Frame this objective." });
  });

  it("a truncated completion returns an empty string", async () => {
    const result = await requestStructured(baseRequest({
      fetch: async () => Response.json({
        choices: [{ finish_reason: "length", message: { content: '{"ok":tr' } }],
      }),
    }));

    expect(result).toBe("");
  });

  it("an HTTP error throws with the status", async () => {
    await expect(requestStructured(baseRequest({
      fetch: async () => new Response("boom", { status: 500 }),
    }))).rejects.toThrow("500");
  });

  it("usage is reported through onUsage", async () => {
    let usage: { prompt: number | null; completion: number | null } | undefined;
    const result = await requestStructured(baseRequest({
      onUsage: (value) => { usage = value; },
      fetch: async () => Response.json({
        choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
        usage: { prompt_tokens: 12, completion_tokens: 5 },
      }),
    }));

    expect(result).toBe('{"ok":true}');
    expect(usage).toEqual({ prompt: 12, completion: 5 });
  });
});
