import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DEMO_ORG, SEED_STEPS } from "../../src/seed-sql";
import { WRITE_LIMIT, userStateFor } from "../../src/user-state";
import { connectUser, reconnectUser, type ConnectedUser } from "../../test/auth";
import { addToCompany, invite } from "../../test/invite";
import { bearer, mcpRequest, readReply, sendConfirmed, toolCall, type JsonRpcResponse } from "../../test/mcp";
import { hasDatabase, owner } from "../../test/owner";

// Two people in the SAME company (step 17, prompt 3). The other tenancy
// tests prove one company never sees another's data. Inside one company the
// business data is shared on purpose (both see the same orders), but some
// things belong to one person: their draft order, their webhook
// subscriptions, the invitations addressed to them and their rate limit.
// Asma is the admin; Bilal joins her company as a member. Each is called
// through /mcp with their own token, the way Claude and ChatGPT call.

let asma: ConnectedUser;
let bilal: ConnectedUser;

beforeAll(async () => {
  if (!hasDatabase) return;
  asma = await connectUser("Same Asma");
  const bilalEmail = `${crypto.randomUUID()}@example.com`;
  const bilalHome = await connectUser("Same Bilal", { email: bilalEmail });
  await addToCompany(asma, bilalHome, bilalEmail, "member");
  // Bilal connects again and picks Asma's company: this token speaks for it.
  bilal = await reconnectUser(bilalEmail, asma.orgId);
  await owner().begin(async (tx) => {
    for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [asma.orgId, DEMO_ORG]);
  });
}, 120_000);

afterAll(async () => {
  if (!hasDatabase) return;
  await owner().begin(async (tx) => {
    for (const table of ["order_items", "orders", "customers", "products", "categories", "company_settings"]) {
      await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [asma.orgId]);
    }
  });
});

let nextId = 17_300_000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
async function rpc(user: ConnectedUser, method: string, params: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(mcpRequest(nextId++, method, params, bearer(user.token))));
}
function structured<T>(reply: JsonRpcResponse): T {
  expect(reply.result?.isError, JSON.stringify(reply.result?.content)).toBeUndefined();
  return reply.result?.structuredContent as T;
}
function text(reply: JsonRpcResponse): string {
  return JSON.stringify(reply.result?.content ?? reply.error);
}

type DraftView = { customer_email: string | null; lines: { product: string; quantity: number }[]; line_count: number };

