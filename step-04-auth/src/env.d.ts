// Secrets aren't listed in wrangler.jsonc, so `wrangler types` can't see them.
// Declaring them here adds them to Env alongside the generated bindings.
interface __BaseEnv_Env {
  BETTER_AUTH_SECRET: string;
}
