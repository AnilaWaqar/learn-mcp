import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { auditSink, auditToolCalls } from "./audit";
import { createAuth } from "./auth";
import { removeMemberUnlessLastAdmin } from "./membership";
import { confirmationCodec, confirmer } from "./confirm";
import { registerCompanyTools } from "./company-tools";
import { registerDraftTools } from "./draft-tools";
import { registerImportTools } from "./import-tools";
import { embedderFor } from "./embed";
import { registerEventMethods } from "./event-methods";
import { registerEventTools } from "./event-tools";
import { registerReportTasks, registerReportTools } from "./report-tools";
import { registerSalesTools } from "./sales-tools";
import { registerSearchTools } from "./search-tools";
import { getPlaybook, renderPlaybookSkill } from "./playbook";
import { requireToolScopes } from "./scopes";
import { registerSkills } from "./skills";
import { registerWidgets } from "./widgets";
import type { TenantContext } from "./tenant";
import { tenantDatabase } from "./tenant-db";
import { markUntrustedResults } from "./untrusted";
import { companyUsageFor, userStateFor } from "./user-state";
import { registerBillingTools } from "./billing-tools";
import { startCheckout } from "./billing-checkout";
import { upgradeLink } from "./billing-link";
import { meterToolCalls, type UpgradeHint } from "./plan-meter";
import { PLANS, type PaidPlanId, type PlanId } from "./plans";
import { registerDashboardTools } from "./dashboard-tools";
import { limitWriteTools } from "./write-limit";

// Called by the handler on every request, for the tenant index.ts verified.
// Building a fresh server each time means two requests (even on the same
// Worker instance, even from two different users) never share state.
// Sign-in data and the tenant catalog live in D1 (env.AUTH_DB); the sales
// data and company settings in Neon, in the shared database or the company's
// own; the settings cache in Workers KV (env.CACHE).
export function createServer(tenant: TenantContext, origin: string): McpServer {
  // Confirmations (step 16, src/confirm.ts): one HMAC codec per request,
  // bound to this tenant. The SDK runs its verify on every retry that carries
  // a requestState, BEFORE the tool's handler, and answers a changed, expired
  // or someone else's state with -32602; the handler then reads the payload.
  const codec = confirmationCodec(env.CONFIRM_STATE_KEY, tenant);
  const server = new McpServer(
    { name: "learn-mcp-step-20", version: "1.2.0" },
    { requestState: { verify: (state, ctx) => codec.verify(state, ctx) } },
  );
  const confirm = confirmer(codec);
  // The tenant router picks the company's database once, here. The tools only
  // get "run this for my company", so they never know which database, or
  // which tier, they're using. The connection is made on the first query, so
  // tools/list works without a database.
  const inTenant = tenantDatabase(env, tenant);
  // The caller's own UserState Durable Object (step 11), named from the
  // verified company and user. Getting the handle sends nothing; the object
  // is reached only when a tool uses it. State that must last between calls
  // (the draft order, the rate-limit count) lives there, so this server can
  // stay stateless.
  const userState = userStateFor(env.USER_STATE, tenant);
  // Before any tool is registered: every tool gets the OAuth scope it needs
  // from the one table in src/scopes.ts (a tool with no scope can't be
  // registered), and every resource needs the read scope (step 16).
  requireToolScopes(server);
  // The audit log (step 16, src/audit.ts). Installed before the rate limit,
  // so it wraps it: refused calls are recorded too.
  auditToolCalls(server, tenant, auditSink(env.AUDIT));
  // Every tool checks the caller's rate limit first: writes, reads and the
  // Workers AI searches each have their own (src/write-limit.ts, step 16).
  limitWriteTools(server, userState);
  // Step 20 (BILLING.md): every tool call is checked against the company's
  // plan and counted, in the company's own usage counter (one Durable Object
  // per company, org:<orgId>). Installed after the rate limit, so a call the
  // rate limit refused never uses up the plan.
  const usage = companyUsageFor(env.COMPANY_USAGE, tenant);
  const hideUpsell = upsellHiddenFor(env.UPGRADE_LINKS_HIDDEN_FOR, tenant.clientId);
  const hint = upgradeHint(tenant, origin, hideUpsell);
  meterToolCalls(server, usage, hint);
  // Every tool says whether its results carry text people typed (names,
  // policy text, imported values); those are marked untrusted in their
  // description and in every result (src/untrusted.ts, step 16).
  markUntrustedResults(server);
  // The MCP Apps widgets (ui:// resources) the sales tools point at.
  registerWidgets(server);
  registerSalesTools(server, inTenant, tenant);
  // The generative UI (step 19): show_dashboard composes one screen from
  // approved panels, and get_sales_forecast gives a labelled estimate.
  registerDashboardTools(server, inTenant, tenant, userState, env.CACHE);
  registerDraftTools(server, inTenant, tenant, userState, confirm);
  // Bulk order imports (step 12): the tool puts the rows on the order-imports
  // queue and answers at once; this same Worker's queue() handler (index.ts)
  // writes them in the background.
  registerImportTools(server, inTenant, tenant, env.ORDER_IMPORTS, confirm, usage);
  // Year-end sales reports (step 13): start_sales_report starts a
  // generate_sales_report Workflow run with the tenant envelope and answers at
  // once; get_report_status reads the row and the run's state; approve_report
  // (admins only) sends the approval event the run waits for.
  registerReportTools(server, inTenant, tenant, env.GENERATE_SALES_REPORT, confirm, { usage, hint });
  // The same job as an MCP task (step 14): generate_sales_report returns a
  // task handle to a client that declared the Tasks extension, and tasks/get
  // reads the report row and the run. Listed in server/discover.
  registerReportTasks(server, inTenant, tenant, env.GENERATE_SALES_REPORT);
  // Business events (step 15): events/list, events/poll, events/subscribe and
  // events/unsubscribe (the Events extension). Webhook subscriptions live in
  // the caller's own UserState. Listed in server/discover.
  registerEventMethods(server, inTenant, tenant, userState);
  // The fallback for clients without Events (Claude today): list_recent_events.
  registerEventTools(server, inTenant, tenant);
  // Search by meaning: bge-m3 through the AI binding, or the offline test
  // embedder when EMBEDDINGS is "test" (the tests set it).
  registerSearchTools(server, inTenant, tenant, embedderFor(env), confirm);
  // Skills over MCP: the shared skills (monthly-sales-review and
  // sales-policy-answers, in src/skills/) and the caller's own
  // company-playbook skill, built from their company's row.
  // Step 20: the plan and usage, and upgrading through Stripe Checkout.
  registerBillingTools(
    server,
    inTenant,
    tenant,
    {
      usage,
      hideUpsell,
      link: (plan) => upgradeLink(env, origin, tenant, plan),
      checkout: (plan) => startCheckout(env, inTenant, tenant, plan, origin),
    },
    confirm,
  );
  registerSkills(server, async () => renderPlaybookSkill(await getPlaybook(env.CACHE, inTenant, tenant)));
  registerCompanyTools(
    server,
    {
      db: env.AUTH_DB,
      confirm,
      kv: env.CACHE,
      inTenant,
      // Better Auth's organization plugin owns the member table. Its own
      // add/remove endpoints need a browser session, which an MCP call doesn't
      // have, so the tools use its server-side API (addMember) and its
      // database adapter, after checking the caller is an admin themselves.
      members: {
        async add(userId, orgId, role) {
          await createAuth(env, origin).api.addMember({ body: { userId, organizationId: orgId, role } });
        },
        // Straight to D1, in one statement that also keeps the last admin
        // (src/membership.ts, step 16).
        remove: (memberId, orgId) => removeMemberUnlessLastAdmin(env.AUTH_DB, memberId, orgId),
      },
    },
    tenant,
  );
  return server;
}

