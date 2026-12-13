import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { WRITE_LIMIT, WRITE_WINDOW_MS, userStateFor, type UserState } from "../src/user-state";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, toolCall, type JsonRpcResponse } from "./mcp";

// The per-user rate limit (step 11, prompt 5): at most 20 write-tool calls
// per person per company per minute, counted in their UserState Durable
// Object. These run offline: the limit is checked before any tool reaches the
// database, and the Durable Object is local.

function freshTenant() {
  return { orgId: `org_${crypto.randomUUID()}`, userId: `user_${crypto.randomUUID()}` };
}

describe("the counter in UserState", () => {
  it("allows exactly 20 of 25 truly simultaneous calls", async () => {
    const me = userStateFor(env.USER_STATE, freshTenant());
    // 25 calls sent at once. The object takes them one at a time, and each
    // check-and-count is one synchronous step, so none can slip in between.
    const slots = await Promise.all(Array.from({ length: 25 }, () => me.takeWriteSlot()));
    const allowed = slots.filter((slot) => slot.ok);
    const refused = slots.filter((slot) => !slot.ok);
    expect(allowed).toHaveLength(WRITE_LIMIT);
    expect(refused).toHaveLength(5);
    // Each allowed call was counted once: remaining runs 19, 18, ... 0.
    expect(allowed.map((slot) => slot.ok && slot.remaining).sort((a, b) => Number(b) - Number(a))).toEqual(
      Array.from({ length: WRITE_LIMIT }, (_, i) => WRITE_LIMIT - 1 - i),
    );
    for (const slot of refused) {
      expect(slot).toMatchObject({ ok: false, error: "rate_limited" });
      // Says when to try again: within the minute, never zero.
      const seconds = !slot.ok && slot.error === "rate_limited" ? slot.retryAfterSeconds : -1;
      expect(seconds).toBeGreaterThanOrEqual(1);
      expect(seconds).toBeLessThanOrEqual(WRITE_WINDOW_MS / 1000);
    }
  });

  it("makes room again as calls leave the one-minute window", async () => {
    const tenant = freshTenant();
    const me = userStateFor(env.USER_STATE, tenant);
    for (let i = 0; i < WRITE_LIMIT; i++) expect(await me.takeWriteSlot()).toMatchObject({ ok: true });
    expect(await me.takeWriteSlot()).toMatchObject({ ok: false, error: "rate_limited" });
    // Move five of the calls to just over a minute ago, as if time had passed.
    const stub = env.USER_STATE.getByName(tenantObjectName(tenant));
    await runInDurableObject(stub, (_instance: UserState, state) => {
      state.storage.sql.exec(
        "UPDATE write_calls SET at = at - ? WHERE rowid IN (SELECT rowid FROM write_calls ORDER BY at LIMIT 5)",
        WRITE_WINDOW_MS + 1000,
      );
    });
    // Exactly those five slots are free again, and the old rows are gone.
    for (let i = 0; i < 5; i++) expect(await me.takeWriteSlot()).toMatchObject({ ok: true });
    expect(await me.takeWriteSlot()).toMatchObject({ ok: false, error: "rate_limited" });
    await runInDurableObject(stub, (_instance: UserState, state) => {
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM write_calls").one().n).toBe(WRITE_LIMIT);
    });
  });

  it("is per person: one user's limit never blocks another's", async () => {
    const busy = userStateFor(env.USER_STATE, freshTenant());
    const other = userStateFor(env.USER_STATE, freshTenant());
    for (let i = 0; i < WRITE_LIMIT; i++) await busy.takeWriteSlot();
    expect(await busy.takeWriteSlot()).toMatchObject({ ok: false });
    expect(await other.takeWriteSlot()).toEqual({ ok: true, remaining: WRITE_LIMIT - 1 });
  });
});

// ---------------------------------------------------------------------------
// Through /mcp, signed in, the way Claude and ChatGPT call the tools.

let nextId = 15000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown> = {}): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
function text(reply: JsonRpcResponse): string {
  return (reply.result?.content as { text: string }[])[0]!.text;
}

