import { exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, toolCall, type JsonRpcResponse } from "./mcp";

// These requests go through the Workers runtime to the Worker's default export,
// the same path a real client's request takes.
let nextId = 1;
// Every request is sent by one signed-in user, through the real OAuth flow.
let user: ConnectedUser;
beforeAll(async () => {
  user = await connectUser("Stateless tester");
});

async function call(tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}

async function listTools(): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(user.token))));
}

function structured<T>(reply: JsonRpcResponse): T {
  return reply.result?.structuredContent as T;
}

interface NoteResult {
  id: string;
  title: string;
  body: string;
  category: string;
}

describe("notes MCP server", () => {
  it("lists the four notes tools and the admin tool", async () => {
    const reply = await listTools();
    const tools = reply.result?.tools as { name: string }[];
    expect(tools.map((tool) => tool.name).sort()).toEqual([
      "create_note",
      "delete_note",
      "get_note",
      "list_company_members",
      "list_notes",
    ]);
  });

  it("marks reads as read-only and delete_note as destructive", async () => {
    // Hosts use these hints to decide what to auto-approve and what to confirm,
    // so a wrong hint is a safety bug, not a typo.
    const reply = await listTools();
    const tools = reply.result?.tools as {
      name: string;
      outputSchema?: unknown;
      annotations: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean };
    }[];
    const hints = Object.fromEntries(
      tools.map((tool) => [
        tool.name,
        { readOnly: tool.annotations.readOnlyHint, destructive: tool.annotations.destructiveHint },
      ]),
    );
    expect(hints).toEqual({
      list_notes: { readOnly: true, destructive: false },
      get_note: { readOnly: true, destructive: false },
      create_note: { readOnly: false, destructive: false },
      delete_note: { readOnly: false, destructive: true },
      list_company_members: { readOnly: true, destructive: false },
    });
    for (const tool of tools) {
      expect(tool.annotations.title, `${tool.name} needs an annotations.title`).toBeTruthy();
      expect(tool.outputSchema, `${tool.name} needs an outputSchema`).toBeDefined();
    }
  });

  it("returns a text summary alongside structured content", async () => {
    const reply = await call("create_note", { title: "Water the plants", body: "Twice a week." });
    const content = reply.result?.content as { type: string; text: string }[];
    expect(content[0]).toMatchObject({ type: "text" });
    expect(content[0]!.text).toContain("Water the plants");
    expect(structured<NoteResult>(reply).title).toBe("Water the plants");
  });

  it("shows the model an example ID that is actually valid", async () => {
    // Models copy examples from descriptions, so a wrong example causes failed calls.
    const reply = await listTools();
    const tools = reply.result?.tools as {
      name: string;
      inputSchema: { properties: { id?: { description?: string; pattern?: string } } };
    }[];
    const idSchema = tools.find((tool) => tool.name === "get_note")!.inputSchema.properties.id!;
    const example = idSchema.description!.match(/note_[0-9a-z]+/)![0];
    expect(example).toMatch(new RegExp(idSchema.pattern!));
  });

  it("creates, reads, lists and deletes a note", async () => {
    const created = structured<NoteResult>(
      await call("create_note", { title: "Call the dentist", body: "Book a check-up.", category: "todo" }),
    );
    expect(created.id).toMatch(/^note_[0-9a-z]{13}$/);

    const read = structured<NoteResult>(await call("get_note", { id: created.id }));
    expect(read).toMatchObject({ title: "Call the dentist", body: "Book a check-up.", category: "todo" });

    const listed = structured<{ notes: { id: string }[] }>(await call("list_notes", { category: "todo" }));
    expect(listed.notes.map((note) => note.id)).toContain(created.id);

    await call("delete_note", { id: created.id });
    const gone = await call("get_note", { id: created.id });
    expect(gone.result?.isError).toBe(true);
  });

  it("keeps 20 concurrent create_note calls apart", async () => {
    const titles = Array.from({ length: 20 }, (_, i) => `Note ${String(i).padStart(2, "0")}`);

    // Fire every request at once, so they overlap inside the same Worker isolate.
    const created = await Promise.all(
      titles.map(async (title) => structured<NoteResult>(await call("create_note", { title, body: `Body of ${title}` }))),
    );

    // Every call got its own note with its own title, and no IDs collided.
    created.forEach((note, i) => expect(note.title).toBe(titles[i]));
    expect(new Set(created.map((note) => note.id)).size).toBe(titles.length);

    // And each note reads back with its own text, from KV rather than memory.
    for (const note of created) {
      const read = structured<NoteResult>(await call("get_note", { id: note.id }));
      expect(read.body).toBe(`Body of ${note.title}`);
    }
  });

  it("explains a missing note instead of failing", async () => {
    const reply = await call("get_note", { id: "note_0000000000000" });
    expect(reply.result?.isError).toBe(true);
    const text = (reply.result?.content as { text: string }[])[0]!.text;
    expect(text).toContain("list_notes");
  });
});
