// How the Worker talks to Neon, the business database. (Sign-in data stays in
// D1; see auth.ts.)
//
// We use Neon's serverless driver in HTTP mode: each query is one HTTPS
// request, so there's no connection to open, keep or close, which suits a
// Worker that may run each request on a different machine. Ordinary Postgres
// drivers need a long-lived TCP connection instead; step 6 adds Hyperdrive,
// Cloudflare's connection pool, for that.
import { neon, type NeonQueryFunction } from "@neondatabase/serverless";

export type Sql = NeonQueryFunction<false, false>;

// Called per request: env is per request, and neon() only stores the
// connection string, so this is cheap.
export function database(env: Env): Sql {
  const url = env.DATABASE_URL;
  if (!url) {
    throw new Error(
      "DATABASE_URL is not set. Run `npx wrangler secret put DATABASE_URL` " +
        "(or add it to .dev.vars for wrangler dev).",
    );
  }
  return neon(url);
}
