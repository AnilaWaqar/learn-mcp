// POST /billing/webhook: Stripe tells the server a payment succeeded or a
// subscription changed (step 20, BILLING.md).
//
// The order matters:
//  1. Verify Stripe's signature on the RAW body, before parsing anything.
//  2. Find the company from OUR record: the one narrow lookup in the tenant
//     catalog (D1 "stripe_lookup"), written by the server when it created the
//     session. Never from the event's metadata or client_reference_id.
//  3. In that company's transaction (forTenant, row-level security): check
//     its own billing rows hold this session or subscription too, then record
//     the event ID and apply the change, once, and never backwards. No step
//     reads across companies: no SECURITY DEFINER function, no role that
//     skips row-level security.
//  4. Copy the plan now in force to the company's usage counter, which the
//     check on every tool call reads.
// Answers: 400 for a bad signature or body, 200 once handled (or for an event
// we don't use), 500 if the database or the counter failed, so Stripe
// retries; the retry is safe, because step 3 is idempotent and step 4 always
// copies whatever Neon says now.
import { z } from "zod";
import { applyPlanChange, findCheckout, getCompanyPlan, ownsSubscription, type PlanChange } from "./billing";
import { connect } from "./db";
import { safeErrorFields } from "./errors";
import { findCompanyTier, findStripeOwner, recordStripeOwner } from "./membership";
import { planForPrice, type PlanId } from "./plans";
import { pricesFrom, verifyStripeSignature } from "./stripe";
import { forTenant, hyperdriveFor } from "./tenant-db";
import { companyUsageFor } from "./user-state";

export const WEBHOOK_PATH = "/billing/webhook";

// Only the fields we use; everything else in Stripe's objects is ignored.
const Event = z.object({
  id: z.string().regex(/^evt_[A-Za-z0-9]+$/),
  type: z.string().max(100),
  created: z.number().int().nonnegative(),
  data: z.object({ object: z.record(z.string(), z.unknown()) }),
});

const CheckoutObject = z.object({
  id: z.string().regex(/^cs_(test|live)_[A-Za-z0-9]+$/),
  mode: z.string().optional(),
  payment_status: z.string().optional(),
  status: z.string().nullable().optional(),
  customer: z.string().nullable().optional(),
  subscription: z.string().nullable().optional(),
});

const SubscriptionObject = z.object({
  id: z.string().regex(/^sub_[A-Za-z0-9]+$/),
  status: z.string(),
  customer: z.string().nullable().optional(),
  current_period_end: z.number().int().optional(),
  items: z
    .object({
      data: z.array(z.object({ price: z.object({ id: z.string() }), current_period_end: z.number().int().optional() })),
    })
    .optional(),
});

const CHECKOUT_EVENTS = new Set(["checkout.session.completed", "checkout.session.async_payment_succeeded"]);
const SUBSCRIPTION_EVENTS = new Set(["customer.subscription.updated", "customer.subscription.deleted"]);
// A subscription in one of these still gets what it pays for.
const PAYING = new Set(["active", "trialing", "past_due"]);

const text = (status: number, body: string) => new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });
const iso = (seconds: number | undefined) => (seconds ? new Date(seconds * 1000).toISOString() : null);

export async function handleStripeWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== "POST") return text(405, "Use POST.");
  const raw = await request.text();
  if (raw.length > 256 * 1024) return text(413, "Too large.");

  const check = await verifyStripeSignature(env, raw, request.headers.get("Stripe-Signature"));
  if (!check.ok) {
    if (check.reason === "no_secret") console.error("stripe webhook: STRIPE_WEBHOOK_SECRET is not set");
    return text(400, "Signature check failed.");
  }

  let event: z.infer<typeof Event>;
  try {
    event = Event.parse(JSON.parse(raw));
  } catch {
    return text(400, "Not a Stripe event.");
  }
  const isCheckout = CHECKOUT_EVENTS.has(event.type);
  if (!isCheckout && !SUBSCRIPTION_EVENTS.has(event.type)) return text(200, "Ignored: not an event this server uses.");

  try {
    // 2. Which company? From our own record only.
    let checkout: z.infer<typeof CheckoutObject> | null = null;
    let subscription: z.infer<typeof SubscriptionObject> | null = null;
    if (isCheckout) checkout = CheckoutObject.parse(event.data.object);
    else subscription = SubscriptionObject.parse(event.data.object);
    const owner = await findStripeOwner(env.AUTH_DB, checkout ? checkout.id : subscription!.id);
    const ignored = () => {
      // Not a session or subscription this company has: nothing of ours to change.
      console.warn("stripe webhook: no company of ours has this session or subscription", { type: event.type, eventId: event.id });
      return text(200, "Ignored: no company has this session or subscription.");
    };
    if (!owner) return ignored();
    const company = { orgId: owner, ...(await findCompanyTier(env.AUTH_DB, owner)) };

    // 3. In that company's transaction, only if its own rows hold this one.
    const sql = connect(hyperdriveFor(env, company));
    const result = await forTenant(sql, company.orgId, async (tx) => {
      const change: PlanChange = { eventId: event.id, type: event.type, created: event.created, next: null };
      if (checkout) {
        const ours = await findCheckout(tx, company.orgId, checkout.id);
        if (!ours) return null;
        const paid = checkout.payment_status === "paid" || checkout.payment_status === "no_payment_required";
        if (ours && paid) {
          // The plan comes from what WE recorded for this session.
          change.next = {
            plan: ours.plan,
            status: "active",
            customerId: checkout.customer ?? null,
            subscriptionId: checkout.subscription ?? null,
            currentPeriodEnd: null,
          };
          change.checkoutSessionId = checkout.id;
        }
      } else if (subscription) {
        if (!(await ownsSubscription(tx, company.orgId, subscription.id))) return null;
        const item = subscription.items?.data[0];
        const end = iso(subscription.current_period_end ?? item?.current_period_end);
        let plan: PlanId | null;
        if (event.type === "customer.subscription.deleted" || !PAYING.has(subscription.status)) plan = "free";
        else plan = planForPrice(item?.price.id, pricesFrom(env)) ?? (await getCompanyPlan(tx, company.orgId)).plan;
        change.next = { plan, status: subscription.status, customerId: subscription.customer ?? null, subscriptionId: subscription.id, currentPeriodEnd: end };
      }
      return applyPlanChange(tx, company.orgId, change);
    });
    if (!result) return ignored();
    // The subscription this checkout started now belongs to the company too,
    // so its later events (renewal, cancellation) find it the same way.
    if (checkout?.subscription) await recordStripeOwner(env.AUTH_DB, checkout.subscription, company.orgId);

    // 4. The copy the per-call check reads, with the time of the change in force.
    await companyUsageFor(env.COMPANY_USAGE, company).setPlan(result.plan.plan, result.plan.planEventCreated);
    console.log("stripe webhook: done", { type: event.type, eventId: event.id, orgId: company.orgId, outcome: result.outcome, plan: result.plan.plan });
    return text(200, `OK: ${result.outcome}.`);
  } catch (error) {
    console.error("stripe webhook: failed", { type: event.type, eventId: event.id, ...safeErrorFields(error) });
    return text(500, "Couldn't process this event right now; Stripe will retry.");
  }
}
