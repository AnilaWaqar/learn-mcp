import { betterAuth } from "better-auth";
import { sharedAuthOptions } from "./auth-options";
import { countCompanies, firstCompanyId, isMember } from "./membership";
import { cleanDisplayName } from "./untrusted";

// Better Auth is created per request, not once at module level. Its database
// is the D1 binding on `env`, and the Workers runtime won't let one request
// use I/O objects created by another. Creating it is cheap: it opens no
// connections until a query runs.
//
// `origin` is the Worker's own origin (https://learn-mcp-step-18.<you>.workers.dev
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
    ...sharedAuthOptions(
      origin,
      {
        first: (userId) => firstCompanyId(env.AUTH_DB, userId),
        count: (userId) => countCompanies(env.AUTH_DB, userId),
        isMember: (userId, orgId) => isMember(env.AUTH_DB, userId, orgId),
      },
      ssoTrustedOrigins(env),
    ),
    // Better Auth talks to D1 directly when given the binding.
    database: env.AUTH_DB,
    secret,

    databaseHooks: {
      user: {
        // A display name is text an outsider chooses, shown to other members
        // and built into a company name, so it is cleaned before it's stored:
        // no control or invisible characters, at most 80 characters (step 16).
        update: {
          before: async (user) => (typeof user.name === "string" ? { data: { ...user, name: cleanDisplayName(user.name) } } : { data: user }),
        },
        create: {
          before: async (user) => {
            const name = cleanDisplayName(user.name ?? "");
            return { data: { ...user, name: name || "New user" } };
          },
          // Every user belongs to a company. A brand-new user gets a personal
          // one, with themselves as its admin (creatorRole in auth-options.ts).
          // Except someone whose first sign-in is through their company's SSO:
          // the SSO plugin adds them to that company as a member right after
          // this, and a personal company too would put them in two companies
          // (and in front of the company picker) from day one.
          after: async (user, context) => {
            if (context?.path?.startsWith("/sso/")) return;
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

// SSO_TRUSTED_ORIGINS (a wrangler var): the identity providers' origins,
// separated by commas, e.g. "https://dev-123.okta.com". Only https origins.
function ssoTrustedOrigins(env: Env): string[] {
  const raw = env.SSO_TRUSTED_ORIGINS ?? "";
  return raw
    .split(",")
    .map((origin) => origin.trim())
    .filter((origin) => /^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(origin));
}
