// The billing records in Neon (step 20, db/migrations/0018_billing.sql). Every
// function takes a Tx from forTenant, so each runs inside one company's
// transaction under row-level security.
import type { Tx } from "./db";
import { PlanIdSchema, type PaidPlanId, type PlanId } from "./plans";

export interface CompanyPlan {
  plan: PlanId;
  status: string;
  currentPeriodEnd: string | null;
  planEventCreated: number;
  stripeSubscriptionId: string | null;
}

const FREE: CompanyPlan = { plan: "free", status: "none", currentPeriodEnd: null, planEventCreated: 0, stripeSubscriptionId: null };

// The source of truth. No row means Free.
export async function getCompanyPlan(tx: Tx, orgId: string): Promise<CompanyPlan> {
  const [row] = await tx<{ plan: string; status: string; current_period_end: Date | null; plan_event_created: string; stripe_subscription_id: string | null }[]>`
    SELECT plan, status, current_period_end, plan_event_created, stripe_subscription_id
      FROM company_plans WHERE org_id = ${orgId}`;
  if (!row) return { ...FREE };
  return {
    plan: PlanIdSchema.parse(row.plan),
    status: row.status,
    currentPeriodEnd: row.current_period_end ? new Date(row.current_period_end).toISOString() : null,
    planEventCreated: Number(row.plan_event_created),
    stripeSubscriptionId: row.stripe_subscription_id,
  };
}

// Records a Checkout session the server created, for this company and plan.
export async function recordCheckout(tx: Tx, orgId: string, checkout: { sessionId: string; plan: PaidPlanId; createdBy: string }): Promise<void> {
  await tx`
    INSERT INTO billing_checkouts (session_id, org_id, plan, created_by)
    VALUES (${checkout.sessionId}, ${orgId}, ${checkout.plan}, ${checkout.createdBy})`;
}

export async function findCheckout(tx: Tx, orgId: string, sessionId: string): Promise<{ plan: PaidPlanId } | null> {
  const [row] = await tx<{ plan: PaidPlanId }[]>`
    SELECT plan FROM billing_checkouts WHERE org_id = ${orgId} AND session_id = ${sessionId}`;
  return row ?? null;
}

// Is this subscription the one this company's plan row holds? Read under the
// company's row-level security, so another company's row is never seen.
export async function ownsSubscription(tx: Tx, orgId: string, subscriptionId: string): Promise<boolean> {
  const [row] = await tx`
    SELECT 1 AS one FROM company_plans WHERE org_id = ${orgId} AND stripe_subscription_id = ${subscriptionId}`;
  return row !== undefined;
}

// What a Stripe event asks for, once we know which company it is.
export interface PlanChange {
  eventId: string;
  type: string;
  created: number; // the event's `created`, seconds
  // null: nothing to change (an unpaid checkout, a price we don't sell).
  next: { plan: PlanId; status: string; customerId: string | null; subscriptionId: string | null; currentPeriodEnd: string | null } | null;
  checkoutSessionId?: string; // mark this checkout completed
}

export type ChangeOutcome = "applied" | "ignored_older" | "ignored" | "duplicate";

// Applies one Stripe event to one company, exactly once and never backwards:
//  1. The event ID goes into billing_events first. If it's already there,
//     this is a repeat: nothing changes.
//  2. An event older than the change in force is recorded and ignored.
//  3. Otherwise the plan row is written.
// All in the caller's one transaction, so the record and the change commit
// together or not at all. Returns what happened and the plan now in force.
export async function applyPlanChange(tx: Tx, orgId: string, change: PlanChange): Promise<{ outcome: ChangeOutcome; plan: CompanyPlan }> {
  // Serialise changes to one company's plan: a second webhook for the same
  // company waits here until this transaction ends.
  await tx`SELECT pg_advisory_xact_lock(hashtext(${`billing:${orgId}`}))`;
  const current = await getCompanyPlan(tx, orgId);
  const outcome: Exclude<ChangeOutcome, "duplicate"> =
    change.next === null ? "ignored" : change.created < current.planEventCreated ? "ignored_older" : "applied";
  const inserted = await tx`
    INSERT INTO billing_events (event_id, org_id, type, created, outcome)
    VALUES (${change.eventId}, ${orgId}, ${change.type}, ${change.created}, ${outcome})
    ON CONFLICT (event_id) DO NOTHING
    RETURNING event_id`;
  if (inserted.length === 0) return { outcome: "duplicate", plan: current };
  if (outcome !== "applied" || change.next === null) return { outcome, plan: current };

  const next = change.next;
  await tx`
    INSERT INTO company_plans (org_id, plan, status, stripe_customer_id, stripe_subscription_id, current_period_end, plan_event_created, updated_at)
    VALUES (${orgId}, ${next.plan}, ${next.status}, ${next.customerId}, ${next.subscriptionId}, ${next.currentPeriodEnd}, ${change.created}, now())
    ON CONFLICT (org_id) DO UPDATE SET
      plan = excluded.plan,
      status = excluded.status,
      stripe_customer_id = COALESCE(excluded.stripe_customer_id, company_plans.stripe_customer_id),
      stripe_subscription_id = COALESCE(excluded.stripe_subscription_id, company_plans.stripe_subscription_id),
      current_period_end = COALESCE(excluded.current_period_end, company_plans.current_period_end),
      plan_event_created = excluded.plan_event_created,
      updated_at = now()`;
  if (change.checkoutSessionId) {
    await tx`UPDATE billing_checkouts SET completed_at = now() WHERE org_id = ${orgId} AND session_id = ${change.checkoutSessionId}`;
  }
  return { outcome, plan: await getCompanyPlan(tx, orgId) };
}
