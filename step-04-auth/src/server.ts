import { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import type { Caller } from "./identity";
import { registerPrompts } from "./prompts";
import { registerResources } from "./resources";
import { registerCompanyTools, registerTools, type NotesChanged } from "./tools";

// Called by the handler on every request, for the caller index.ts verified.
// Building a fresh server each time means two requests (even on the same
// Worker instance, even from two different users) never share state.
// The notes live in KV (env.NOTES) and the auth data in D1 (env.AUTH_DB),
// which every copy of the Worker shares.
export function createServer(caller: Caller, onNotesChanged: NotesChanged): McpServer {
  const server = new McpServer({ name: "learn-mcp-step-04", version: "1.0.0" });
  // Every note tool and resource is bound to this caller's own notes.
  const owner = { orgId: caller.orgId, userId: caller.userId };
  registerTools(server, env.NOTES, owner, onNotesChanged);
  registerCompanyTools(server, env.AUTH_DB, caller);
  registerResources(server, env.NOTES, owner);
  registerPrompts(server);
  return server;
}