// UPGRADE_LINKS_HIDDEN_FOR (DISTRIBUTION.md): the OAuth client IDs of apps
// listed in a directory that doesn't allow selling inside it (ChatGPT's). Those
// clients keep every limit, but see no prices, no upgrade links and no
// upgrade_plan tool.
export function upsellHiddenFor(setting: string | undefined, clientId: string): boolean {
  return (setting ?? "")
    .split(",")
    .map((id) => id.trim())
    .filter(Boolean)
    .includes(clientId);
}

const NEXT_PLAN: Record<PlanId, PaidPlanId | null> = { free: "pro", pro: "team", team: null };

// What a "plan limit reached" message says about upgrading, for this caller.
function upgradeHint(tenant: TenantContext, origin: string, hidden: boolean): UpgradeHint {
  return async () => {
    // A ChatGPT listing may explain the gap and point to an information page,
    // but not to checkout (OpenAI's plugin guidelines, 5.1).
    if (hidden) return `Ask an owner or admin of your company about the plan; what each plan includes is at ${origin}/plans.`;
    const usage = await companyUsageFor(env.COMPANY_USAGE, tenant).snapshot();
    const next = usage.ok ? NEXT_PLAN[usage.usage.plan] : "pro";
    if (!next) return "Your company is on the highest plan; to raise its limits, contact Stockroom.";
    if (tenant.role !== "admin") {
      return `Only an owner or admin of your company can upgrade (for example to ${PLANS[next].name}); get_my_plan shows the plans.`;
    }
    const link = await upgradeLink(env, origin, tenant, next);
    return (
      `To upgrade to ${PLANS[next].name} ($${PLANS[next].priceUsdPerMonth}/month), open this link in your browser; it goes to ` +
      `Stripe Checkout, outside the chat: ${link} (or call upgrade_plan).`
    );
  };
}
