import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerTools } from "./tools";

// Called by the handler on every request. Building a fresh server each time
// means two requests (even on the same Worker instance) never share state.
// The notes themselves live in KV (env.NOTES), which every copy of the Worker shares.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-02", version: "1.0.0" });
  registerTools(server, env.NOTES);
  return server;
}
