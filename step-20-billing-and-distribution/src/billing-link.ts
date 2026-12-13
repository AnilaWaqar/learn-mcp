// The upgrade link (step 20, BILLING.md): what a "limit reached" message and
// get_my_plan hand out, so the person can upgrade OUTSIDE the chat.
//
// It's a link to this server, /billing/upgrade?t=<token>, where the token is
// sealed with HMAC-SHA256 under BILLING_LINK_KEY (read only in this file,
// ARCHITECTURE.md rule A3) and says: this company, this person, this plan,
// until this time. Opening it:
//   1. checks the seal and the expiry;
//   2. re-checks in D1 that the person is STILL an owner or admin of that
//      company (they may have been demoted since the link was made);
//   3. creates the Checkout session for that company and records it
//      (src/billing-checkout.ts);
//   4. redirects the browser to Stripe's own Checkout page.
// Opening it charges nothing: payment happens only on Stripe's page.
import { z } from "zod";
import { startCheckout, DONE_PATH } from "./billing-checkout";
import { safeErrorFields } from "./errors";
import { findMembership } from "./membership";
import { PAID_PLANS, PLANS, type PaidPlanId } from "./plans";
import { tenantDatabase } from "./tenant-db";

export const UPGRADE_PATH = "/billing/upgrade";
export const LINK_TTL_SECONDS = 24 * 60 * 60;

const Payload = z.strictObject({
  o: z.string().min(1).max(100), // company
  u: z.string().min(1).max(100), // person
  p: z.enum(PAID_PLANS), // plan
  e: z.number().int(), // expires, seconds since 1970
});

function b64url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}
function fromB64url(text: string): Uint8Array {
  const padded = text.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((text.length + 3) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

function linkKey(env: Env): string {
  const key = env.BILLING_LINK_KEY;
  if (!key || key.length < 32) throw new Error("BILLING_LINK_KEY is missing or shorter than 32 characters.");
  return key;
}

async function mac(key: string, body: string): Promise<string> {
  const k = await crypto.subtle.importKey("raw", new TextEncoder().encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64url(new Uint8Array(await crypto.subtle.sign("HMAC", k, new TextEncoder().encode(`stockroom-upgrade/v1.${body}`))));
}

export async function upgradeLink(env: Env, origin: string, who: { orgId: string; userId: string }, plan: PaidPlanId, now = Date.now()): Promise<string> {
  const body = b64url(new TextEncoder().encode(JSON.stringify({ o: who.orgId, u: who.userId, p: plan, e: Math.floor(now / 1000) + LINK_TTL_SECONDS })));
  return `${origin}${UPGRADE_PATH}?t=${body}.${await mac(linkKey(env), body)}`;
}

export async function readUpgradeToken(env: Env, token: string, now = Date.now()): Promise<z.infer<typeof Payload> | null> {
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined || token.length > 1000) return null;
  const expected = await mac(linkKey(env), body);
  // Compare the MACs in constant time.
  if (expected.length !== sig.length) return null;
  let diff = 0;
  for (let i = 0; i < sig.length; i++) diff |= sig.charCodeAt(i) ^ expected.charCodeAt(i);
  if (diff !== 0) return null;
  try {
    const payload = Payload.parse(JSON.parse(new TextDecoder().decode(fromB64url(body))));
    return payload.e * 1000 >= now ? payload : null;
  } catch {
    return null;
  }
}

function page(status: number, title: string, message: string): Response {
  const escape = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem;line-height:1.5;color:#1f2328}h1{font-size:1.4rem}</style></head>
<body><h1>${escape(title)}</h1><p>${escape(message)}</p></body></html>`;
  return new Response(html, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "X-Frame-Options": "DENY" },
  });
}

// GET /billing/upgrade?t=...
export async function handleUpgradeLink(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET") return page(405, "Not allowed", "Open this link in your browser.");
  const url = new URL(request.url);
  const payload = await readUpgradeToken(env, url.searchParams.get("t") ?? "");
  if (!payload) return page(400, "This upgrade link has expired or isn't valid", "Ask Stockroom for your plan again (get_my_plan) to get a fresh link.");
  // The role NOW, from D1, not the one when the link was made.
  const membership = await findMembership(env.AUTH_DB, payload.u, payload.o);
  if (!membership) return page(403, "You're not in this company any more", "Ask the company's admin to add you back.");
  if (membership.role !== "admin") {
    return page(403, "Only an owner or admin can change the plan", "Ask an owner or admin of your company to upgrade.");
  }
  const tenant = { orgId: payload.o, userId: payload.u, role: membership.role, tier: membership.tier, databaseBinding: membership.databaseBinding };
  try {
    const started = await startCheckout(env, tenantDatabase(env, tenant), tenant, payload.p, url.origin);
    if (!started.ok) return page(403, "Only an owner or admin can change the plan", "Ask an owner or admin of your company to upgrade.");
    return Response.redirect(started.url, 303);
  } catch (error) {
    console.error("upgrade link: couldn't start checkout", safeErrorFields(error));
    return page(502, "Checkout couldn't be opened", "Stripe couldn't be reached. Try the link again in a minute.");
  }
}

// GET /billing/done?result=success|cancel: where Stripe sends the browser back.
// It says what happens next; it changes nothing (only the webhook does).
export function handleCheckoutDone(request: Request): Response {
  const result = new URL(request.url).searchParams.get("result");
  if (result === "success") {
    return page(200, "Thank you: payment received by Stripe", "Your plan changes as soon as Stripe confirms the payment to Stockroom, usually within seconds. Go back to the chat and ask for your plan (get_my_plan) to see it.");
  }
  return page(200, "Checkout cancelled", `Nothing was charged and your plan is unchanged. Plans: ${PAID_PLANS.map((p) => `${PLANS[p].name} $${PLANS[p].priceUsdPerMonth}/month`).join(", ")}.`);
}

export { DONE_PATH };
