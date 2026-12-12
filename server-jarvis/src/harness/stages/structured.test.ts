import { describe, expect, it } from "bun:test";
import { StopCauseError } from "../../orchestration/turn-budget";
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

    expect(result).toEqual({ content, truncated: false });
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

  it("a length finish returns truncated true and empty content", async () => {
    const result = await requestStructured(baseRequest({
      fetch: async () => Response.json({
        choices: [{ finish_reason: "length", message: { content: '{"ok":tr' } }],
      }),
    }));

    expect(result).toEqual({ content: "", truncated: true });
  });

  it("a stop finish returns truncated false", async () => {
    const result = await requestStructured(baseRequest({
      fetch: async () => Response.json({
        choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
      }),
    }));

    expect(result).toEqual({ content: '{"ok":true}', truncated: false });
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

    expect(result).toEqual({ content: '{"ok":true}', truncated: false });
    expect(usage).toEqual({ prompt: 12, completion: 5 });
  });

  it("a signal already aborted before the call rejects with a StopCauseError", async () => {
    const controller = new AbortController();
    controller.abort();
    let fetchCalled = false;
    let caught: unknown;
    try {
      await requestStructured(baseRequest({
        signal: controller.signal,
        fetch: async () => {
          fetchCalled = true;
          return Response.json({
            choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
          });
        },
      }));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(StopCauseError);
    expect((caught as StopCauseError).stopCause).toBe("user_cancelled");
    expect(fetchCalled).toBe(false);
  });

  it("a signal aborted while the fetch is pending rejects with a StopCauseError", async () => {
    const controller = new AbortController();
    let started!: () => void;
    const requestStarted = new Promise<void>((resolve) => { started = resolve; });
    const result = requestStructured(baseRequest({
      signal: controller.signal,
      fetch: async (_url, init) => new Promise<Response>((_resolve, reject) => {
        (init.signal as AbortSignal).addEventListener("abort", () => reject((init.signal as AbortSignal).reason), { once: true });
        started();
      }),
    }));
    await requestStarted;
    controller.abort();

    let caught: unknown;
    try {
      await result;
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(StopCauseError);
    expect((caught as StopCauseError).stopCause).toBe("user_cancelled");
  });

  it("a fetch rejecting with a TimeoutError rejects with a stalled_model StopCauseError", async () => {
    const timeoutError = new Error("request timed out");
    timeoutError.name = "TimeoutError";
    let caught: unknown;
    try {
      await requestStructured(baseRequest({
        fetch: async () => { throw timeoutError; },
      }));
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(StopCauseError);
    expect((caught as StopCauseError).stopCause).toBe("stalled_model");
  });

  it("onUsage with no usage field reports null prompt and completion", async () => {
    let usage: { prompt: number | null; completion: number | null } | undefined;
    const result = await requestStructured(baseRequest({
      onUsage: (value) => { usage = value; },
      fetch: async () => Response.json({
        choices: [{ finish_reason: "stop", message: { content: '{"ok":true}' } }],
      }),
    }));

    expect(result).toEqual({ content: '{"ok":true}', truncated: false });
    expect(usage).toEqual({ prompt: null, completion: null });
  });
});

describe("requestStructured windows", () => {
  it("gives the whole non-streamed answer longer than the 30 s connect window", async () => {
    const delays: number[] = [];
    await requestStructured(baseRequest({
      scheduler: {
        setTimeout: (_callback, delayMs) => { delays.push(delayMs); return delays.length; },
        clearTimeout: () => {},
      },
      fetch: async () => Response.json({ choices: [{ finish_reason: "stop", message: { content: "{}" } }] }),
    }));
    expect(delays).toContain(300_000);
    expect(delays).not.toContain(30_000);
  });
});
