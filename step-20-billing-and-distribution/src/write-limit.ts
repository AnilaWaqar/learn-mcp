import type { McpServer } from "@modelcontextprotocol/server";
import { safeErrorFields, toolError } from "./errors";
import { SLOT_LIMITS, WRITE_LIMIT, type SlotKind, type WriteSlot } from "./user-state";

// The per-user rate limits on tools (step 11, prompt 5; reads and searches
// added in step 16, see SEARCH_TOOLS below).
//
// Every tool that isn't marked read-only (annotations.readOnlyHint: true)
// checks the caller's rate limit before it does anything: at most WRITE_LIMIT
// write calls per person per company per minute, counted exactly in their own
// UserState Durable Object.
//
// Rather than adding the check by hand to each of the nine write tools (and
// hoping the tenth remembers), this wraps server.registerTool once, in
// createServer, before any tool is registered. Whether a tool is limited
// follows from its own annotations: a tool that writes and forgets to say so
// is limited anyway (anything not explicitly read-only counts as a write), and
// a test checks every write tool the server lists is refused once the limit
// is reached.
//
// The check runs after the SDK has validated the input (a call with bad input
// never reaches a tool, so it isn't counted), and before the tool's own checks
// (role, database), so a refused or failing write still counts: the limit is
// on attempts, which is what stops a runaway script.

export function rateLimitMessage(retryAfterSeconds: number): string {
  return (
    `Rate limit reached: at most ${WRITE_LIMIT} changes per minute for each user, and nothing was done this time. ` +
    `Try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"}. ` +
    "Reading tools (lists, summaries, view_draft) still work meanwhile. If you're making many changes, do them " +
    "more slowly, or combine them (for example one create_order with several lines instead of several orders)."
  );
}

// Step 16 (SECURITY.md R7): reads and the Workers AI search tools are limited
// too, each in its own bucket, so a looping script can't run up the shared AI
// quota or the database for everyone.
export const SEARCH_TOOLS: ReadonlySet<string> = new Set(["search_sales_policy", "find_products"]);

export function slotLimitMessage(kind: SlotKind, retryAfterSeconds: number): string {
  const what =
    kind === "search"
      ? `at most ${SLOT_LIMITS.search} searches by meaning per minute for each user (they share an AI quota with every company)`
      : `at most ${SLOT_LIMITS.read} reads per minute for each user`;
  return (
    `Rate limit reached: ${what}, and nothing was done this time. ` +
    `Try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? "" : "s"}. ` +
    "Ask for more at once instead (a bigger limit, a summary) rather than many small calls."
  );
}

// What the tools need from the caller's UserState.
export interface ToolLimiter {
  takeWriteSlot(): Promise<WriteSlot>;
  takeSlot(kind: SlotKind): Promise<WriteSlot>;
}

// Asks the caller's UserState for a slot. Returns null when the call may go
// ahead, or the tool error to return instead.
async function checkLimit(take: () => Promise<WriteSlot>, tool: string, message: (retryAfterSeconds: number) => string) {
  let slot: WriteSlot;
  try {
    slot = await take();
  } catch (error) {
    // If the limit can't be checked, don't write: failing closed is the safe
    // side for a limit that exists to protect the business data.
    console.error(`${tool}: rate limit check failed`, safeErrorFields(error));
    return toolError("This call couldn't be checked against your rate limit right now, so nothing was done. Try again in a moment.", "state");
  }
  if (slot.ok) return null;
  if (slot.error === "not_your_state") {
    return toolError("Your per-user state couldn't be opened for this sign-in, so nothing was done. Sign in again, then retry.", "state");
  }
  return toolError(message(slot.retryAfterSeconds), "rate_limited");
}

export function limitWriteTools(server: McpServer, limiter: ToolLimiter): void {
  const register = server.registerTool.bind(server);
  // registerTool is generic over each tool's input and output schemas. The
  // wrapper doesn't look inside either: it passes the config through unchanged
  // and calls the original handler with the original arguments. So it's typed
  // loosely here and cast back to registerTool's own type.
  type Handler = (...args: unknown[]) => unknown;
  const wrapped = (name: string, config: { annotations?: { readOnlyHint?: boolean } }, handler: Handler) => {
    if (config.annotations?.readOnlyHint === true) {
      const kinds: SlotKind[] = SEARCH_TOOLS.has(name) ? ["search", "read"] : ["read"];
      const limitedRead: Handler = async (...args) => {
        for (const kind of kinds) {
          const refusal = await checkLimit(() => limiter.takeSlot(kind), name, (seconds) => slotLimitMessage(kind, seconds));
          if (refusal) return refusal;
        }
        return handler(...args);
      };
      return register(name, config as never, limitedRead as never);
    }
    const limited: Handler = async (...args) => {
      const refusal = await checkLimit(() => limiter.takeWriteSlot(), name, rateLimitMessage);
      if (refusal) return refusal;
      return handler(...args);
    };
    return register(name, config as never, limited as never);
  };
  server.registerTool = wrapped as unknown as typeof server.registerTool;
}

// The hand-written Tasks and Events methods (step 16, SECURITY.md R7). They
// aren't tools, so the wrapper above never sees them: index.ts asks this
// before handing the request to the MCP handler. Writes (tasks/update,
// tasks/cancel, events/subscribe, events/unsubscribe) share the write limit,
// reads (tasks/get, events/list, events/poll) the read limit. A refusal is
// HTTP 429 with Retry-After and a JSON-RPC error saying when to try again.
export async function methodLimitRefusal(
  request: Request,
  methodScopes: Record<string, string>,
  writeScope: string,
  limiter: ToolLimiter,
): Promise<Response | null> {
  if (request.method !== "POST") return null;
  let body: { method?: unknown; id?: unknown };
  try {
    body = (await request.clone().json()) as { method?: unknown; id?: unknown };
  } catch {
    return null; // not JSON: the MCP handler answers with a parse error
  }
  if (typeof body.method !== "string" || !(body.method in methodScopes)) return null;
  const isWrite = methodScopes[body.method] === writeScope;
  let slot: WriteSlot;
  try {
    slot = isWrite ? await limiter.takeWriteSlot() : await limiter.takeSlot("read");
  } catch (error) {
    console.error(`${body.method}: rate limit check failed`, safeErrorFields(error));
    slot = { ok: false, error: "rate_limited", retryAfterSeconds: 5 };
  }
  if (slot.ok) return null;
  const retryAfter = slot.error === "rate_limited" ? slot.retryAfterSeconds : 5;
  const id = typeof body.id === "string" || typeof body.id === "number" ? body.id : null;
  const message = isWrite ? rateLimitMessage(retryAfter) : slotLimitMessage("read", retryAfter);
  return Response.json(
    { jsonrpc: "2.0", id, error: { code: -32000, message: `${body.method}: ${message}` } },
    { status: 429, headers: { "Retry-After": String(retryAfter) } },
  );
}
