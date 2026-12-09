import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { resolveTenant } from "../src/tenant";
import { connectUser, reconnectUser, type ConnectedUser } from "./auth";
import { acceptInvitation } from "./invite";
import { readReply, sendConfirmed, toolCall, type JsonRpcResponse } from "./mcp";
import { dedicatedOwner, hasDatabase, hasDedicatedDatabase, owner } from "./owner";

// The company tools from prompt 5: settings (Neon + a KV cache), the
// companies you belong to, adding and removing members, and choosing a
// company when you connect.

let nextId = 11000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
function text(reply: JsonRpcResponse): string {
  return (reply.result?.content as { text: string }[])[0]!.text;
}
function structured<T>(reply: JsonRpcResponse): T {
  return reply.result?.structuredContent as T;
}
const emailFor = (name: string) => `${name.toLowerCase()}-${crypto.randomUUID().slice(0, 8)}@example.com`;

async function setRole(user: ConnectedUser, orgId: string, role: "admin" | "member"): Promise<void> {
  await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = ?1 WHERE "userId" = ?2 AND "organizationId" = ?3`)
    .bind(role, user.userId, orgId)
    .run();
}

async function removeSettings(orgId: string): Promise<void> {
  for (const sql of [owner(), ...(hasDedicatedDatabase ? [dedicatedOwner()] : [])]) {
    await sql`DELETE FROM public.company_settings WHERE org_id = ${orgId}`;
    await sql.end();
  }
}

describe.skipIf(!hasDatabase)("company settings", () => {
  let ayesha: ConnectedUser; // admin of her company
  let bilal: ConnectedUser; // admin of another company
  beforeAll(async () => {
    ayesha = await connectUser("Ayesha");
    bilal = await connectUser("Bilal");
  });
  afterAll(async () => {
    await removeSettings(ayesha.orgId);
    await removeSettings(bilal.orgId);
  });

  it("are missing for a new company, with a clear next step and no shared default", async () => {
    const reply = await call(ayesha, "get_company_settings");
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toContain("haven't been set yet");
  });

  it("need all three values the first time", async () => {
    const reply = await call(ayesha, "update_company_settings", { currency: "PKR" });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toContain("must set all three");
  });

  it("are saved by an admin, then read from Neon and cached in KV under the company's key", async () => {
    const saved = await call(ayesha, "update_company_settings", {
      currency: "PKR",
      fiscal_year_start_month: 7,
      sales_threshold: 250000,
    });
    expect(saved.result?.isError, text(saved)).toBeUndefined();
    expect(text(saved)).toContain("July");

    // Nothing cached until someone reads them.
    const key = `org:${ayesha.orgId}:settings`;
    expect(await env.CACHE.get(key)).toBeNull();
    const read = await call(ayesha, "get_company_settings");
    expect(structured(read)).toMatchObject({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 250000 });
    expect(await env.CACHE.get(key, "json")).toMatchObject({ currency: "PKR" });
  });

  it("change only what is sent, and clear the cache so the next read sees the change", async () => {
    await call(ayesha, "get_company_settings"); // make sure it's cached
    const updated = await call(ayesha, "update_company_settings", { sales_threshold: 500000 });
    expect(updated.result?.isError, text(updated)).toBeUndefined();
    expect(structured(updated)).toMatchObject({ currency: "PKR", fiscalYearStartMonth: 7, salesThreshold: 500000 });
    expect(await env.CACHE.get(`org:${ayesha.orgId}:settings`)).toBeNull();
    expect(structured(await call(ayesha, "get_company_settings"))).toMatchObject({ salesThreshold: 500000 });
  });

  it("belong to one company: another company never sees them, from Neon or the cache", async () => {
    await call(bilal, "update_company_settings", { currency: "EUR", fiscal_year_start_month: 1, sales_threshold: 1000 });
    expect(structured(await call(bilal, "get_company_settings"))).toMatchObject({ currency: "EUR" });
    expect(structured(await call(ayesha, "get_company_settings"))).toMatchObject({ currency: "PKR" });
    expect(await env.CACHE.get(`org:${bilal.orgId}:settings`, "json")).toMatchObject({ currency: "EUR" });
  });

  it("can't be changed by a member (403), and stay as they were", async () => {
    await setRole(bilal, bilal.orgId, "member");
    try {
      const reply = await call(bilal, "update_company_settings", { currency: "USD" });
      expect(reply.result?.isError).toBe(true);
      expect(text(reply)).toContain("Forbidden (403)");
      // A member can still read them.
      expect(structured(await call(bilal, "get_company_settings"))).toMatchObject({ currency: "EUR" });
    } finally {
      await setRole(bilal, bilal.orgId, "admin");
    }
  });

  it.each([
    [{ currency: "usd" }, "three-letter ISO 4217 code"],
    [{ fiscal_year_start_month: 13 }, "1 (January) to 12 (December)"],
    [{ sales_threshold: -5 }, "can't be negative"],
    [{}, "at least one of"],
  ])("refuse %j with a hint", async (args, hint) => {
    const reply = await call(ayesha, "update_company_settings", args);
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toContain(hint);
  });
});

describe.skipIf(!hasDatabase || !hasDedicatedDatabase)("settings of a dedicated-tier company", () => {
  let dania: ConnectedUser;
  beforeAll(async () => {
    dania = await connectUser("Dania Dedicated");
    await env.AUTH_DB.prepare(
      `INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')`,
    )
      .bind(dania.orgId)
      .run();
  });
  afterAll(() => removeSettings(dania.orgId));

  it("are stored in the company's own database only", async () => {
    await call(dania, "update_company_settings", { currency: "GBP", fiscal_year_start_month: 4, sales_threshold: 5000 });
    const dedicated = dedicatedOwner();
    const shared = owner();
    try {
      expect(await dedicated`SELECT currency FROM public.company_settings WHERE org_id = ${dania.orgId}`).toHaveLength(1);
      expect(await shared`SELECT currency FROM public.company_settings WHERE org_id = ${dania.orgId}`).toHaveLength(0);
    } finally {
      await dedicated.end();
      await shared.end();
    }
  });
});

