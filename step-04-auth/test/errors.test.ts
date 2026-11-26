import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { connectUser, type ConnectedUser } from "./auth";
import { readReply, toolCall } from "./mcp";

// Every error must be a tool result (isError: true) whose text tells the model
// what to do next, never a thrown exception or a raw internal message.
let nextId = 1;
let user: ConnectedUser;
beforeAll(async () => {
  user = await connectUser("Error tester");
});

async function errorText(tool: string, args: Record<string, unknown>): Promise<string> {
  const reply = await readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
  expect(reply.error, "should be a tool error, not a protocol error").toBeUndefined();
  expect(reply.result?.isError).toBe(true);
  return (reply.result?.content as { text: string }[])[0]!.text;
}

describe("recoverable errors", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    ["create_note", { title: "", body: "x" }, "can't be empty"],
    ["create_note", { title: "a".repeat(121), body: "x" }, "Shorten it"],
    ["create_note", { title: "Shopping" }, "Give the note's text in body"],
    ["create_note", { title: "t", body: "b", category: "shopping" }, "work, personal, ideas, todo"],
    ["list_notes", { limit: 500 }, "Use nextCursor"],
    ["get_note", { id: "123" }, "Use list_notes to find it"],
  ])("%s %j says how to fix the input", async (tool, args, hint) => {
    expect(await errorText(tool, args)).toContain(hint);
  });

  it("points to list_notes when a note doesn't exist", async () => {
    expect(await errorText("delete_note", { id: "note_0000000000000" })).toContain("Use list_notes");
  });

  it("hides storage failures behind a safe next step", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(env.NOTES, "put").mockRejectedValue(new Error("KV PUT failed: 429 (internal detail)"));

    const text = await errorText("create_note", { title: "t", body: "b" });
    // The model learns what to do, not how the server works inside.
    expect(text).toContain("use list_notes to check before trying again");
    expect(text).not.toContain("internal detail");
    // The real error still reaches the Worker's logs.
    expect(error).toHaveBeenCalled();
  });

  it("doesn't make a stale cursor look like an empty notebook", async () => {
    const reply = await readReply(
      await exports.default.fetch(toolCall(nextId++, "list_notes", { cursor: "not-a-real-cursor" }, user.token)),
    );
    const text = (reply.result?.content as { text: string }[])[0]!.text;
    expect(text).toContain("without a cursor to start again");
  });
});
