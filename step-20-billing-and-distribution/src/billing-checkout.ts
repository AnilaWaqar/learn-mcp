// Starting a Stripe Checkout for a company (step 20, BILLING.md). What the
// upgrade_plan tool and the /billing/upgrade link share, so both follow one
// rule:
//  - only an owner or admin of the company may start one (the role is the one
//    read from D1 on THIS request, never one carried in a token or a link);
//  - the session is created on the server, for the signed-in company;
//  - its ID is recorded against that company, in Neon and in the tenant
//    catalog's Stripe lookup (D1), BEFORE the URL is handed out, so the
//    webhook finds the company from our own record.
import { recordCheckout } from "./billing";
import { recordStripeOwner } from "./membership";
import type { PaidPlanId } from "./plans";
import { createCheckoutSession, type StripeEnv } from "./stripe";
import type { TenantContext } from "./tenant";
import type { TenantRunner } from "./tenant-db";

export const DONE_PATH = "/billing/done";

export type CheckoutStart = { ok: true; url: string; sessionId: string } | { ok: false; reason: "not_admin" };

export async function startCheckout(
  env: StripeEnv & { AUTH_DB: D1Database },
  inTenant: TenantRunner,
  tenant: Pick<TenantContext, "orgId" | "userId" | "role">,
  plan: PaidPlanId,
  origin: string,
): Promise<CheckoutStart> {
  if (tenant.role !== "admin") return { ok: false, reason: "not_admin" };
  const session = await createCheckoutSession(env, {
    plan,
    orgId: tenant.orgId,
    successUrl: `${origin}${DONE_PATH}?result=success`,
    cancelUrl: `${origin}${DONE_PATH}?result=cancel`,
  });
  await inTenant((tx) => recordCheckout(tx, tenant.orgId, { sessionId: session.id, plan, createdBy: tenant.userId }));
  await recordStripeOwner(env.AUTH_DB, session.id, tenant.orgId);
  return { ok: true, url: session.url, sessionId: session.id };
}
