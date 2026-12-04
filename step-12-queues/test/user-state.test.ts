import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { MAX_DRAFT_LINES, userStateFor } from "../src/user-state";

// The draft rules inside the UserState Durable Object (step 11, prompt 4),
// called directly, the way the draft tools call it. A local Durable Object:
// no database, no network. The tools' Neon side is in test/draft.test.ts.

// Every test gets its own person, so its own object and an empty draft.
function freshUser() {
  return userStateFor(env.USER_STATE, { orgId: `org_${crypto.randomUUID()}`, userId: `user_${crypto.randomUUID()}` });
}
const SARA = { email: "sara.malik@example.com", name: "Sara Malik" };
const CHEN = { email: "chen.wei@example.com", name: "Chen Wei" };

describe("the draft in UserState", () => {
  it("starts empty", async () => {
    expect(await freshUser().getDraft()).toEqual({
      ok: true,
      draft: { customerEmail: null, customerName: null, lines: [], updatedAt: null, lastOrderId: null },
    });
  });

  it("keeps lines between calls, in the order they were added, and adds up the same product", async () => {
    const me = freshUser();
    await me.addLine({ customer: SARA, product: "Desk lamp", quantity: 2 });
    await me.addLine({ customer: null, product: "Stapler", quantity: 5 });
    const third = await me.addLine({ customer: null, product: "Desk lamp", quantity: 1 });
    expect(third).toMatchObject({
      ok: true,
      draft: {
        customerEmail: SARA.email,
        customerName: SARA.name,
        lines: [
          { product: "Desk lamp", quantity: 3 },
          { product: "Stapler", quantity: 5 },
        ],
      },
    });
    // A later call (a new request, the object maybe woken from sleep) sees the same.
    expect((await me.getDraft()).ok && (await me.getDraft())).toMatchObject({ draft: { lines: [{ quantity: 3 }, { quantity: 5 }] } });
  });

  it("needs a customer for the first line, and keeps one customer per draft", async () => {
    const me = freshUser();
    expect(await me.addLine({ customer: null, product: "Stapler", quantity: 1 })).toEqual({ ok: false, error: "no_customer" });
    await me.addLine({ customer: SARA, product: "Stapler", quantity: 1 });
    // Naming the same customer again (any case) is fine...
    expect(await me.addLine({ customer: { ...SARA, email: "SARA.MALIK@example.com" }, product: "Pen", quantity: 1 })).toMatchObject({ ok: true });
    // ...another customer isn't: nothing in the draft is replaced.
    expect(await me.addLine({ customer: CHEN, product: "Pen", quantity: 1 })).toEqual({
      ok: false,
      error: "different_customer",
      customerEmail: SARA.email,
    });
  });

  it("keeps the create_order limits: 20 products, 1000 of each", async () => {
    const me = freshUser();
    for (let i = 0; i < MAX_DRAFT_LINES; i++) {
      expect(await me.addLine({ customer: SARA, product: `Product ${i}`, quantity: 1 })).toMatchObject({ ok: true });
    }
    expect(await me.addLine({ customer: null, product: "One too many", quantity: 1 })).toEqual({ ok: false, error: "too_many_lines" });
    // Adding to a product already in the draft still works...
    await me.addLine({ customer: null, product: "Product 0", quantity: 999 });
    // ...up to 1000 in all.
    expect(await me.addLine({ customer: null, product: "product 0", quantity: 1 })).toEqual({
      ok: false,
      error: "quantity_too_large",
      quantity: 1001,
    });
  });

  it("clears the draft, and clearing an empty draft is fine", async () => {
    const me = freshUser();
    await me.addLine({ customer: SARA, product: "Stapler", quantity: 1 });
    await me.addLine({ customer: null, product: "Pen", quantity: 1 });
    expect(await me.clearDraft()).toEqual({ ok: true, linesRemoved: 2 });
    expect(await me.clearDraft()).toEqual({ ok: true, linesRemoved: 0 });
    // After clearing, a new customer may start a new draft.
    expect(await me.addLine({ customer: CHEN, product: "Pen", quantity: 1 })).toMatchObject({ ok: true, draft: { customerEmail: CHEN.email } });
  });

  it("lets only one submit run at a time, and locks the draft while it runs", async () => {
    const me = freshUser();
    await me.addLine({ customer: SARA, product: "Stapler", quantity: 1 });
    // Two submits at the same moment: one gets the lease, the other is refused.
    const [first, second] = await Promise.all([me.beginSubmit(), me.beginSubmit()]);
    const results = [first, second];
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, error: "submitting" }]);
    // While it runs, the draft can't change.
    expect(await me.addLine({ customer: null, product: "Pen", quantity: 1 })).toEqual({ ok: false, error: "submitting" });
    expect(await me.clearDraft()).toEqual({ ok: false, error: "submitting" });
  });

  it("empties the draft only when the order is saved, and remembers the order", async () => {
    const me = freshUser();
    await me.addLine({ customer: SARA, product: "Stapler", quantity: 1 });
    const begun = await me.beginSubmit();
    if (!begun.ok) throw new Error("expected the lease");
    expect(begun.draft.lines).toEqual([{ product: "Stapler", quantity: 1 }]);
    // Only the submit holding the lease can finish it.
    expect(await me.finishSubmit("not-the-token", "SO-9999")).toEqual({ ok: false, error: "lease_lost" });
    expect(await me.finishSubmit(begun.token, "SO-1234")).toEqual({ ok: true });
    expect(await me.getDraft()).toMatchObject({ draft: { lines: [], customerEmail: null, lastOrderId: "SO-1234" } });
    // A second submit finds nothing to submit, and says which order it became.
    expect(await me.beginSubmit()).toEqual({ ok: false, error: "empty", lastOrderId: "SO-1234" });
  });

  it("keeps the draft when the order wasn't saved", async () => {
    const me = freshUser();
    await me.addLine({ customer: SARA, product: "Stapler", quantity: 1 });
    const begun = await me.beginSubmit();
    if (!begun.ok) throw new Error("expected the lease");
    expect(await me.abortSubmit(begun.token)).toEqual({ ok: true });
    expect(await me.getDraft()).toMatchObject({ draft: { lines: [{ product: "Stapler", quantity: 1 }], lastOrderId: null } });
    // The lease is gone, so the user can change the draft or try again.
    expect(await me.addLine({ customer: null, product: "Pen", quantity: 1 })).toMatchObject({ ok: true });
    expect(await me.beginSubmit()).toMatchObject({ ok: true });
  });
});
