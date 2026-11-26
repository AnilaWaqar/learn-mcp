import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { registerPrompts } from "./prompts";
import { registerResources } from "./resources";
import { registerTools, type NotesChanged } from "./tools";

// Called by the handler on every request. Building a fresh server each time
// means two requests (even on the same Worker instance) never share state.
// The notes themselves live in KV (env.NOTES), which every copy of the Worker shares.
// The same notes are reachable three ways: as tools (the model decides), as
// note:// resources (the user or app decides) and through the summarize_notes
// prompt (the user decides).
export function createServer(onNotesChanged: NotesChanged): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-03", version: "1.0.0" });
  registerTools(server, env.NOTES, onNotesChanged);
  registerResources(server, env.NOTES);
  registerPrompts(server);
  return server;
}
