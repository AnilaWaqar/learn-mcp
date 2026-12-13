// Secrets aren't listed in wrangler.jsonc, so `wrangler types` can't see them.
// Declaring them here adds them to Env alongside the generated bindings.
// (The Neon connection string isn't a Worker secret any more: Hyperdrive holds
// it, and the Worker reaches Neon through the HYPERDRIVE binding.)
interface __BaseEnv_Env {
  BETTER_AUTH_SECRET: string;
  // Seals confirmations of destructive tools (src/confirm.ts), step 16.
  CONFIRM_STATE_KEY: string;
  // Step 20 (BILLING.md). Stripe in TEST mode only: src/stripe.ts refuses
  // anything but sk_test_/rk_test_. Each is read in one file (rule A3).
  STRIPE_SECRET_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  // Seals the /billing/upgrade link (src/billing-link.ts).
  BILLING_LINK_KEY: string;
}
