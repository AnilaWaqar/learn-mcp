import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { createAuth } from "./auth";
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
import { registerSkills } from "./skills";
import { registerWidgets } from "./widgets";
import type { TenantContext } from "./tenant";
import { tenantDatabase } from "./tenant-db";
import { userStateFor } from "./user-state";
import { limitWriteTools } from "./write-limit";

// Called by the handler on every request, for the tenant index.ts verified.
// Building a fresh server each time means two requests (even on the same
// Worker instance, even from two different users) never share state.
// Sign-in data and the tenant catalog live in D1 (env.AUTH_DB); the sales
// data and company settings in Neon, in the shared database or the company's
// own; the settings cache in Workers KV (env.CACHE).
export function createServer(tenant: TenantContext, origin: string): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-15", version: "1.0.0" });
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
  // Before any tool is registered: every tool not marked read-only checks the
  // caller's rate limit first (src/write-limit.ts).
  limitWriteTools(server, userState.takeWriteSlot);
  // The MCP Apps widgets (ui:// resources) the sales tools point at.
  registerWidgets(server);
  registerSalesTools(server, inTenant, tenant);
  registerDraftTools(server, inTenant, tenant, userState);
  // Bulk order imports (step 12): the tool puts the rows on the order-imports
  // queue and answers at once; this same Worker's queue() handler (index.ts)
  // writes them in the background.
  registerImportTools(server, inTenant, tenant, env.ORDER_IMPORTS);
  // Year-end sales reports (step 13): start_sales_report starts a
  // generate_sales_report Workflow run with the tenant envelope and answers at
  // once; get_report_status reads the row and the run's state; approve_report
  // (admins only) sends the approval event the run waits for.
  registerReportTools(server, inTenant, tenant, env.GENERATE_SALES_REPORT);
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
  registerSearchTools(server, inTenant, tenant, embedderFor(env));
  // Skills over MCP: the shared skills (monthly-sales-review and
  // sales-policy-answers, in src/skills/) and the caller's own
  // company-playbook skill, built from their company's row.
  registerSkills(server, async () => renderPlaybookSkill(await getPlaybook(env.CACHE, inTenant, tenant)));
  registerCompanyTools(
    server,
    {
      db: env.AUTH_DB,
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
        async remove(memberId) {
          const context = await createAuth(env, origin).$context;
          await context.adapter.delete({ model: "member", where: [{ field: "id", value: memberId }] });
        },
      },
    },
    tenant,
  );
  return server;
}
