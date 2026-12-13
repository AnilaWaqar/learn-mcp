import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveTenant, tenantKey } from "../../src/tenant";
import { connectUser, randomIp, reconnectUser, send, sessionCookie, type ConnectedUser } from "../../test/auth";
import { bearer, mcpRequest, readReply, sendConfirmed, toolCall, type JsonRpcResponse } from "../../test/mcp";
import { addToCompany } from "../../test/invite";
import { canRun, createCompanies, removeCompanies, type Companies } from "./fixture";

// Company A tries to reach company B through what isn't a database row: the
// KV cache, switching companies, a forged token, and access after removal.

let companies: Companies;
beforeAll(async () => {
  if (canRun) companies = await createCompanies();
}, 120_000);
afterAll(async () => {
  if (canRun) await removeCompanies(companies);
});

let nextId = 30000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
function text(reply: JsonRpcResponse): string {
  return (reply.result?.content as { text: string }[])[0]!.text;
}

describe.skipIf(!canRun)("KV keys", () => {
  it("are kept per company: each company's settings come from its own key", async () => {
    expect((await call(companies.alice, "get_company_settings")).result?.structuredContent).toMatchObject({ currency: "USD" });
    expect((await call(companies.bob, "get_company_settings")).result?.structuredContent).toMatchObject({ currency: "EUR" });
    expect(await env.CACHE.get(`org:${companies.alice.orgId}:settings`, "json")).toMatchObject({ currency: "USD" });
    expect(await env.CACHE.get(`org:${companies.bob.orgId}:settings`, "json")).toMatchObject({ currency: "EUR" });
  });

  it("all start with a company, so no entry is shared", async () => {
    const { keys } = await env.CACHE.list();
    expect(keys.length).toBeGreaterThan(0);
    for (const { name } of keys) expect(name).toMatch(/^org:[^:]+:/);
  });

  it("can't be named by a tool call: no tool takes a key", async () => {
    const reply = await call(companies.alice, "get_company_settings", { key: `org:${companies.bob.orgId}:settings` });
    expect(reply.result?.isError).toBe(true);
    expect(JSON.stringify(reply.result)).not.toContain("EUR");
  });

  it("can't be built for another company from a part that looks like a key", () => {
    const key = tenantKey({ orgId: companies.alice.orgId }, `x:org:${companies.bob.orgId}:settings`);
    expect(key.startsWith(`org:${companies.alice.orgId}:`)).toBe(true);
    expect(key).not.toBe(`org:${companies.bob.orgId}:settings`);
  });

  it("an admin changing their settings clears only their own cached copy", async () => {
    await call(companies.bob, "get_company_settings"); // cached
    await call(companies.alice, "update_company_settings", { sales_threshold: 999 });
    expect(await env.CACHE.get(`org:${companies.alice.orgId}:settings`)).toBeNull();
    expect(await env.CACHE.get(`org:${companies.bob.orgId}:settings`, "json")).toMatchObject({ currency: "EUR" });
  });
});

describe.skipIf(!canRun)("switching to a company the user doesn't belong to", () => {
  it("is refused when the token names that company", async () => {
    const claims = { sub: companies.alice.userId, org_id: companies.bob.orgId, azp: companies.alice.clientId };
    expect(await resolveTenant(env.AUTH_DB, claims, "r")).toMatchObject({ ok: false, status: 403 });
  });

  it("can't be done by editing the token: a changed company breaks its signature", async () => {
    const [header, payload, signature] = companies.alice.token.split(".");
    const claims = JSON.parse(atob(payload!.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    claims.org_id = companies.bob.orgId;
    const forged = [header, btoa(JSON.stringify(claims)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), signature].join(".");
    const response = await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(forged)));
    expect(response.status).toBe(401);
  });

  it("can't be chosen at sign-in: Better Auth won't make it the active company", async () => {
    const signIn = await send("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: companies.alice.email, password: "correct horse battery" }),
      ip: randomIp(),
    });
    const response = await send("/api/auth/organization/set-active", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: sessionCookie(signIn) },
      body: JSON.stringify({ organizationId: companies.bob.orgId }),
      ip: randomIp(),
    });
    expect(response.ok).toBe(false);
  });

  it("isn't offered: the other company isn't in list_my_companies", async () => {
    const reply = await call(companies.alice, "list_my_companies");
    expect(reply.result?.structuredContent).toEqual({
      companies: [{ name: "Tenancy Alice's company", role: "admin", current: true }],
    });
  });

  it("reconnecting lands the user in their own company, never the other", async () => {
    const again = await reconnectUser(companies.alice.email);
    expect(again.pages).toEqual(["/sign-in", "/consent"]);
    expect(again.orgId).toBe(companies.alice.orgId);
  });
});

describe.skipIf(!canRun)("access after removal", () => {
  // For each tier: someone joins the company, connects into it, uses it, is
  // removed, and is refused on their very next call with the same token.
  it.each(["alice", "bob"] as const)("is refused on the next call, in %s's company", async (which) => {
    const admin = companies[which];
    const email = `staff-${which}-${crypto.randomUUID().slice(0, 8)}@example.com`;
    await addToCompany(admin, await connectUser(`Staff of ${which}`, { email }), email);

    const staff = await reconnectUser(email, admin.orgId);
    expect(staff.orgId).toBe(admin.orgId);
    // While a member, they read the company's orders (from its own database).
    const before = await call(staff, "list_orders", { limit: 5 });
    expect(before.result?.isError, text(before)).toBeUndefined();

    // Confirmed through the two-call fallback (step 16).
    expect((await sendConfirmed((args) => call(admin, "remove_member", args), { email })).result?.isError).toBeUndefined();

    for (const request of [
      toolCall(nextId++, "list_orders", { limit: 5 }, staff.token),
      toolCall(nextId++, "get_company_settings", {}, staff.token),
      mcpRequest(nextId++, "tools/list", {}, bearer(staff.token)),
    ]) {
      const response = await exports.default.fetch(request);
      expect(response.status).toBe(403);
      expect(await response.text()).toContain("no longer a member");
    }
  });
});
