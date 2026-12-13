import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { connectUser, type ConnectedUser } from "./auth";
import { readReply, toolCall, type JsonRpcResponse } from "./mcp";

// Companies and roles from step 04, still checked on every request. These
// tests use only D1 (sign-in data), so they run offline.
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

describe("companies", () => {
  it("gives Alice and Bob different companies", () => {
    expect(alice.orgId).not.toBe(bob.orgId);
    expect(alice.userId).not.toBe(bob.userId);
  });
});

describe("the admin-only tool", () => {
  it("lists the company's members for an admin, and only that company's", async () => {
    const reply = await call(alice, "list_company_members", {});
    expect(reply.result?.isError).toBeUndefined();
    const { members } = reply.result?.structuredContent as { members: { name: string; role: string }[] };
    expect(members).toEqual([expect.objectContaining({ name: "Alice", role: "admin" })]);
    // The join date is in the text too, which may be all the model sees.
    expect((reply.result?.content as { text: string }[])[0]!.text).toMatch(/Alice <.+> \(admin\), joined \d{4}-\d{2}-\d{2}/);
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

    const response = await exports.default.fetch(toolCall(nextId++, "describe_schema", {}, carol.token));
    expect(response.status).toBe(403);
    expect(await response.text()).toContain("no longer a member");
  });
});
