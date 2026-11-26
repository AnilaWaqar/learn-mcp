import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { createNote, listNotes } from "../src/notes-store";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, toolCall, type JsonRpcResponse } from "./mcp";

// Each user gets their own personal company, so Alice and Bob differ in both
// company and user. The last test covers two users in the same company.
let alice: ConnectedUser;
let bob: ConnectedUser;
beforeAll(async () => {
  alice = await connectUser("Alice");
  bob = await connectUser("Bob");
});

let nextId = 5000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}

function text(reply: JsonRpcResponse): string {
  return (reply.result?.content as { text: string }[])[0]!.text;
}

// Change a member's role straight in D1, as a company admin would through an app.
async function setRole(user: ConnectedUser, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3`)
    .bind(role, user.userId, user.orgId)
    .run();
}

describe("one user's notes are invisible to another", () => {
  it("gives Alice and Bob different companies", () => {
    expect(alice.orgId).not.toBe(bob.orgId);
    expect(alice.userId).not.toBe(bob.userId);
  });

  it("won't let Bob read, list, attach or delete Alice's note", async () => {
    const created = await call(alice, "create_note", { title: "Alice's secret", body: "Only for Alice." });
    const id = (created.result?.structuredContent as { id: string }).id;

    // get_note: Bob gets "not found", exactly as for a note that doesn't exist,
    // so he can't even learn that the ID is real.
    const read = await call(bob, "get_note", { id });
    expect(read.result?.isError).toBe(true);
    expect(text(read)).toContain(`No note with ID ${id}`);

    // list_notes: none of Alice's notes appear in Bob's list.
    const listed = await call(bob, "list_notes", { limit: 50 });
    const ids = (listed.result?.structuredContent as { notes: { id: string }[] }).notes.map((note) => note.id);
    expect(ids).not.toContain(id);

    // The note:// resource: not found for Bob.
    const uri = `note://${id}`;
    const resource = await readReply(
      await exports.default.fetch(mcpRequest(nextId++, "resources/read", { uri }, { "Mcp-Name": uri, ...bearer(bob.token) })),
    );
    expect(resource.error?.code).toBe(-32602);

    // delete_note: refused, and Alice's note is still there afterwards.
    const deleted = await call(bob, "delete_note", { id });
    expect(deleted.result?.isError).toBe(true);
    const stillThere = await call(alice, "get_note", { id });
    expect(stillThere.result?.structuredContent).toMatchObject({ id, body: "Only for Alice." });
  });

  it("keeps two users in the same company apart too", async () => {
    // The key has the user as well as the company, so sharing a company
    // doesn't mean sharing notes.
    const sameCompany = "org_shared";
    const first = { orgId: sameCompany, userId: "user_one" };
    const second = { orgId: sameCompany, userId: "user_two" };
    await createNote(env.NOTES, first, { title: "Mine", body: "x", category: "work" });
    expect((await listNotes(env.NOTES, second, { limit: 50 })).notes).toEqual([]);
    expect((await listNotes(env.NOTES, first, { limit: 50 })).notes).toHaveLength(1);
  });
});

describe("the admin-only tool", () => {
  it("lists the company's members for an admin", async () => {
    const reply = await call(alice, "list_company_members", {});
    expect(reply.result?.isError).toBeUndefined();
    const { members } = reply.result?.structuredContent as { members: { name: string; role: string }[] };
    expect(members).toEqual([expect.objectContaining({ name: "Alice", role: "admin" })]);
  });

  it("refuses a member with a clear 403, and checks the role on every request", async () => {
    // Bob starts as the admin of his own company...
    expect((await call(bob, "list_company_members", {})).result?.isError).toBeUndefined();

    // ...and is demoted. His token hasn't changed, but the very next call is refused.
    await setRole(bob, "member");
    try {
      const reply = await call(bob, "list_company_members", {});
      expect(reply.error, "a tool error the model can read, not a protocol error").toBeUndefined();
      expect(reply.result?.isError).toBe(true);
      expect(text(reply)).toContain("Forbidden (403)");
      expect(reply.result).not.toHaveProperty("structuredContent");

      // Members can still use their own notes.
      expect((await call(bob, "list_notes", {})).result?.isError).toBeUndefined();
    } finally {
      await setRole(bob, "admin");
    }
  });
});

describe("leaving a company", () => {
  it("locks a removed member out on their next request, even with a valid token", async () => {
    const carol = await connectUser("Carol");
    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`)
      .bind(carol.userId, carol.orgId)
      .run();

    const response = await exports.default.fetch(toolCall(nextId++, "list_notes", {}, carol.token));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
  });
});
