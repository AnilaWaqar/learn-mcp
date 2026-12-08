import { requireMcpAuth } from "@better-auth/mcp";
import { createMcpHandler } from "agents/mcp/server";
import { AUTH_BASE_PATH, mcpResourceUrl } from "./auth-options";
import { createAuth } from "./auth";
import { safeErrorFields } from "./errors";
import { consumeEventsDeadLetter, consumeEventsMessage, EVENTS_DEAD_LETTER_QUEUE, EVENTS_QUEUE, sweepOutbox } from "./event-delivery";
import { handleQueueBatch } from "./imports";
import { originFromAuthInfo, tenantFromAuthInfo, toAuthInfo } from "./identity";
import { servePage } from "./pages";
import { createServer } from "./server";
import { resolveTenant } from "./tenant";

// The Durable Object class must be exported from the Worker's main module, so
// the runtime can find it for the USER_STATE binding (wrangler.jsonc). It runs
// inside this same Worker, beside /mcp.
export { UserState } from "./user-state";
// The same goes for the Workflow class (step 13), for the
// GENERATE_SALES_REPORT binding.
export { GenerateSalesReport } from "./report-workflow";

// Created once, when the Worker starts. The handler holds no request data:
// for every request it calls the factory to get a brand-new McpServer, built
// for the tenant that index.ts verified (passed in as authInfo).
const mcpHandler = createMcpHandler(({ authInfo }) => createServer(tenantFromAuthInfo(authInfo), originFromAuthInfo(authInfo)), {
  route: "/mcp",
  // Errors the handler catches (including a notification it couldn't deliver)
  // go to the Worker's logs instead of disappearing.
  onerror: (error) => console.error("mcp handler error", safeErrorFields(error)),
});

// A JSON-RPC error for refusals that happen after the token checked out
// (the user left the company, or the token lacks a company).
function refusal(status: 401 | 403, message: string): Response {
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // The sign-in and consent pages, and their script.
    const pageResponse = servePage(url.pathname);
    if (pageResponse) return pageResponse;

    // Better Auth: sign-in, OAuth endpoints and the discovery documents
    // (/.well-known/oauth-protected-resource/mcp and
    // /.well-known/oauth-authorization-server/api/auth).
    if (url.pathname.startsWith(`${AUTH_BASE_PATH}/`) || url.pathname.startsWith("/.well-known/")) {
      return createAuth(env, url.origin).handler(request);
    }

    if (url.pathname === "/mcp") {
      // Browser preflight requests carry no token; the MCP handler answers them.
      if (request.method === "OPTIONS") return mcpHandler(request, env, ctx);

      const auth = createAuth(env, url.origin);
      // requireMcpAuth checks the bearer token's signature, issuer, expiry and
      // audience (it must be issued for this exact /mcp URL). Without a valid
      // token it answers 401 with a WWW-Authenticate header that points the
      // client at our discovery document, which starts the sign-in flow.
      const protectedMcp = requireMcpAuth(
        auth,
        async (verifiedRequest, claims) => {
          // One tenant context per request: company and user from the token,
          // membership and role from the database, and a request ID for logs
          // and background work.
          const result = await resolveTenant(env.AUTH_DB, claims, crypto.randomUUID());
          if (!result.ok) return refusal(result.status, result.message);
          const token = (verifiedRequest.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
          return mcpHandler.fetch(verifiedRequest, { authInfo: toAuthInfo(token, claims, result.tenant, url.origin) });
        },
        { resource: mcpResourceUrl(url.origin) },
      );
      return protectedMcp(request);
    }

    return new Response("Not Found", { status: 404 });
  },

  // The queue consumer (step 12). Cloudflare calls this, later and in the
  // background, with batches from the order-imports queue and from its
  // dead-letter queue (wrangler.jsonc). It acks or retries each message
  // itself, so it never throws: a throw would send the whole batch back.
  //
  // Step 15 adds the events queue and its dead-letter queue: each message
  // says "this company has new events", and the consumer delivers them to
  // webhook subscribers (src/event-delivery.ts).
  async queue(batch, env) {
    if (batch.queue === EVENTS_QUEUE || batch.queue === EVENTS_DEAD_LETTER_QUEUE) {
      for (const message of batch.messages) {
        if (batch.queue === EVENTS_QUEUE) await consumeEventsMessage(message, env);
        else await consumeEventsDeadLetter(message, env);
      }
      return;
    }
    await handleQueueBatch(batch, env);
  },

  // The hourly cron trigger (step 15, wrangler.jsonc): announces events whose
  // announcement was lost after their order committed. Runs as a service
  // identity, not as any person.
  async scheduled(_controller, env, ctx) {
    ctx.waitUntil(
      sweepOutbox(env).then((result) => console.log("event sweep: done", result)),
    );
  },
} satisfies ExportedHandler<Env>;
