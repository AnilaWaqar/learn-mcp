import { McpServer } from "@modelcontextprotocol/server";
import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { describe, expect, it } from "vitest";
import { registerBadCreateNote } from "../src/bad-tools";
import { mcpRequest, readReply, toolCall } from "./mcp";

// Serve the bad tool on a throwaway server, so the comparison in
// tool-design-comparison.md shows what a model really gets back from it.
const badHandler = createMcpHandler(() => {
  const server = new McpServer({ name: "bad-example", version: "0.0.0" });
  // A made-up owner: this throwaway server never sees a real token.
  registerBadCreateNote(server, env.NOTES, { orgId: "org_bad", userId: "user_bad" });
  return server;
});

async function send(request: Request<unknown, IncomingRequestCfProperties>) {
  return readReply(await badHandler(request, env, createExecutionContext()));
}

describe("the badly designed tool", () => {
  it("tells the model almost nothing about itself", async () => {
    const reply = await send(mcpRequest(1, "tools/list"));
    const [tool] = reply.result?.tools as Record<string, unknown>[];
    expect(tool).not.toHaveProperty("description");
    expect(tool).not.toHaveProperty("outputSchema");
    expect(tool).not.toHaveProperty("annotations");
  });

  it("returns no ID after creating a note", async () => {
    const reply = await send(toolCall(2, "save", { t: "Call the dentist", b: "Book a check-up" }));
    expect(reply.result?.content).toEqual([{ type: "text", text: "ok" }]);
    expect(reply.result).not.toHaveProperty("structuredContent");
  });

  it("gives an error the model can't act on", async () => {
    const reply = await send(toolCall(3, "save", { t: "x", b: "y", c: "shopping" }));
    expect(reply.result?.isError).toBe(true);
    expect((reply.result?.content as { text: string }[])[0]!.text).toBe("bad c");
  });
});
