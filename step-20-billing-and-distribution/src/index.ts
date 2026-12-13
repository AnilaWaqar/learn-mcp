import { requireMcpAuth } from "@better-auth/mcp";
import { OAuthError, OAuthErrorCode, bearerAuthChallengeResponse } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { AUTH_BASE_PATH, mcpResourceUrl, resourceMetadataUrl } from "./auth-options";
import { BASELINE_SCOPE, METHOD_SCOPES, SCOPES, STOCKROOM_SCOPES, grantedScopes, methodScopeChallenge } from "./scopes";
import { createAuth } from "./auth";
import { safeErrorFields } from "./errors";
import { consumeEventsDeadLetter, consumeEventsMessage, EVENTS_DEAD_LETTER_QUEUE, EVENTS_QUEUE, sweepOutbox } from "./event-delivery";
import { AUDIT_DEAD_LETTER_QUEUE, AUDIT_QUEUE, consumeAuditBatch, consumeAuditDeadLetter } from "./audit";
import { handleQueueBatch } from "./imports";
import { originFromAuthInfo, tenantFromAuthInfo, toAuthInfo } from "./identity";
import { servePage } from "./pages";
import { handleStripeWebhook, WEBHOOK_PATH } from "./billing-webhook";
import { serveLegalPage } from "./legal";
import { DONE_PATH, handleCheckoutDone, handleUpgradeLink, UPGRADE_PATH } from "./billing-link";
import { createServer } from "./server";
import { resolveTenant } from "./tenant";
import { userStateFor } from "./user-state";
import { methodLimitRefusal } from "./write-limit";

// The Durable Object class must be exported from the Worker's main module, so
// the runtime can find it for the USER_STATE binding (wrangler.jsonc). It runs
// inside this same Worker, beside /mcp.
export { UserState } from "./user-state";
// The same goes for the Workflow class (step 13), for the
// GENERATE_SALES_REPORT binding.
export { GenerateSalesReport } from "./report-workflow";
// Step 20: one usage counter per company (COMPANY_USAGE binding).
export { CompanyUsage } from "./company-usage";

// Created once, when the Worker starts. The handler holds no request data:
// for every request it calls the factory to get a brand-new McpServer, built
// for the tenant that index.ts verified (passed in as authInfo).
const mcpHandler = createMcpHandler(({ authInfo }) => createServer(tenantFromAuthInfo(authInfo), originFromAuthInfo(authInfo)), {
  route: "/mcp",
  // Errors the handler catches (including a notification it couldn't deliver)
  // go to the Worker's logs instead of disappearing.
  onerror: (error) => console.error("mcp handler error", safeErrorFields(error)),
});

// Refusals that happen after the token's signature, issuer, audience and
// expiry checked out (step 16 makes both kinds clear, SECURITY.md R4):
//  - 401: the token itself is unusable here (no user or company in it). Like
//    every 401 from /mcp it carries WWW-Authenticate with invalid_token and
//    where the resource metadata is, so the client knows to sign in again.
//  - 403: the token is fine, but this person may not use this company any
//    more (removed). Signing in again with the same company won't help, so
//    there's no challenge to answer, just a clear message.
// A missing SCOPE is the third kind: 403 insufficient_scope (src/scopes.ts).
function refusal(status: 401 | 403, message: string, origin: string): Response {
  if (status === 401) {
    return bearerAuthChallengeResponse(new OAuthError(OAuthErrorCode.InvalidToken, message), {
      resourceMetadataUrl: resourceMetadataUrl(origin),
    });
  }
  return Response.json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }, { status });
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // The sign-in and consent pages, and their script.
    const pageResponse = servePage(url.pathname, request.method);
    if (pageResponse) return pageResponse;

    // Step 20, billing (BILLING.md): Stripe's webhook, the upgrade link that
    // redirects to Stripe Checkout, and the page Stripe sends people back to.
    // None of these is behind the bearer token: the webhook is checked by
    // Stripe's signature, the link by its sealed token and a fresh role check.
    if (url.pathname === WEBHOOK_PATH) return handleStripeWebhook(request, env);
    if (url.pathname === UPGRADE_PATH) return handleUpgradeLink(request, env);
    if (url.pathname === DONE_PATH) return handleCheckoutDone(request);
    // The privacy policy, terms and plans page a directory listing links to.
    const legal = serveLegalPage(url.pathname, request.method);
    if (legal) return legal;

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
      // requireMcpAuth checks the bearer token's signature (this server's own
      // key), issuer (this server's /api/auth), audience (this exact /mcp URL,
      // so a token minted for any other server is refused) and expiry.
      // Without a valid token it answers 401 with a WWW-Authenticate header
      // that points the client at our discovery document and names the scopes
      // to ask for, which starts the sign-in flow. A valid token without the
      // baseline read scope gets 403 insufficient_scope.
      const protectedMcp = requireMcpAuth(
        auth,
        async (verifiedRequest, claims) => {
          // The hand-written Tasks and Events methods need their scope too
          // (tools and resources are checked by the SDK, src/scopes.ts).
          const scopeRefusal = await methodScopeChallenge(verifiedRequest, grantedScopes(claims), resourceMetadataUrl(url.origin));
          if (scopeRefusal) return scopeRefusal;
          // One tenant context per request: company and user from the token,
          // membership and role from the database, and a request ID for logs
          // and background work.
          const result = await resolveTenant(env.AUTH_DB, claims, crypto.randomUUID());
          if (!result.ok) return refusal(result.status, result.message, url.origin);
          // The Tasks and Events methods count against the same per-user
          // limits as the tools (step 16; tools are limited in src/write-limit.ts).
          const limited = await methodLimitRefusal(verifiedRequest, METHOD_SCOPES, SCOPES.write, userStateFor(env.USER_STATE, result.tenant));
          if (limited) return limited;
          // The token is kept only to describe this request to the SDK. It is
          // never sent anywhere: no outbound call carries the user's token
          // (test/tokens.test.ts proves it), so there is no token passthrough.
          const token = (verifiedRequest.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
          return mcpHandler.fetch(verifiedRequest, { authInfo: toAuthInfo(token, claims, result.tenant, url.origin) });
        },
        {
          resource: mcpResourceUrl(url.origin),
          requiredScopes: [BASELINE_SCOPE],
          challengeScopes: STOCKROOM_SCOPES,
        },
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
    // Step 16: the audit log (src/audit.ts), written a whole batch at a time.
    if (batch.queue === AUDIT_QUEUE) {
      await consumeAuditBatch(batch.messages, env);
      return;
    }
    if (batch.queue === AUDIT_DEAD_LETTER_QUEUE) {
      consumeAuditDeadLetter(batch.messages);
      return;
    }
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
