import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../src/tenant";
import { DRAFT_TTL_MS, WRITE_WINDOW_MS, userStateFor, type UserState } from "../src/user-state";

// The clean-up alarm in UserState (step 11, prompt 6): a draft untouched for
// 24 hours is cleared. Local Durable Objects, offline. Nobody waits a day:
// runInDurableObject moves the draft's "last changed" time back, and
// runDurableObjectAlarm runs the pending alarm now.

const SARA = { email: "sara.malik@example.com", name: "Sara Malik" };
const HOUR = 60 * 60 * 1000;

function freshUser() {
  const tenant = { orgId: `org_${crypto.randomUUID()}`, userId: `user_${crypto.randomUUID()}` };
  return { me: userStateFor(env.USER_STATE, tenant), stub: env.USER_STATE.getByName(tenantObjectName(tenant)) };
}

// When the object's alarm is set for (ms since 1970), or null.
async function alarmOf(stub: DurableObjectStub<UserState>): Promise<number | null> {
  return runInDurableObject(stub, (_instance: UserState, state) => state.storage.getAlarm());
}

// Pretend the draft was last changed `ago` ms ago.
async function ageDraft(stub: DurableObjectStub<UserState>, ago: number): Promise<void> {
  await runInDurableObject(stub, (_instance: UserState, state) => {
    state.storage.sql.exec("UPDATE draft SET updated_at = ? WHERE id = 1", Date.now() - ago);
  });
}

describe("the clean-up alarm", () => {
  it("is set 24 hours after each change to the draft, and moves with every change", async () => {
    const { me, stub } = freshUser();
    expect(await alarmOf(stub)).toBeNull();

    const before = Date.now();
    await me.addLine({ customer: SARA, product: "Stapler", quantity: 1 });
    const first = await alarmOf(stub);
    expect(first).toBeGreaterThanOrEqual(before + DRAFT_TTL_MS);
    expect(first).toBeLessThanOrEqual(Date.now() + DRAFT_TTL_MS);

    // A later change pushes the clean-up back (one alarm per object: the new
    // one replaces the old).
    await new Promise((resolve) => setTimeout(resolve, 5));
    await me.addLine({ customer: null, product: "Pen", quantity: 1 });
    expect(await alarmOf(stub)).toBeGreaterThan(first!);
  });

  it("clears a draft untouched for 24 hours, then sets no new alarm", async () => {
    const { me, stub } = freshUser();
    await me.addLine({ customer: SARA, product: "Stapler", quantity: 2 });
    await ageDraft(stub, DRAFT_TTL_MS + HOUR);

    expect(await runDurableObjectAlarm(stub)).toBe(true); // an alarm was pending, and ran
    expect(await me.getDraft()).toMatchObject({ ok: true, draft: { customerEmail: null, lines: [], updatedAt: null } });
    // Nothing left to clean up: the object can sleep until its owner calls again.
    expect(await alarmOf(stub)).toBeNull();
    // The object still belongs to the same person, and a new draft starts normally.
    expect(await me.addLine({ customer: SARA, product: "Pen", quantity: 1 })).toMatchObject({ ok: true });
  });

  it("keeps a draft changed less than 24 hours ago, and waits until it would be stale", async () => {
    const { me, stub } = freshUser();
    await me.addLine({ customer: SARA, product: "Stapler", quantity: 1 });
    await ageDraft(stub, 23 * HOUR);

    // Run the alarm early (as if it had been set before the last change).
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    expect(await me.getDraft()).toMatchObject({ draft: { lines: [{ product: "Stapler", quantity: 1 }] } });
    // It set itself again for when the draft turns 24 hours old: about an hour from now.
    const next = await alarmOf(stub);
    expect(next).toBeGreaterThan(Date.now() + HOUR - 60_000);
    expect(next).toBeLessThanOrEqual(Date.now() + HOUR + 1000);
  });

  it("never clears a draft while it's being submitted", async () => {
    const { me, stub } = freshUser();
    await me.addLine({ customer: SARA, product: "Stapler", quantity: 1 });
    await ageDraft(stub, DRAFT_TTL_MS + HOUR);
    const begun = await me.beginSubmit();
    expect(begun.ok).toBe(true);

    expect(await runDurableObjectAlarm(stub)).toBe(true);
    // Still there for the submit to finish (or abort)...
    expect(await me.getDraft()).toMatchObject({ draft: { lines: [{ product: "Stapler" }] } });
    // ...and the alarm looks again after the lease.
    expect(await alarmOf(stub)).toBeGreaterThan(Date.now());
  });

  it("is removed when the draft is cleared or submitted, so the object isn't woken for nothing", async () => {
    const cleared = freshUser();
    await cleared.me.addLine({ customer: SARA, product: "Stapler", quantity: 1 });
    await cleared.me.clearDraft();
    expect(await alarmOf(cleared.stub)).toBeNull();

    const submitted = freshUser();
    await submitted.me.addLine({ customer: SARA, product: "Stapler", quantity: 1 });
    const begun = await submitted.me.beginSubmit();
    if (!begun.ok) throw new Error("expected the lease");
    await submitted.me.finishSubmit(begun.token, "SO-4242");
    expect(await alarmOf(submitted.stub)).toBeNull();
  });

  it("also drops rate-limit rows older than the one-minute window", async () => {
    const { me, stub } = freshUser();
    await me.takeWriteSlot();
    await me.takeWriteSlot();
    await me.addLine({ customer: SARA, product: "Stapler", quantity: 1 });
    // Make both calls older than the window, and the draft fresh.
    await runInDurableObject(stub, (_instance: UserState, state) => {
      state.storage.sql.exec("UPDATE write_calls SET at = at - ?", WRITE_WINDOW_MS + 1000);
    });
    await runDurableObjectAlarm(stub);
    await runInDurableObject(stub, (_instance: UserState, state) => {
      expect(state.storage.sql.exec("SELECT count(*) AS n FROM write_calls").one().n).toBe(0);
    });
    // The fresh draft is untouched.
    expect(await me.getDraft()).toMatchObject({ draft: { lines: [{ product: "Stapler" }] } });
  });
});
