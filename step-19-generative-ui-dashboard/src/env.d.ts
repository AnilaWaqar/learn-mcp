// Secrets aren't listed in wrangler.jsonc, so `wrangler types` can't see them.
// Declaring them here adds them to Env alongside the generated bindings.
// (The Neon connection string isn't a Worker secret any more: Hyperdrive holds
// it, and the Worker reaches Neon through the HYPERDRIVE binding.)
interface __BaseEnv_Env {
  BETTER_AUTH_SECRET: string;
  // Seals confirmations of destructive tools (src/confirm.ts), step 16.
  CONFIRM_STATE_KEY: string;
}
