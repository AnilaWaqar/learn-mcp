// Creates the Stripe TEST-mode webhook endpoint for the deployed server
// (step 20, BILLING.md) and saves its signing secret, without printing it.
//
//   node --env-file=.dev.vars scripts/stripe-webhook.ts https://learn-mcp-step-20.<you>.workers.dev .dev.vars.step-20
//
// Stripe shows an endpoint's secret only once, when it's created, so this
// writes it straight into the git-ignored file named last
// (STRIPE_WEBHOOK_SECRET=...). If an endpoint for that URL already exists, it
// stops: roll the secret in Stripe's dashboard instead.
import { readFile, writeFile } from "node:fs/promises";

const [server, file] = process.argv.slice(2);
const key = process.env.STRIPE_SECRET_KEY ?? "";
if (!/^(sk|rk)_test_[A-Za-z0-9]{10,}$/.test(key)) {
  console.error("STRIPE_SECRET_KEY in .dev.vars must be a Stripe TEST-mode key (sk_test_...).");
  process.exit(1);
}
if (!server?.startsWith("https://") || !file?.startsWith(".dev.vars")) {
  console.error("Usage: node --env-file=.dev.vars scripts/stripe-webhook.ts https://<server> .dev.vars.step-20");
  process.exit(1);
}
const url = `${server.replace(/\/+$/, "")}/billing/webhook`;
const EVENTS = ["checkout.session.completed", "checkout.session.async_payment_succeeded", "customer.subscription.updated", "customer.subscription.deleted"];

async function stripe(method: "GET" | "POST", path: string, form?: URLSearchParams) {
  const response = await fetch(`https://api.stripe.com/v1/${path}`, {
    method,
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/x-www-form-urlencoded" },
    body: form,
  });
  const body = (await response.json()) as Record<string, unknown>;
  if (!response.ok) throw new Error(`Stripe ${method} ${path} answered ${response.status}`);
  return body;
}

const existing = ((await stripe("GET", "webhook_endpoints?limit=100")).data as { url: string; id: string }[]).find((e) => e.url === url);
if (existing) {
  console.error(`A webhook endpoint for ${url} already exists (${existing.id}). Its secret can't be read again: roll it in Stripe's dashboard, or delete the endpoint and run this again.`);
  process.exit(1);
}
const form = new URLSearchParams({ url, description: "Stockroom step 20 (test mode)" });
for (const event of EVENTS) form.append("enabled_events[]", event);
const created = await stripe("POST", "webhook_endpoints", form);
const secret = String(created.secret ?? "");
if (!secret.startsWith("whsec_")) throw new Error("Stripe didn't return a signing secret.");

let text = "";
try {
  text = await readFile(file, "utf8");
} catch {
  // A new file.
}
const lines = text.split(/\r?\n/).filter((line) => line && !line.startsWith("STRIPE_WEBHOOK_SECRET="));
lines.push(`STRIPE_WEBHOOK_SECRET=${secret}`);
await writeFile(file, `${lines.join("\n")}\n`);
console.log(`Created webhook endpoint ${String(created.id)} for ${url} (events: ${EVENTS.join(", ")}). Its secret is saved in ${file}.`);
