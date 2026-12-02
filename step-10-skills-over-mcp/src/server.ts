import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { createAuth } from "./auth";
import { registerCompanyTools } from "./company-tools";
import { embedderFor } from "./embed";
import { registerSalesTools } from "./sales-tools";
import { registerSearchTools } from "./search-tools";
import { getPlaybook, renderPlaybookSkill } from "./playbook";
import { registerSkills } from "./skills";
import { registerWidgets } from "./widgets";
import type { TenantContext } from "./tenant";
import { tenantDatabase } from "./tenant-db";

// Called by the handler on every request, for the tenant index.ts verified.
// Building a fresh server each time means two requests (even on the same
// Worker instance, even from two different users) never share state.
// Sign-in data and the tenant catalog live in D1 (env.AUTH_DB); the sales
// data and company settings in Neon, in the shared database or the company's
// own; the settings cache in Workers KV (env.CACHE).
export function createServer(tenant: TenantContext, origin: string): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-10", version: "1.0.0" });
  // The tenant router picks the company's database once, here. The tools only
  // get "run this for my company", so they never know which database, or
  // which tier, they're using. The connection is made on the first query, so
  // tools/list works without a database.
  const inTenant = tenantDatabase(env, tenant);
  // The MCP Apps widgets (ui:// resources) the sales tools point at.
  registerWidgets(server);
  registerSalesTools(server, inTenant, tenant);
  // Search by meaning: bge-m3 through the AI binding, or the offline test
  // embedder when EMBEDDINGS is "test" (the tests set it).
  registerSearchTools(server, inTenant, tenant, embedderFor(env));
  // Skills over MCP: the shared skills (monthly-sales-review and
  // sales-policy-answers, in src/skills/) and the caller's own
  // company-playbook skill, built from their company's row.
  registerSkills(server, async () => {
    const playbook = await getPlaybook(env.CACHE, inTenant, tenant);
    return playbook ? renderPlaybookSkill(playbook) : null;
  });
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
