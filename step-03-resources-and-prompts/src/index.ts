import { createMcpHandler } from "agents/mcp/server";
import { createServer } from "./server";

// Created once, when the Worker starts. The handler holds no request data:
// for every request it calls createServer() to get a brand-new McpServer.
const mcpHandler = createMcpHandler(() => createServer(notifyNotesChanged), {
  route: "/mcp",
  // Errors the handler catches (including a notification it couldn't deliver)
  // go to the Worker's logs instead of disappearing.
  onerror: (error) => console.error("mcp handler error", error),
});

// Tells clients the resource list changed, by publishing on the handler's
// event bus to every open subscriptions/listen stream. There is no session to
// push to (the 2026-07-28 spec removed them), so a client that wants to hear
// about changes must hold a listen stream open. And the bus lives in this copy
// of the Worker's memory, so it only reaches streams opened on this same copy:
// a client whose stream landed on another copy, or in another region, hears
// nothing. That's fine for this step, because the notification is only a hint
// (clients can always list again) and nothing breaks if no one hears it.
// Reaching every client needs one shared place that holds the streams, such
// as a Durable Object (step 11).
function notifyNotesChanged(): void {
  mcpHandler.notify.resourcesChanged();
}

export default {
  // Wrangler needs an object with fetch() as the default export, not the handler itself.
  fetch(request, env, ctx) {
    return mcpHandler(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;
