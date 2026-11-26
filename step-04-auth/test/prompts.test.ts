import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, type JsonRpcResponse } from "./mcp";

let nextId = 2000;
let user: ConnectedUser;
beforeAll(async () => {
  user = await connectUser("Prompt tester");
});

// prompts/get repeats the prompt's name in the Mcp-Name header, like tools/call.
async function getPrompt(args?: Record<string, string>): Promise<JsonRpcResponse> {
  const params = { name: "summarize_notes", ...(args && { arguments: args }) };
  return readReply(
    await exports.default.fetch(mcpRequest(nextId++, "prompts/get", params, { "Mcp-Name": "summarize_notes", ...bearer(user.token) })),
  );
}

function promptText(reply: JsonRpcResponse): string {
  const messages = reply.result?.messages as { role: string; content: { type: string; text: string } }[];
  expect(messages).toHaveLength(1);
  expect(messages[0]!.role).toBe("user");
  return messages[0]!.content.text;
}

describe("the summarize_notes prompt", () => {
  it("is listed with one optional category argument", async () => {
    const reply = await readReply(await exports.default.fetch(mcpRequest(nextId++, "prompts/list", {}, bearer(user.token))));
    const prompts = reply.result?.prompts as {
      name: string;
      title?: string;
      arguments?: { name: string; required?: boolean }[];
    }[];
    expect(prompts.map((prompt) => prompt.name)).toEqual(["summarize_notes"]);
    expect(prompts[0]!.title).toBe("Summarize my notes");
    // The description is all the user sees in the app's prompt form, so it must arrive.
    expect(prompts[0]!.arguments).toEqual([
      expect.objectContaining({
        name: "category",
        required: false,
        description: expect.stringContaining("work, personal, ideas, todo"),
      }),
    ]);
  });

  it("without a category, asks for a summary of all notes using the tools", async () => {
    const text = promptText(await getPrompt());
    expect(text).toContain("summarize all my notes");
    expect(text).toContain("Call list_notes");
    expect(text).toContain("get_note");
    expect(text).toContain("note://");
    expect(text).not.toContain("category \"");
  });

  it("with a category, filters list_notes by it", async () => {
    const text = promptText(await getPrompt({ category: "ideas" }));
    expect(text).toContain("my notes in the ideas category");
    expect(text).toContain('list_notes with category "ideas"');
  });

  it("refuses a category that doesn't exist, saying which ones do", async () => {
    const reply = await getPrompt({ category: "shopping" });
    expect(reply.error?.code).toBe(-32602);
    expect(reply.error?.message).toContain("work, personal, ideas, todo");
  });

  it("suggests categories as the user types", async () => {
    const reply = await readReply(
      await exports.default.fetch(
        mcpRequest(
          nextId++,
          "completion/complete",
          { ref: { type: "ref/prompt", name: "summarize_notes" }, argument: { name: "category", value: "p" } },
          { "Mcp-Name": "summarize_notes", ...bearer(user.token) },
        ),
      ),
    );
    expect((reply.result?.completion as { values: string[] }).values).toEqual(["personal"]);
  });
});
