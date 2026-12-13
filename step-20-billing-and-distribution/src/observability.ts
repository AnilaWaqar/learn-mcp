// Observability (step 17, prompt 5): one structured log line per tool call,
// and custom spans around the work Cloudflare doesn't trace on its own.
//
// Where to look when something breaks is in OBSERVABILITY.md.
//
// Two rules for everything written here:
//  - Only fields that say WHAT happened, never WITH WHICH DATA: no tool
//    arguments, no results, no emails, names or free text, no secrets. The
//    company and user appear as their IDs, which are opaque.
//  - Log one OBJECT, not a string. Workers Logs indexes an object's fields, so
//    the dashboard can filter on `event = tool_call AND outcome = error`; a
//    string can only be searched as text.
import { tracing } from "cloudflare:workers";
import { redactSecrets } from "./errors";

// ---------------------------------------------------------------------------
// Error types

// Why a tool call ended in an error, in a few words a dashboard can group by.
// The model never sees this: it reads the error's text, which says what to do
// next. This is for the person reading the logs.
export const ERROR_TYPES = [
  "refused", // a business rule said no: bad cursor, report not ready, last admin...
  "not_found", // no such report, import, invitation or member in this company
  "forbidden", // the caller's role can't do this (a member, not an admin)
  "database", // Neon or D1 failed (unreachable, timeout, a constraint we didn't expect)
  "queue", // a Cloudflare Queue send failed
  "workflow", // starting or talking to a Workflow run failed
  "search", // Workers AI or the vector search failed
  "state", // the caller's Durable Object (draft, rate limit) couldn't be used
  "rate_limited", // the caller's rate limit said no
  "plan_limit", // the company's plan has no room left this month (step 20)
  "billing", // Stripe couldn't be reached, or a checkout couldn't be started (step 20)
  "confirmation", // the action needs the user to confirm first (not a failure)
] as const;
export type ErrorType = (typeof ERROR_TYPES)[number];

// The tag lives under a symbol: JSON.stringify skips symbol keys, so it never
// reaches the client or the model, but `{ ...result }` copies it, so the
// wrappers that add to a result (untrusted marking, confirmations) keep it.
const ERROR_TYPE = Symbol.for("com.stockroom/error-type");

export function tagErrorType<T extends object>(result: T, type: ErrorType): T {
  (result as Record<symbol, unknown>)[ERROR_TYPE] = type;
  return result;
}

export function errorTypeOf(result: unknown): ErrorType | undefined {
  if (!result || typeof result !== "object") return undefined;
  const type = (result as Record<symbol, unknown>)[ERROR_TYPE];
  return typeof type === "string" && (ERROR_TYPES as readonly string[]).includes(type) ? (type as ErrorType) : undefined;
}

// ---------------------------------------------------------------------------
// The tool_call log line

export interface ToolCallLog {
  event: "tool_call";
  tool: string;
  orgId: string;
  userId: string;
  clientId: string | null;
  requestId: string;
  outcome: string; // the audit outcome: ok, error, needs_confirmation, rate_limited, task_started, exception
  errorType: string | null; // an ErrorType, or the exception's class name; null when it went fine
  durationMs: number;
}

// Writes the line: console.error for failures, so "level = error" finds them
// too; console.log for everything else.
export function logToolCall(line: ToolCallLog): void {
  const failed = line.outcome === "error" || line.outcome === "exception";
  (failed ? console.error : console.log)(line);
}

// The error type for an exception: its class name only (TypeError,
// PostgresError...), never its message, which can carry data.
export function exceptionType(error: unknown): string {
  if (error instanceof Error) return redactSecrets(error.name).slice(0, 60) || "Error";
  return typeof error;
}

// ---------------------------------------------------------------------------
// Custom spans

export type SpanAttributes = Record<string, string | number | boolean | undefined>;

// Runs `work` inside a custom span named `name`, so it shows as its own bar in
// the request's trace with how long it took. If `work` throws, the span
// records the exception and an error status, then the error goes on as before.
//
// Attributes must be safe in the same way as the logs: IDs, names of tables,
// queues and tools, counts. Never data.
//
// Where tracing isn't available (some test setups, or traces turned off),
// `work` simply runs: a span must never break the thing it measures.
export async function span<T>(name: string, attributes: SpanAttributes, work: () => Promise<T>): Promise<T> {
  if (typeof tracing?.enterSpan !== "function") return work();
  return tracing.enterSpan(name, async (s) => {
    s.setAttributes(attributes);
    try {
      const result = await work();
      s.setStatus({ code: "ok" });
      return result;
    } catch (error) {
      s.recordException(error instanceof Error ? { name: exceptionType(error), message: redactSecrets(error.message).slice(0, 200) } : String(error));
      s.setStatus({ code: "error", message: exceptionType(error) });
      throw error;
    }
  });
}
