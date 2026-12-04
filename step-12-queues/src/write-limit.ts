import type { McpServer } from "@modelcontextprotocol/server";
import { safeErrorFields, toolError } from "./errors";
import { WRITE_LIMIT, type WriteSlot } from "./user-state";

// The per-user rate limit on write tools (step 11, prompt 5).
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

// Asks the caller's UserState for a write slot. Returns null when the call may
// go ahead, or the tool error to return instead.
async function checkWriteLimit(takeWriteSlot: () => Promise<WriteSlot>, tool: string) {
  let slot: WriteSlot;
  try {
    slot = await takeWriteSlot();
  } catch (error) {
    // If the limit can't be checked, don't write: failing closed is the safe
    // side for a limit that exists to protect the business data.
    console.error(`${tool}: rate limit check failed`, safeErrorFields(error));
    return toolError("This change couldn't be checked against your rate limit right now, so nothing was done. Try again in a moment.");
  }
  if (slot.ok) return null;
  if (slot.error === "not_your_state") {
    return toolError("Your per-user state couldn't be opened for this sign-in, so nothing was done. Sign in again, then retry.");
  }
  return toolError(rateLimitMessage(slot.retryAfterSeconds));
}

export function limitWriteTools(server: McpServer, takeWriteSlot: () => Promise<WriteSlot>): void {
  const register = server.registerTool.bind(server);
  // registerTool is generic over each tool's input and output schemas. The
  // wrapper doesn't look inside either: it passes the config through unchanged
  // and calls the original handler with the original arguments. So it's typed
  // loosely here and cast back to registerTool's own type.
  type Handler = (...args: unknown[]) => unknown;
  const wrapped = (name: string, config: { annotations?: { readOnlyHint?: boolean } }, handler: Handler) => {
    if (config.annotations?.readOnlyHint === true) {
      return register(name, config as never, handler as never);
    }
    const limited: Handler = async (...args) => {
      const refusal = await checkWriteLimit(takeWriteSlot, name);
      if (refusal) return refusal;
      return handler(...args);
    };
    return register(name, config as never, limited as never);
  };
  server.registerTool = wrapped as unknown as typeof server.registerTool;
}
