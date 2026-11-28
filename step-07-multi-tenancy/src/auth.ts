import { betterAuth } from "better-auth";
import { sharedAuthOptions } from "./auth-options";
import { countCompanies, firstCompanyId, isMember } from "./membership";

// Better Auth is created per request, not once at module level. Its database
// is the D1 binding on `env`, and the Workers runtime won't let one request
// use I/O objects created by another. Creating it is cheap: it opens no
// connections until a query runs.
//
// `origin` is the Worker's own origin (https://learn-mcp-step-07.<you>.workers.dev
// in production, http://localhost:8787 under wrangler dev). It becomes the
// OAuth issuer and the token audience, so it must be the URL clients use.
export function createAuth(env: Env, origin: string) {
  // BETTER_AUTH_SECRET signs cookies and the OAuth query, and encrypts the
  // token-signing key. Better Auth only refuses a missing secret when NODE_ENV
  // is "production", which Workers never set; otherwise it falls back to a
  // secret printed in its own source code, and anyone could forge what it
  // signs. So we refuse to run without a real one: an outage is better than
  // a server whose sign-in anyone can forge.
  const secret = env.BETTER_AUTH_SECRET;
  if (typeof secret !== "string" || secret.length < 32) {
    throw new Error(
      "BETTER_AUTH_SECRET is missing or shorter than 32 characters. " +
        "Set it with `npx wrangler secret put BETTER_AUTH_SECRET` (or in .dev.vars for wrangler dev).",
    );
  }

  const auth = betterAuth({
    ...sharedAuthOptions(origin, {
      first: (userId) => firstCompanyId(env.AUTH_DB, userId),
      count: (userId) => countCompanies(env.AUTH_DB, userId),
      isMember: (userId, orgId) => isMember(env.AUTH_DB, userId, orgId),
    }),
    // Better Auth talks to D1 directly when given the binding.
    database: env.AUTH_DB,
    secret,

    databaseHooks: {
      user: {
        create: {
          // Every user belongs to a company. A brand-new user gets a personal
          // one, with themselves as its admin (creatorRole in auth-options.ts).
          after: async (user) => {
            await auth.api.createOrganization({
              body: {
                name: `${user.name}'s company`,
                slug: `personal-${user.id.toLowerCase()}`,
                userId: user.id,
              },
            });
          },
        },
      },
      session: {
        create: {
          // A new session starts in the user's first company. That company is
          // what consentReferenceId (auth-options.ts) puts into the token.
          before: async (session) => ({
            data: { ...session, activeOrganizationId: await firstCompanyId(env.AUTH_DB, session.userId) },
          }),
        },
      },
    },
  });
  return auth;
}

export type Auth = ReturnType<typeof createAuth>;
