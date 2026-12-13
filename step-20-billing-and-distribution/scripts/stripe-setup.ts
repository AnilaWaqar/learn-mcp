// Creates Stockroom's two paid plans in Stripe TEST mode (step 20,
// BILLING.md), once: a product and a monthly price for Pro and for Team.
//
//   npm run stripe:setup
//
// Reads STRIPE_SECRET_KEY from .dev.vars (you paste it there yourself; it is
// git-ignored) and refuses anything but a test-mode key. Safe to run again:
// each price has a lookup key, and an existing one is reused, not duplicated.
// Prints only the two price IDs, which aren't secret: put them in
// wrangler.jsonc as STRIPE_PRICE_PRO and STRIPE_PRICE_TEAM.
import { PAID_PLANS, PLANS } from "../src/plans.ts";

const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!/^(sk|rk)_test_[A-Za-z0-9]{10,}$/.test(key)) {
  console.error("STRIPE_SECRET_KEY in .dev.vars must be a Stripe TEST-mode key (sk_test_...). Live keys are never used in this bootcamp.");
  process.exit(1);
}

async function stripe(method: "GET" | "POST", path: string, form?: Record<string, string>): Promise<Record<string, unknown>> {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form ? new URLSearchParams(form) : undefined,
  });
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(`Stripe ${method} ${path} answered ${response.status}: ${JSON.stringify((body.error as { message?: string })?.message ?? "")}`);
  return body;
}

for (const id of PAID_PLANS) {
  const plan = PLANS[id];
  const lookupKey = `stockroom_${id}_monthly`;
  const found = (await stripe("GET", `prices?lookup_keys[]=${lookupKey}&active=true`)).data as { id: string }[];
  let priceId = found[0]?.id;
  if (!priceId) {
    const product = await stripe("POST", "products", { name: `Stockroom ${plan.name}`, description: `${plan.limits.calls} tool calls and ${plan.limits.report_months} report-months a month` });
    const price = await stripe("POST", "prices", {
      product: String(product.id),
      currency: "usd",
      unit_amount: String(plan.priceUsdPerMonth * 100),
      "recurring[interval]": "month",
      lookup_key: lookupKey,
    });
    priceId = String(price.id);
    console.log(`Created ${plan.name} ($${plan.priceUsdPerMonth}/month).`);
  } else {
    console.log(`${plan.name} already exists.`);
  }
  console.log(`  STRIPE_PRICE_${id.toUpperCase()}=${priceId}`);
}
