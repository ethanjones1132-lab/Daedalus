import { test, expect, describe, beforeEach } from "bun:test";
import { createApprovalRegistry, installTurnApprovalMemo } from "./approval-registry";

function details(callId: string, overrides: Record<string, unknown> = {}) {
  return {
    call_id: callId,
    tool_name: "test_tool",
    arguments: { path: "/tmp" },
    policy_source: "tool_requires_approval",
    ...overrides,
  };
}

describe("approval-registry", () => {
  test("reuses only an affirmative exact tool-and-arguments approval within the installed turn", async () => {
    let prompts = 0;
    const context: any = {};
    installTurnApprovalMemo(context, async () => {
      prompts++;
      return true;
    });
    const request = { call_id: "1", name: "bash", arguments: { command: "python test_stats.py" }, policy_source: "tool_requires_approval" };

    expect(await context.requestApproval(request)).toBe(true);
    expect(await context.requestApproval({ ...request, call_id: "2" })).toBe(true);
    expect(await context.requestApproval({ ...request, name: "run_background_command" })).toBe(true);
    expect(await context.requestApproval({ ...request, arguments: { command: "python other.py" } })).toBe(true);
    expect(prompts).toBe(3);

    context.onToolResult({ name: "write_file" }, { is_error: false });
    expect(await context.requestApproval({ ...request, call_id: "3" })).toBe(true);
    expect(prompts).toBe(4);
  });

  test("reads and the same command keep an approval; any other mutating call drops it", async () => {
    let prompts = 0;
    const context: any = {};
    installTurnApprovalMemo(context, async () => {
      prompts++;
      return true;
    });
    const request = { call_id: "1", name: "bash", arguments: { command: "python test_stats.py" }, policy_source: "tool_requires_approval" };
    const ran = (name: string, args: Record<string, unknown> = {}, is_error = false) =>
      context.onToolResult({ name, arguments: args }, { is_error });

    await context.requestApproval(request);
    ran("bash", request.arguments);
    ran("read_file", { path: "stats.py" });
    ran("git_log");
    await context.requestApproval(request);
    expect(prompts).toBe(1);

    ran("bash", { command: "git checkout -- ." });
    await context.requestApproval(request);
    expect(prompts).toBe(2);

    ran("edit_file", { path: "stats.py" }, true);
    await context.requestApproval(request);
    expect(prompts).toBe(3);

    ran("some_mcp_tool");
    await context.requestApproval(request);
    expect(prompts).toBe(4);
  });

  test("bash approval identity ignores description but includes every execution input", async () => {
    let prompts = 0;
    const context: any = {};
    installTurnApprovalMemo(context, async () => {
      prompts++;
      return true;
    });
    const request = {
      call_id: "bash-1",
      name: "bash",
      arguments: {
        command: "python test_pricing.py",
        cwd: "D:/jarvis-lab/py-shop",
        timeout_ms: 30_000,
        description: "Run the focused pricing test",
      },
      policy_source: "tool_requires_approval",
    };

    expect(await context.requestApproval(request)).toBe(true);
    expect(await context.requestApproval({
      ...request,
      call_id: "bash-2",
      arguments: { ...request.arguments, description: "Verify the pricing fix" },
    })).toBe(true);
    expect(prompts).toBe(1);

    expect(await context.requestApproval({
      ...request,
      call_id: "bash-3",
      arguments: { ...request.arguments, cwd: "D:/jarvis-lab/other" },
    })).toBe(true);
    expect(await context.requestApproval({
      ...request,
      call_id: "bash-4",
      arguments: { ...request.arguments, timeout_ms: 45_000 },
    })).toBe(true);
    expect(await context.requestApproval({
      ...request,
      call_id: "bash-5",
      arguments: { ...request.arguments, command: "python test_other.py" },
    })).toBe(true);
    expect(prompts).toBe(4);
  });

  test("does not memoize denied approvals", async () => {
    let prompts = 0;
    const context: any = {};
    installTurnApprovalMemo(context, async () => {
      prompts++;
      return false;
    });
    const request = { call_id: "1", name: "bash", arguments: { command: "python test_stats.py" }, policy_source: "tool_requires_approval" };

    expect(await context.requestApproval(request)).toBe(false);
    expect(await context.requestApproval({ ...request, call_id: "2" })).toBe(false);
    expect(prompts).toBe(2);
  });

  test("resolves to true when approved", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    const p = reg.request(details("call-1"));
    expect(reg.resolve("call-1", true)).toBe(true);
    expect(await p).toBe(true);
  });

  test("resolves to false when rejected", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    const p = reg.request(details("call-2"));
    reg.resolve("call-2", false);
    expect(await p).toBe(false);
  });

  test("auto-denies after timeout", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    const p = reg.request(details("call-3"), 20);
    expect(await p).toBe(false);
  });

  test("caller abort clears a pending approval without waiting for timeout", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    const controller = new AbortController();
    const pending = reg.request({ ...details("call-abort"), signal: controller.signal });

    controller.abort("client disconnected");

    expect(await pending).toBe(false);
    expect(reg.pending()).toBe(0);
    expect(reg.getRecord("call-abort")?.status).toBe("expired");
  });

  test("requestWithReason distinguishes a timeout from a user decision", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    expect(await reg.requestWithReason(details("call-timeout-reason"), 20)).toEqual({
      approved: false,
      reason: "timeout",
    });
  });

  test("requestWithReason distinguishes an abort from a user decision", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    const controller = new AbortController();
    const pending = reg.requestWithReason({ ...details("call-abort-reason"), signal: controller.signal });
    controller.abort("client disconnected");
    expect(await pending).toEqual({ approved: false, reason: "aborted" });

    const preAborted = new AbortController();
    preAborted.abort("already disconnected");
    expect(await reg.requestWithReason({ ...details("call-abort-reason-pre"), signal: preAborted.signal }))
      .toEqual({ approved: false, reason: "aborted" });
  });

  test("requestWithReason reports an explicit decision with the user reason", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    for (const approved of [true, false]) {
      const callId = `call-user-reason-${approved}`;
      const pending = reg.requestWithReason(details(callId));
      expect(reg.resolve(callId, approved)).toBe(true);
      expect(await pending).toEqual({ approved, reason: "user" });
    }
  });

  test("resolve clears the pending entry", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    const p = reg.request(details("call-4"));
    expect(reg.pending()).toBe(1);
    reg.resolve("call-4", true);
    await p;
    expect(reg.pending()).toBe(0);
  });

  test("resolve on unknown id returns false", () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    expect(reg.resolve("nope", true)).toBe(false);
  });

  test("second resolve is a no-op", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    const p = reg.request(details("call-5"));
    expect(reg.resolve("call-5", true)).toBe(true);
    expect(reg.resolve("call-5", false)).toBe(false);
    expect(await p).toBe(true);
  });

  // ── Durable audit record tests ─────────────────────────────────────────────

  test("request creates a durable approval record", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    reg.request(details("call-6", { tool_name: "shell_execute", arguments: { command: "echo ok" } }));
    const record = reg.getRecord("call-6");
    expect(record).toBeDefined();
    expect(record?.request_id).toBe("call-6");
    expect(record?.tool_name).toBe("shell_execute");
    expect(record?.arg_hash).toMatch(/^[0-9a-f]{16}$/);
    expect(record?.policy_source).toBe("tool_requires_approval");
    expect(record?.status).toBe("pending");
    expect(record?.session_id).toBeNull();
  });

  test("durable record includes session and surface when provided", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    reg.request(details("call-7", { session_id: "sess-1", surface: "chat" }));
    const record = reg.getRecord("call-7");
    expect(record?.session_id).toBe("sess-1");
    expect(record?.surface).toBe("chat");
  });

  test("approve updates the durable record to approved", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    const p = reg.request(details("call-8"));
    reg.resolve("call-8", true);
    await p;
    const record = reg.getRecord("call-8");
    expect(record?.status).toBe("approved");
    expect(record?.resolution).toBe("approved");
    expect(record?.resolved_at).toBeTruthy();
  });

  test("reject updates the durable record to rejected", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    const p = reg.request(details("call-9"));
    reg.resolve("call-9", false);
    await p;
    const record = reg.getRecord("call-9");
    expect(record?.status).toBe("rejected");
    expect(record?.resolution).toBe("rejected");
  });

  test("timeout updates the durable record to expired", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    await reg.request(details("call-10"), 20);
    const record = reg.getRecord("call-10");
    expect(record?.status).toBe("expired");
    expect(record?.resolution).toBe("expired");
  });

  test("argument hash is stable for the same arguments", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    reg.request(details("call-11a", { arguments: { b: 2, a: 1 } }));
    reg.request(details("call-11b", { arguments: { a: 1, b: 2 } }));
    const a = reg.getRecord("call-11a")!;
    const b = reg.getRecord("call-11b")!;
    expect(a.arg_hash).toBe(b.arg_hash);
  });

  // ── Audit-key namespacing ─────────────────────────────────────────────────
  // Call ids are unique per turn, not globally. A later turn that reuses an id
  // must get its own durable row instead of colliding on the PRIMARY KEY.

  test("re-requesting a still-pending call id rejects instead of inserting a second row", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    const first = reg.request(details("call-dup"));
    await expect(reg.request(details("call-dup"))).rejects.toThrow(/already pending/i);
    expect(reg.pending()).toBe(1);
    reg.resolve("call-dup", true);
    expect(await first).toBe(true);
    expect(reg.pending()).toBe(0);
  });

  test("a call id reused after its first request settled gets its own durable row", async () => {
    const reg = createApprovalRegistry({ dbPath: ":memory:" });
    const first = reg.request(details("call-reuse"));
    reg.resolve("call-reuse", true);
    expect(await first).toBe(true);

    // Same id, later turn. This must not throw a PRIMARY KEY conflict.
    const second = reg.request(details("call-reuse"));
    expect(reg.pending()).toBe(1);
    reg.resolve("call-reuse", false);
    expect(await second).toBe(false);

    // The decision lands on the newest row; the earlier row keeps its own.
    const record = reg.getRecord("call-reuse")!;
    expect(record.request_id).toMatch(/^call-reuse/);
    expect(record.request_id).not.toBe("call-reuse");
    expect(record.status).toBe("rejected");
    expect(record.resolution).toBe("rejected");
  });
});