// One valid call for every tool that writes. Valid, because a call with bad
// input is refused by its schema before the limit is checked. None of them
// gets as far as the database here: the limit is reached first.
const WRITE_CALLS: Record<string, Record<string, unknown>> = {
  create_order: { customer_email: "sara.malik@example.com", lines: [{ product: "Stapler", quantity: 1 }] },
  update_company_settings: { sales_threshold: 777 },
  update_company_playbook: { product_terms: ["Rate limit test"] },
  invite_member: { email: "nobody@nowhere.example" },
  remove_member: { email: "nobody@nowhere.example" },
  accept_invitation: { invitation_id: "00000000-0000-4000-8000-000000000000" },
  decline_invitation: { invitation_id: "00000000-0000-4000-8000-000000000000" },
  add_policy_document: { document_id: "rate-limit-test", text: "# Rate limit test\n\n1. A rule." },
  add_to_draft: { customer_email: "sara.malik@example.com", product: "Stapler", quantity: 1 },
  clear_draft: {},
  submit_draft: {},
  bulk_import_orders: { csv: "customer_email,product,quantity,order_date\nsara.malik@example.com,Stapler,1,2025-01-15" },
  start_sales_report: { year: 2025 },
  generate_sales_report: { year: 2025 },
  approve_report: { report_id: "00000000-0000-4000-8000-000000000000" },
  cancel_sales_report: { report_id: "00000000-0000-4000-8000-000000000000" },
  upgrade_plan: { plan: "pro" },
};

describe("every write tool, through /mcp", () => {
  let busy: ConnectedUser;
  beforeAll(async () => {
    busy = await connectUser("Rate limit Rita");
  });

  it("limits exactly the tools that aren't read-only, all fifteen of them", async () => {
    const reply = await readReply(await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(busy.token))));
    const tools = reply.result?.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[];
    const writes = tools.filter((tool) => tool.annotations?.readOnlyHint !== true).map((tool) => tool.name).sort();
    // A new write tool must be added to WRITE_CALLS, so the test below checks it too.
    expect(writes).toEqual(Object.keys(WRITE_CALLS).sort());
  });

  it("lets 20 of 25 simultaneous write calls through, then refuses every write tool with when to retry", async () => {
    // clear_draft: a write that needs no database, so all 25 really are
    // handled at the same moment.
    const replies = await Promise.all(Array.from({ length: 25 }, () => call(busy, "clear_draft")));
    expect(replies.filter((reply) => !reply.result?.isError)).toHaveLength(WRITE_LIMIT);
    const refused = replies.filter((reply) => reply.result?.isError);
    expect(refused).toHaveLength(5);
    for (const reply of refused) expect(text(reply)).toMatch(/Rate limit reached: at most 20 changes per minute .* Try again in \d+ seconds?\./);

    // Now every write tool is refused before it does anything...
    for (const [tool, args] of Object.entries(WRITE_CALLS)) {
      const reply = await call(busy, tool, args);
      expect(reply.result?.isError, tool).toBe(true);
      expect(text(reply), tool).toContain("Rate limit reached");
      expect(text(reply), tool).toContain("nothing was done");
    }
    // ...while reading still works.
    const view = await call(busy, "view_draft");
    expect(view.result?.isError).toBeUndefined();
    const companies = await call(busy, "list_my_companies");
    expect(companies.result?.isError).toBeUndefined();
  });

  it("doesn't count calls refused for bad input, or read calls", async () => {
    const careful = await connectUser("Rate limit Ravi");
    // 25 calls with bad input: refused by the schema, never reach the limit.
    for (let i = 0; i < 25; i++) {
      const reply = await call(careful, "add_to_draft", { product: "Stapler", quantity: 0 });
      expect(text(reply)).not.toContain("Rate limit");
    }
    // 25 reads.
    await Promise.all(Array.from({ length: 25 }, () => call(careful, "view_draft")));
    // All 20 writes are still there.
    const replies = await Promise.all(Array.from({ length: WRITE_LIMIT }, () => call(careful, "clear_draft")));
    expect(replies.filter((reply) => reply.result?.isError)).toEqual([]);
  });
});
