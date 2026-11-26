import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerCompanyTools } from "./company-tools";
import { database } from "./db";
import type { Caller } from "./identity";
import { registerSalesTools } from "./sales-tools";

// Called by the handler on every request, for the caller index.ts verified.
// Building a fresh server each time means two requests (even on the same
// Worker instance, even from two different users) never share state.
// Sign-in data lives in D1 (env.AUTH_DB) and the sales data in Neon
// (env.DATABASE_URL), which every copy of the Worker shares.
export function createServer(caller: Caller): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-05", version: "1.0.0" });
  // Every sales tool reads only the caller's company (caller.orgId, from the
  // verified token). The database connection is made lazily, on first query,
  // so tools/list works even before DATABASE_URL is set.
  registerSalesTools(server, () => database(env), caller);
  registerCompanyTools(server, env.AUTH_DB, caller);
  return server;
}
