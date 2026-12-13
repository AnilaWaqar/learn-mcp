import { tracing } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { errorTypeFor, outcomeOf } from "../src/audit";
import { toolError } from "../src/errors";
import { errorTypeOf, exceptionType, logToolCall, span, type ToolCallLog } from "../src/observability";

// Step 17, prompt 5: the tool_call log line, error types and custom spans
// (src/observability.ts, OBSERVABILITY.md).

afterEach(() => vi.restoreAllMocks());

describe("error types", () => {
  it("tag a tool error for the logs without ever reaching the client", () => {
    const result = toolError("The database couldn't complete list_orders right now.", "database");
    expect(errorTypeOf(result)).toBe("database");
    // What the client gets is the JSON: the tag isn't in it.
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      isError: true,
      content: [{ type: "text", text: "The database couldn't complete list_orders right now." }],
    });
    // Wrappers that add to a result (untrusted marking, confirmations) keep it.
    expect(errorTypeOf({ ...result, _meta: { extra: true } })).toBe("database");
  });

  it("default to refused: a rule said no", () => {
    expect(errorTypeOf(toolError("That cursor isn't one list_orders made."))).toBe("refused");
  });

  it("come from the outcome, the tag or the exception's class name, and are null when all went well", () => {
    expect(errorTypeFor("ok", { content: [] })).toBeNull();
    expect(errorTypeFor("task_started", { resultType: "task" })).toBeNull();
    expect(errorTypeFor("error", toolError("No report x in this company.", "not_found"))).toBe("not_found");
    expect(errorTypeFor("error", { isError: true, content: [] })).toBe("refused");
    expect(errorTypeFor("rate_limited", toolError("Rate limit reached.", "rate_limited"))).toBe("rate_limited");
    expect(errorTypeFor("needs_confirmation", { resultType: "input_required" })).toBe("confirmation");
    expect(errorTypeFor("exception", undefined, new TypeError("bad sara.malik@example.com"))).toBe("TypeError");
  });

  it("agree with the audit outcome for a rate-limit refusal", () => {
    const refusal = toolError("Rate limit reached: try again in 30 seconds.", "rate_limited");
    const outcome = outcomeOf(refusal);
    expect(outcome).toBe("rate_limited");
    expect(errorTypeFor(outcome, refusal)).toBe("rate_limited");
  });

  it("name an exception by its class only, never its message", () => {
    const error = new Error("connect failed postgresql://app:npg_secret@host/db for sara.malik@example.com");
    error.name = "PostgresError";
    expect(exceptionType(error)).toBe("PostgresError");
    expect(exceptionType("just a string")).toBe("string");
  });
});

describe("the tool_call log line", () => {
  const line: ToolCallLog = {
    event: "tool_call",
    tool: "list_orders",
    orgId: "org_abc",
    userId: "user_1",
    clientId: null,
    requestId: "req_1",
    outcome: "ok",
    errorType: null,
    durationMs: 12,
  };

  it("is one object (so Workers Logs indexes its fields), at log level when it went fine", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    logToolCall(line);
    expect(log).toHaveBeenCalledWith(line);
    expect(log.mock.calls[0]).toHaveLength(1);
    expect(error).not.toHaveBeenCalled();
  });

  it("is at error level for an error or an exception, so a level filter finds it", () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    logToolCall({ ...line, outcome: "error", errorType: "database" });
    logToolCall({ ...line, outcome: "exception", errorType: "TypeError" });
    expect(error).toHaveBeenCalledTimes(2);
    expect(log).not.toHaveBeenCalled();
  });
});

describe("custom spans", () => {
  it("return the work's value, and let its error through unchanged", async () => {
    expect(await span("test.ok", { orgId: "org_abc" }, async () => 42)).toBe(42);
    const failure = new RangeError("nope");
    await expect(span("test.fail", {}, async () => Promise.reject(failure))).rejects.toBe(failure);
  });

  // Only where the runtime gives us tracing: then the span must carry the
  // attributes, and a failure must be recorded as an error, with the
  // exception's class name and a message cleaned of data.
  it.skipIf(typeof tracing?.enterSpan !== "function")("record the attributes, the status and a cleaned exception", async () => {
    const recorded = {
      attributes: {} as Record<string, unknown>,
      status: [] as unknown[],
      exceptions: [] as unknown[],
    };
    const fake = {
      setAttributes: (a: Record<string, unknown>) => Object.assign(recorded.attributes, a),
      setStatus: (s: unknown) => recorded.status.push(s),
      recordException: (e: unknown) => recorded.exceptions.push(e),
    };
    vi.spyOn(tracing, "enterSpan").mockImplementation(((_name: string, callback: (s: unknown) => unknown) => callback(fake)) as never);

    await span("db.transaction", { orgId: "org_abc", readOnly: false }, async () => "fine");
    expect(recorded.attributes).toEqual({ orgId: "org_abc", readOnly: false });
    expect(recorded.status).toEqual([{ code: "ok" }]);

    const error = new Error("insert failed for sara.malik@example.com");
    error.name = "PostgresError";
    await expect(span("db.transaction", { orgId: "org_abc" }, async () => Promise.reject(error))).rejects.toBe(error);
    expect(recorded.status.at(-1)).toEqual({ code: "error", message: "PostgresError" });
    expect(JSON.stringify(recorded.exceptions)).not.toContain("sara.malik");
    expect(recorded.exceptions[0]).toMatchObject({ name: "PostgresError" });
  });
});
