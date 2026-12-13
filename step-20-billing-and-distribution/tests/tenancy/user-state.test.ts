import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { tenantObjectName } from "../../src/tenant";
import { NOT_YOUR_STATE, userStateFor, type UserState } from "../../src/user-state";

// Durable Objects across companies (step 11). Each person in each company gets
// their own UserState, named org:<orgId>:user:<userId> from the verified
// token. These run in the Workers runtime with a local Durable Object, so they
// need no database and no network.

// Fresh IDs per run, so no test sees an object another test made.
const SAME_USER = `user_${crypto.randomUUID()}`;
const ACME = { orgId: `org_acme_${crypto.randomUUID()}`, userId: SAME_USER };
const BOLT = { orgId: `org_bolt_${crypto.randomUUID()}`, userId: SAME_USER };

describe("UserState across companies", () => {
  it("gives the same user ID in two companies two different objects", async () => {
    const acmeName = tenantObjectName(ACME);
    const boltName = tenantObjectName(BOLT);
    expect(acmeName).toBe(`org:${ACME.orgId}:user:${SAME_USER}`);
    expect(acmeName).not.toBe(boltName);
    // Different names give different objects: different IDs, so different
    // storage, in different places.
    expect(env.USER_STATE.idFromName(acmeName).equals(env.USER_STATE.idFromName(boltName))).toBe(false);

    // Each object belongs to its own company.
    expect(await userStateFor(env.USER_STATE, ACME).whoseState()).toMatchObject({ ok: true, owner: ACME });
    expect(await userStateFor(env.USER_STATE, BOLT).whoseState()).toMatchObject({ ok: true, owner: BOLT });
  });

  it("names the object only from the verified company and user", async () => {
    // userStateFor builds the name with tenantObjectName and nothing else, so
    // the object it reaches is exactly the one that name gives.
    const tenant = { orgId: `org_${crypto.randomUUID()}`, userId: `user_${crypto.randomUUID()}` };
    await userStateFor(env.USER_STATE, tenant).whoseState();
    const stub = env.USER_STATE.getByName(tenantObjectName(tenant));
    await runInDurableObject(stub, (_instance: UserState, state) => {
      const rows = state.storage.sql.exec("SELECT org_id, user_id FROM owner").toArray();
      expect(rows).toEqual([{ org_id: tenant.orgId, user_id: tenant.userId }]);
    });
  });

  it("refuses a caller from another company even with the right object", async () => {
    // Make ACME's object, then reach it by its name but say we're BOLT. With
    // userStateFor this can't happen; the object checks anyway.
    await userStateFor(env.USER_STATE, ACME).whoseState();
    const acmeStub = env.USER_STATE.getByName(tenantObjectName(ACME));
    expect(await acmeStub.whoseState(BOLT)).toEqual(NOT_YOUR_STATE);
    // And another person in the same company.
    expect(await acmeStub.whoseState({ orgId: ACME.orgId, userId: "user_someone_else" })).toEqual(NOT_YOUR_STATE);
    // ACME's object still belongs to ACME.
    expect(await acmeStub.whoseState(ACME)).toMatchObject({ ok: true, owner: ACME });
  });

  it("keeps one company's draft out of the other's, for the same user ID", async () => {
    const tag = crypto.randomUUID();
    const acme = userStateFor(env.USER_STATE, { orgId: `org_acme_${tag}`, userId: SAME_USER });
    const bolt = userStateFor(env.USER_STATE, { orgId: `org_bolt_${tag}`, userId: SAME_USER });
    await acme.addLine({ customer: { email: "sara.malik@example.com", name: "Sara Malik" }, product: "Ergonomic chair", quantity: 2 });
    // Bolt's draft is empty: nothing of Acme's customer or product.
    const boltDraft = await bolt.getDraft();
    expect(boltDraft).toMatchObject({ ok: true, draft: { customerEmail: null, lines: [] } });
    expect(JSON.stringify(boltDraft)).not.toContain("Sara");
    expect(JSON.stringify(boltDraft)).not.toContain("Ergonomic chair");
    // Clearing or submitting in Bolt touches only Bolt's draft.
    expect(await bolt.clearDraft()).toEqual({ ok: true, linesRemoved: 0 });
    expect(await bolt.beginSubmit()).toEqual({ ok: false, error: "empty", lastOrderId: null });
    expect(await acme.getDraft()).toMatchObject({ draft: { lines: [{ product: "Ergonomic chair", quantity: 2 }] } });
    // And Bolt can't reach Acme's draft through Acme's object.
    const acmeStub = env.USER_STATE.getByName(tenantObjectName({ orgId: `org_acme_${tag}`, userId: SAME_USER }));
    expect(await acmeStub.getDraft({ orgId: `org_bolt_${tag}`, userId: SAME_USER })).toEqual(NOT_YOUR_STATE);
  });

  it("counts the rate limit per company: the same user ID elsewhere has their own", async () => {
    const tag = crypto.randomUUID();
    const acme = userStateFor(env.USER_STATE, { orgId: `org_acme_${tag}`, userId: SAME_USER });
    const bolt = userStateFor(env.USER_STATE, { orgId: `org_bolt_${tag}`, userId: SAME_USER });
    for (let i = 0; i < 20; i++) await acme.takeWriteSlot();
    expect(await acme.takeWriteSlot()).toMatchObject({ ok: false, error: "rate_limited" });
    // Acme's busy minute doesn't use up Bolt's.
    expect(await bolt.takeWriteSlot()).toEqual({ ok: true, remaining: 19 });
    // And nobody can spend Acme's slots from Bolt by reaching Acme's object.
    const acmeStub = env.USER_STATE.getByName(tenantObjectName({ orgId: `org_acme_${tag}`, userId: SAME_USER }));
    expect(await acmeStub.takeWriteSlot({ orgId: `org_bolt_${tag}`, userId: SAME_USER })).toEqual(NOT_YOUR_STATE);
  });

  it("refuses to be claimed with a missing company or user", async () => {
    const stub = env.USER_STATE.getByName(`unclaimed_${crypto.randomUUID()}`);
    expect(await stub.whoseState({ orgId: "", userId: "user_x" })).toEqual(NOT_YOUR_STATE);
    expect(await stub.whoseState({ orgId: "org_x", userId: "" })).toEqual(NOT_YOUR_STATE);
    // Nothing was claimed: the next proper caller becomes the owner.
    expect(await stub.whoseState({ orgId: "org_x", userId: "user_x" })).toMatchObject({ ok: true });
    expect(() => tenantObjectName({ orgId: "", userId: "user_x" })).toThrow();
  });
});
