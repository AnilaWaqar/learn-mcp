// Secrets aren't listed in wrangler.jsonc, so `wrangler types` can't see them.
// Declaring them here adds them to Env alongside the generated bindings.
interface __BaseEnv_Env {
  BETTER_AUTH_SECRET: string;
  // The Neon connection string: the local branch in .dev.vars, the step-06
  // branch when deployed (wrangler secret put DATABASE_URL).
  DATABASE_URL: string;
}
