// Stripe, test mode only (step 20, BILLING.md). The only file that reads the
// two Stripe secrets (ARCHITECTURE.md, rule A3): STRIPE_SECRET_KEY to create
// Checkout sessions, STRIPE_WEBHOOK_SECRET to verify webhooks.
//
// No Stripe library: two small calls over fetch keep the Worker small and
// every step readable. Stripe's API takes form-encoded bodies.
import { z } from "zod";
import type { PaidPlanId } from "./plans";

const STRIPE_API = "https://api.stripe.com/v1";
// Stripe's own default tolerance for a webhook's timestamp.
export const SIGNATURE_TOLERANCE_SECONDS = 300;

// Test mode only: a live key is refused before anything is sent.
export function testModeKey(key: string | undefined): string {
  if (!key || !/^(sk|rk)_test_[A-Za-z0-9]{10,}$/.test(key)) {
    throw new Error("STRIPE_SECRET_KEY must be a Stripe TEST-mode key (sk_test_... or rk_test_...). This server never uses live keys.");
  }
  return key;
}

export interface StripeEnv {
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_PRICE_PRO: string;
  STRIPE_PRICE_TEAM: string;
}

export function pricesFrom(env: StripeEnv): { pro: string; team: string } {
  return { pro: env.STRIPE_PRICE_PRO, team: env.STRIPE_PRICE_TEAM };
}

const CheckoutSession = z.object({ id: z.string().regex(/^cs_test_[A-Za-z0-9]+$/), url: z.string().url() });

// Creates a subscription Checkout session for one paid plan. The caller
// (src/billing-checkout.ts) has already checked the person is an owner or
// admin, and records the returned session ID against the company.
// client_reference_id and the subscription's metadata name the company for
// people reading Stripe's dashboard only: the webhook never uses them to find
// the company (it uses our own record of the session, src/membership.ts).
export async function createCheckoutSession(
  env: StripeEnv,
  args: { plan: PaidPlanId; orgId: string; successUrl: string; cancelUrl: string },
): Promise<{ id: string; url: string }> {
  const key = testModeKey(env.STRIPE_SECRET_KEY);
  const price = args.plan === "pro" ? env.STRIPE_PRICE_PRO : env.STRIPE_PRICE_TEAM;
  if (!/^price_[A-Za-z0-9]+$/.test(price ?? "")) throw new Error(`No Stripe price is set for the ${args.plan} plan (STRIPE_PRICE_${args.plan.toUpperCase()}).`);
  const body = new URLSearchParams({
    mode: "subscription",
    "line_items[0][price]": price,
    "line_items[0][quantity]": "1",
    success_url: args.successUrl,
    cancel_url: args.cancelUrl,
    client_reference_id: args.orgId,
    "subscription_data[metadata][org_id]": args.orgId,
  });
  const response = await fetch(`${STRIPE_API}/checkout/sessions`, {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!response.ok) throw new Error(`Stripe answered ${response.status} when creating a Checkout session`);
  return CheckoutSession.parse(await response.json());
}

// ---------------------------------------------------------------------------
// Webhook signatures (https://docs.stripe.com/webhooks#verify-manually)
//
// Stripe-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">
// The HMAC covers the EXACT bytes Stripe sent, so it's checked on the raw body
// before anything parses it.

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
}

// Compares in constant time, so the time taken leaks nothing about the secret.
function sameHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export type SignatureCheck = { ok: true } | { ok: false; reason: "no_secret" | "malformed" | "too_old" | "mismatch" };

export async function verifyStripeSignature(
  env: StripeEnv,
  rawBody: string,
  header: string | null,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<SignatureCheck> {
  const secret = env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !secret.startsWith("whsec_")) return { ok: false, reason: "no_secret" };
  if (!header) return { ok: false, reason: "malformed" };
  const parts = header.split(",").map((part) => part.trim().split("=") as [string, string | undefined]);
  const t = parts.find(([k]) => k === "t")?.[1];
  const signatures = parts.filter(([k, v]) => k === "v1" && v).map(([, v]) => v as string);
  if (!t || !/^\d{1,12}$/.test(t) || signatures.length === 0) return { ok: false, reason: "malformed" };
  if (Math.abs(nowSeconds - Number(t)) > SIGNATURE_TOLERANCE_SECONDS) return { ok: false, reason: "too_old" };
  const expected = await hmacHex(secret, `${t}.${rawBody}`);
  return signatures.some((sig) => sameHex(sig, expected)) ? { ok: true } : { ok: false, reason: "mismatch" };
}

// For tests and the setup script: the header Stripe would send.
export async function signStripePayload(secret: string, rawBody: string, t = Math.floor(Date.now() / 1000)): Promise<string> {
  return `t=${t},v1=${await hmacHex(secret, `${t}.${rawBody}`)}`;
}
