import { McpServer } from "@modelcontextprotocol/server";
import { registerTools } from "./tools";

// Called by the handler on every request. Building a fresh server each time
// means two requests (even on the same Worker instance) never share state.
export function createServer(): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-01", version: "1.0.0" });
  registerTools(server);
  return server;
}
