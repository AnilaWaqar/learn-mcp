import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerCompanyTools } from "./company-tools";
import { registerSalesTools } from "./sales-tools";
import type { TenantContext } from "./tenant";
import { tenantDatabase } from "./tenant-db";

// Called by the handler on every request, for the tenant index.ts verified.
// Building a fresh server each time means two requests (even on the same
// Worker instance, even from two different users) never share state.
// Sign-in data and the tenant catalog live in D1 (env.AUTH_DB); the sales
// data in Neon, in the shared database or the company's own.
export function createServer(tenant: TenantContext): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-07", version: "1.0.0" });
  // The tenant router picks the company's database once, here. The sales
  // tools only get "run this for my company", so they never know which
  // database, or which tier, they're using. The connection is made on the
  // first query, so tools/list works without a database.
  registerSalesTools(server, tenantDatabase(env, tenant), tenant);
  registerCompanyTools(server, env.AUTH_DB, tenant);
  return server;
}
