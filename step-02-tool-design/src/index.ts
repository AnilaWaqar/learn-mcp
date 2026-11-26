import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler holds no request data:
// for every request it calls createServer() to get a brand-new McpServer.
const mcpHandler = createMcpHandler(createServer, { route: "/mcp" });

export default {
  // Wrangler needs an object with fetch() as the default export, not the handler itself.
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