// Members and companies use only D1, so these run offline.
describe("members and companies", () => {
  const ownerEmail = emailFor("Owais");
  const staffEmail = emailFor("Sadia");
  let owais: ConnectedUser; // admin of "Owais's company"
  let sadia: ConnectedUser; // admin of her own company, about to join Owais's

  beforeAll(async () => {
    owais = await connectUser("Owais", { email: ownerEmail });
    sadia = await connectUser("Sadia", { email: staffEmail });
  });

  it("list_my_companies shows the one company of a new user, marked as this connection", async () => {
    const reply = await call(sadia, "list_my_companies");
    expect(structured(reply)).toEqual({ companies: [{ name: "Sadia's company", role: "admin", current: true }] });
    // Company IDs stay on the server.
    expect(JSON.stringify(reply.result)).not.toContain(sadia.orgId);
  });

  it("invite_member refuses a member (403) and someone already in the company", async () => {
    await setRole(owais, owais.orgId, "member");
    try {
      const reply = await call(owais, "invite_member", { email: staffEmail });
      expect(text(reply)).toContain("Forbidden (403)");
    } finally {
      await setRole(owais, owais.orgId, "admin");
    }
    expect(text(await call(owais, "invite_member", { email: ownerEmail }))).toContain("already in your company");
  });

  it("invite_member only invites: the person joins when THEY accept, and sees both companies", async () => {
    const reply = await call(owais, "invite_member", { email: staffEmail });
    expect(reply.result?.isError, text(reply)).toBeUndefined();
    const { invitation_id, ...rest } = structured<{ invitation_id: string; email: string; role: string; expires_in_days: number }>(reply);
    expect(rest).toEqual({ email: staffEmail, role: "member", expires_in_days: 7 });
    // Not a member yet: nothing changed in her company list.
    expect(structured<{ companies: unknown[] }>(await call(sadia, "list_my_companies")).companies).toHaveLength(1);

    // She sees the invitation, and accepts it herself.
    const waiting = structured<{ invitations: { invitation_id: string; company: string; role: string; invited_by: string }[] }>(
      await call(sadia, "list_my_invitations"),
    ).invitations;
    expect(waiting).toEqual([expect.objectContaining({ invitation_id, company: "Owais's company", role: "member", invited_by: "Owais" })]);
    const accepted = await acceptInvitation(sadia, invitation_id);
    expect(accepted.result?.isError, text(accepted)).toBeUndefined();
    expect(structured<{ invitations: unknown[] }>(await call(sadia, "list_my_invitations")).invitations).toEqual([]);

    const companies = structured<{ companies: { name: string; role: string; current: boolean }[] }>(
      await call(sadia, "list_my_companies"),
    ).companies;
    expect(companies).toEqual([
      { name: "Sadia's company", role: "admin", current: true },
      { name: "Owais's company", role: "member", current: false },
    ]);
  });

  it("someone in two companies picks one when they connect, and the token speaks for that one only", async () => {
    const intoOwais = await reconnectUser(staffEmail, owais.orgId);
    expect(intoOwais.pages).toEqual(["/sign-in", "/choose-company", "/consent"]);
    expect(intoOwais.orgId).toBe(owais.orgId);
    // In Owais's company she's a member, so the admin tools refuse her...
    expect(text(await call(intoOwais, "list_company_members"))).toContain("Forbidden (403)");
    // ...while her first connection still works in her own company, as its admin.
    expect((await call(sadia, "list_company_members")).result?.isError).toBeUndefined();

    const intoOwn = await reconnectUser(staffEmail, sadia.orgId);
    expect(intoOwn.orgId).toBe(sadia.orgId);
  });

  it("someone in one company goes straight to consent, with no picker", async () => {
    const again = await reconnectUser(ownerEmail);
    expect(again.pages).toEqual(["/sign-in", "/consent"]);
    expect(again.orgId).toBe(owais.orgId);
  });

  it("remove_member refuses removing yourself, someone not in the company, and any member's attempt", async () => {
    expect(text(await call(owais, "remove_member", { email: ownerEmail }))).toContain("can't remove yourself");
    expect(text(await call(owais, "remove_member", { email: "nobody-here@example.com" }))).toContain("isn't in your company");
    const sadiaInOwais = await reconnectUser(staffEmail, owais.orgId);
    expect(text(await call(sadiaInOwais, "remove_member", { email: ownerEmail }))).toContain("Forbidden (403)");
  });

  it("remove_member locks the person out of that company on their next call, and only that company", async () => {
    const sadiaInOwais = await reconnectUser(staffEmail, owais.orgId);
    expect((await call(sadiaInOwais, "list_my_companies")).result?.isError).toBeUndefined();

    // Confirmed through the two-call fallback (src/confirm.ts, step 16).
    const reply = await sendConfirmed((args) => call(owais, "remove_member", args), { email: staffEmail });
    expect(reply.result?.isError, text(reply)).toBeUndefined();

    // Same token, next request: refused before any tool runs.
    const refused = await exports.default.fetch(toolCall(nextId++, "list_my_companies", {}, sadiaInOwais.token));
    expect(refused.status).toBe(403);
    const claims = { sub: sadia.userId, org_id: owais.orgId, azp: sadia.clientId };
    expect(await resolveTenant(env.AUTH_DB, claims, "r")).toMatchObject({ ok: false, status: 403 });

    // Her own company is untouched.
    expect(structured(await call(sadia, "list_my_companies"))).toEqual({
      companies: [{ name: "Sadia's company", role: "admin", current: true }],
    });
  });

  it("a removed member who reconnects gets their remaining company, with no picker", async () => {
    const back = await reconnectUser(staffEmail);
    expect(back.pages).toEqual(["/sign-in", "/consent"]);
    expect(back.orgId).toBe(sadia.orgId);
  });
});