describe.skipIf(!hasDatabase)("two people in one company", { timeout: 120_000 }, () => {
  it("both really are in the same company, with their own roles", async () => {
    const mine = structured<{ companies: { name: string; role: string; current: boolean }[] }>(await call(bilal, "list_my_companies"));
    expect(mine.companies).toContainEqual({ name: "Same Asma's company", role: "member", current: true });
    // And they share the company's business data: the same orders.
    const asmaOrders = structured<{ orders: { order_id: string }[] }>(await call(asma, "list_orders", { limit: 5 }));
    const bilalOrders = structured<{ orders: { order_id: string }[] }>(await call(bilal, "list_orders", { limit: 5 }));
    expect(bilalOrders.orders.map((o) => o.order_id)).toEqual(asmaOrders.orders.map((o) => o.order_id));
    expect(asmaOrders.orders.length).toBeGreaterThan(0);
  });

  it("gives each person their own draft order: neither sees, clears or submits the other's", async () => {
    for (const who of [asma, bilal]) await sendConfirmed((args) => call(who, "clear_draft", args));

    structured(await call(asma, "add_to_draft", { customer_email: "sara.malik@example.com", product: "Desk lamp", quantity: 2 }));
    // Bilal's draft is still empty after Asma added to hers.
    expect(structured<DraftView>(await call(bilal, "view_draft")).line_count).toBe(0);

    structured(await call(bilal, "add_to_draft", { customer_email: "chen.wei@example.com", product: "Stapler", quantity: 1 }));
    const asmaDraft = structured<DraftView>(await call(asma, "view_draft"));
    expect(asmaDraft).toMatchObject({ customer_email: "sara.malik@example.com", line_count: 1 });
    expect(asmaDraft.lines).toEqual([expect.objectContaining({ product: "Desk lamp", quantity: 2 })]);

    // Bilal clears HIS draft; Asma's is untouched.
    const cleared = await sendConfirmed((args) => call(bilal, "clear_draft", args));
    expect(cleared.result?.isError, text(cleared)).toBeUndefined();
    expect(structured<DraftView>(await call(asma, "view_draft")).line_count).toBe(1);

    // Bilal has nothing to submit: Asma's draft never becomes his order.
    const empty = await sendConfirmed((args) => call(bilal, "submit_draft", args));
    expect(text(empty)).toContain("nothing to submit");
    expect(structured<DraftView>(await call(asma, "view_draft")).line_count).toBe(1);

    // Asma submits her own; it becomes an order the whole company sees.
    const submitted = await sendConfirmed((args) => call(asma, "submit_draft", args));
    const orderId = structured<{ order_id: string }>(submitted).order_id;
    const seenByBilal = structured<{ orders: { order_id: string }[] }>(
      await call(bilal, "list_orders", { customer_email: "sara.malik@example.com", limit: 50 }),
    );
    expect(seenByBilal.orders.map((o) => o.order_id)).toContain(orderId);
  });

  it("keeps webhook subscriptions per person: a colleague can't remove yours by naming the same URL", async () => {
    const url = "https://hooks.example.com/same-company";
    const name = "order.created";
    // Asma's subscription, saved in her own UserState the way events/subscribe
    // saves it (subscribing over MCP would verify the URL over the internet).
    // Its id is the same hash src/event-methods.ts makes: who, where, what.
    const key = JSON.stringify([asma.orgId, asma.userId, url, name, "{}"]);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key)));
    const id = `sub_${[...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
    const saved = await userStateFor(env.USER_STATE, asma).upsertWebhook({
      id,
      name,
      arguments: "{}",
      url,
      secret: `whsec_${btoa("0123456789abcdef0123456789abcdef")}`,
      refreshBefore: Date.now() + 60 * 60 * 1000,
    });
    expect(saved.ok).toBe(true);
    const subscriptionsOf = async (who: ConnectedUser) => {
      const listed = await userStateFor(env.USER_STATE, who).webhooksFor(name, 0);
      return listed.ok ? listed.subscriptions.map((s) => s.id) : [];
    };

    // Bilal names the same event and URL: there's no such subscription of HIS.
    const refused = await rpc(bilal, "events/unsubscribe", { name, delivery: { url } });
    expect(refused.error?.code).toBe(-32023);
    expect(await subscriptionsOf(asma)).toEqual([id]);
    expect(await subscriptionsOf(bilal)).toEqual([]);

    // Asma removes her own.
    const removed = await rpc(asma, "events/unsubscribe", { name, delivery: { url } });
    expect(removed.error, text(removed)).toBeUndefined();
    expect(await subscriptionsOf(asma)).toEqual([]);
  });

  it("shows an invitation only to the person it's addressed to, not to a colleague in the inviting company", async () => {
    const invitationId = await invite(asma, `${crypto.randomUUID()}@example.com`);
    const bilalSees = structured<{ invitations: { invitation_id: string }[] }>(await call(bilal, "list_my_invitations"));
    expect(bilalSees.invitations.map((i) => i.invitation_id)).not.toContain(invitationId);
    const taken = await sendConfirmed((args) => call(bilal, "accept_invitation", args), { invitation_id: invitationId });
    expect(text(taken)).toContain("No such invitation is waiting for you");
  });

  it("lets only the admin do admin work: the member is refused, and nothing changes", async () => {
    const before = structured<Record<string, unknown>>(await call(asma, "get_company_settings"));
    const refused = await sendConfirmed((args) => call(bilal, "invite_member", args), {
      email: `${crypto.randomUUID()}@example.com`,
      role: "member",
    });
    expect(refused.result?.isError).toBe(true);
    expect(text(refused)).toMatch(/admin/i);
    expect(structured<Record<string, unknown>>(await call(asma, "get_company_settings"))).toEqual(before);
  });
});

// The per-user rate limit, for two people in one company. Offline: it lives in
// each person's UserState, named from the company AND the user.
describe("the rate limit inside one company", () => {
  it("counts each person separately, even in the same company", async () => {
    const orgId = `org_${crypto.randomUUID()}`;
    const busy = userStateFor(env.USER_STATE, { orgId, userId: `user_${crypto.randomUUID()}` });
    const colleague = userStateFor(env.USER_STATE, { orgId, userId: `user_${crypto.randomUUID()}` });
    for (let i = 0; i < WRITE_LIMIT; i++) await busy.takeWriteSlot();
    expect(await busy.takeWriteSlot()).toMatchObject({ ok: false });
    expect(await colleague.takeWriteSlot()).toEqual({ ok: true, remaining: WRITE_LIMIT - 1 });
  });
});
