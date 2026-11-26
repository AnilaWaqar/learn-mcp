import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { greetRequest, mcpRequest, readReply } from "./mcp";

// These requests go through the Workers runtime to the Worker's default export,
// the same path a real client's request takes.
describe("stateless MCP server", () => {
  it("lists exactly the greet and get_time tools", async () => {
    const reply = await readReply(await exports.default.fetch(mcpRequest(1, "tools/list")));
    const tools = reply.result?.tools as { name: string }[];
    expect(tools.map((tool) => tool.name).sort()).toEqual(["get_time", "greet"]);
  });

  it("keeps 20 concurrent greet calls apart", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `Learner${String(i).padStart(2, "0")}`);

    // Fire every request at once, so they overlap inside the same Worker isolate.
    const replies = await Promise.all(
      names.map(async (name, i) => readReply(await exports.default.fetch(greetRequest(100 + i, name)))),
    );

    replies.forEach((reply, i) => {
      const name = names[i]!;
      expect(reply.id).toBe(100 + i);
      expect(reply.error).toBeUndefined();

      const greeting = (reply.result?.structuredContent as { greeting: string }).greeting;
      expect(greeting).toContain(name);
      // No other caller's name may leak into this response.
      for (const other of names) {
        if (other !== name) expect(greeting).not.toContain(other);
      }
    });
  });
});
