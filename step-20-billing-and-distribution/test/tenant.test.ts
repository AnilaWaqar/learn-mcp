import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { resolveTenant, tenantEnvelope, tenantKey, tenantObjectName, type TenantContext } from "../src/tenant";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, toolCall, type JsonRpcResponse } from "./mcp";

// The tenant module (src/tenant.ts): one tenant context per request, and the
// helpers every later step uses to name things after the company. These tests
// use only D1 (sign-in data), so they run offline.

const ACME: TenantContext = {
  orgId: "org_acme",
  userId: "user_ali",
  role: "admin",
  tier: "shared",
  databaseBinding: "HYPERDRIVE",
  requestId: "req_1",
  clientId: "client_1",
};
const BOLT: TenantContext = { ...ACME, orgId: "org_bolt" };

describe("tenantKey", () => {
  it("starts every key with the company", () => {
    expect(tenantKey(ACME, "settings")).toBe("org:org_acme:settings");
    expect(tenantKey(ACME, "cache", "summary")).toBe("org:org_acme:cache:summary");
  });

  it("gives two companies different keys for the same thing", () => {
    expect(tenantKey(ACME, "settings")).not.toBe(tenantKey(BOLT, "settings"));
  });

  it("can't be tricked into another company's key by a part that contains ':'", () => {
    // Without encoding, this would be "org:org_acme:x:org:org_bolt:settings",
    // a key that looks like it belongs to two companies.
    const key = tenantKey(ACME, "x:org:org_bolt:settings");
    expect(key).toBe("org:org_acme:x%3Aorg%3Aorg_bolt%3Asettings");
    expect(key.split(":")).toHaveLength(3);
  });

  it("refuses a missing company or empty parts", () => {
    expect(() => tenantKey({ orgId: "" }, "settings")).toThrow("company");
    expect(() => tenantKey(ACME)).toThrow("non-empty");
    expect(() => tenantKey(ACME, "")).toThrow("non-empty");
  });
});

describe("tenantObjectName", () => {
  it("names per-person objects after the company and the person", () => {
    expect(tenantObjectName(ACME)).toBe("org:org_acme:user:user_ali");
  });

  it("names company-wide objects after the company alone", () => {
    expect(tenantObjectName(ACME, "company")).toBe("org:org_acme");
  });

  it("gives the same person in two companies two different objects", () => {
    expect(tenantObjectName(ACME)).not.toBe(tenantObjectName(BOLT));
  });

  it("refuses a missing company or person", () => {
    expect(() => tenantObjectName({ orgId: "", userId: "u" })).toThrow();
    expect(() => tenantObjectName({ orgId: "o", userId: "" })).toThrow();
  });
});

describe("tenantEnvelope", () => {
  it("carries exactly the company, the person and the request, and nothing else", () => {
    expect(tenantEnvelope(ACME)).toEqual({ orgId: "org_acme", userId: "user_ali", requestId: "req_1" });
  });
});

describe("resolveTenant", () => {
  let alice: ConnectedUser;
  beforeAll(async () => {
    alice = await connectUser("Alice tenant");
  });

  it("builds the context from the token's company and user, and the role from the database", async () => {
    const claims = { sub: alice.userId, org_id: alice.orgId, azp: alice.clientId };
    const result = await resolveTenant(env.AUTH_DB, claims, "req_test");
    expect(result).toEqual({
      ok: true,
      tenant: { orgId: alice.orgId, userId: alice.userId, role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE", requestId: "req_test", clientId: alice.clientId },
    });
  });

  it("refuses a token without a company (401: sign in again)", async () => {
    const result = await resolveTenant(env.AUTH_DB, { sub: alice.userId, azp: alice.clientId }, "req_test");
    expect(result).toMatchObject({ ok: false, status: 401 });
  });

  it("refuses a company the user doesn't belong to (403)", async () => {
    const claims = { sub: alice.userId, org_id: "org_someone_else", azp: alice.clientId };
    expect(await resolveTenant(env.AUTH_DB, claims, "req_test")).toMatchObject({ ok: false, status: 403 });
  });
});

// Negative tests through the real Worker, as a client would call it.
let nextId = 9000;
async function send(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<Response> {
  return exports.default.fetch(toolCall(nextId++, tool, args, user.token));
}
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await send(user, tool, args));
}
async function listTools(user: ConnectedUser): Promise<Response> {
  return exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(user.token)));
}
function text(reply: JsonRpcResponse): string {
  return (reply.result?.content as { text: string }[])[0]!.text;
}

describe("a removed member", () => {
  it("is refused on the next request with the same, still-valid token", async () => {
    const dana = await connectUser("Dana");
    expect((await listTools(dana)).status).toBe(200);

    await env.AUTH_DB.prepare(`DELETE FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`)
      .bind(dana.userId, dana.orgId)
      .run();

    // Membership is checked before any tool runs: nothing at all gets through.
    const listed = await listTools(dana);
    expect(listed.status).toBe(403);
    expect(await listed.text()).toContain("no longer a member");
    expect((await send(dana, "list_orders", {})).status).toBe(403);
  });
});

describe("a demoted admin", () => {
  it("keeps access to the company but loses the admin tool on the next call", async () => {
    const erin = await connectUser("Erin");
    expect((await call(erin, "list_company_members", {})).result?.isError).toBeUndefined();

    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`)
      .bind(erin.userId, erin.orgId)
      .run();

    // Still a member, so the company's tools are still there...
    expect((await listTools(erin)).status).toBe(200);
    // ...but the role now says what she may do there, and admin work isn't it.
    const reply = await call(erin, "list_company_members", {});
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toContain("Forbidden (403)");
  });
});

describe("a tool argument that names another company", () => {
  let frank: ConnectedUser;
  let grace: ConnectedUser;
  beforeAll(async () => {
    frank = await connectUser("Frank");
    grace = await connectUser("Grace");
  });

  it("is refused by every tool, before the tool runs", async () => {
    const reply = await readReply(await listTools(frank));
    const tools = (reply.result?.tools as { name: string }[]).map((tool) => tool.name);
    expect(tools.length).toBeGreaterThan(0);

    for (const tool of tools) {
      for (const key of ["org_id", "orgId", "user_id", "company"]) {
        const answer = await call(frank, tool, { [key]: grace.orgId });
        expect(answer.result?.isError, `${tool} must refuse ${key}`).toBe(true);
        expect(text(answer), `${tool} must name the key it refused`).toContain(key);
        expect(answer.result, `${tool} must return no data`).not.toHaveProperty("structuredContent");
      }
    }
  });

  it("can't exist: no tool's input schema has a company or user field, and none accepts extra fields", async () => {
    const reply = await readReply(await listTools(frank));
    const tools = reply.result?.tools as {
      name: string;
      inputSchema: { properties?: Record<string, unknown>; additionalProperties?: unknown };
    }[];
    for (const tool of tools) {
      const fields = Object.keys(tool.inputSchema.properties ?? {});
      expect(fields.filter((field) => /org|company|tenant|user/i.test(field)), tool.name).toEqual([]);
      expect(tool.inputSchema.additionalProperties, `${tool.name} must refuse unknown fields`).toBe(false);
    }
  });
});
