// The Better Auth settings that don't depend on the request or the database.
// They live in their own file, with no Workers-only imports, so the schema
// generator (scripts/auth-schema.ts) can load the same plugins and produce
// the same tables the Worker uses.
import { cimd } from "@better-auth/cimd";
import { sso } from "@better-auth/sso";
import { mcp } from "@better-auth/mcp";
import type { BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch";
import { STOCKROOM_SCOPES } from "./scopes";

// Where Better Auth's endpoints live: /api/auth/sign-in/email, /api/auth/oauth2/token...
export const AUTH_BASE_PATH = "/api/auth";
// The pages the OAuth flow sends the user to (served by pages.ts).
export const SIGN_IN_PAGE = "/sign-in";
export const CONSENT_PAGE = "/consent";
// Shown after sign-in to someone who belongs to more than one company.
export const CHOOSE_COMPANY_PAGE = "/choose-company";
// The access-token claim that carries the company the user connected with.
export const ORG_CLAIM = "org_id";

// The URL of this server's MCP endpoint. Tokens are issued for this exact
// "resource" (their audience), so a token minted for another server is refused.
export function mcpResourceUrl(origin: string): string {
  return `${origin}/mcp`;
}

// Where the protected-resource metadata (RFC 9728) for /mcp is published.
// Every 401 and 403 from /mcp points clients here.
export function resourceMetadataUrl(origin: string): string {
  return `${origin}/.well-known/oauth-protected-resource/mcp`;
}

// The scopes the auth server can grant. The standard ones (sign-in identity
// and refresh tokens) plus this server's own three (src/scopes.ts). The
// protected-resource metadata advertises only this server's three.
export const OAUTH_SCOPES = ["openid", "profile", "email", "offline_access", ...STOCKROOM_SCOPES];

// Access tokens live one hour (Better Auth's default, written down here so a
// reviewer sees it). A stolen token stops working within the hour; clients
// use their refresh token to get a new one.
export const ACCESS_TOKEN_SECONDS = 3600;

// The company lookups sign-in needs (auth.ts passes D1 versions).
export interface CompanyLookup {
  first(userId: string): Promise<string | null>; // the company they joined first
  count(userId: string): Promise<number>; // how many companies they belong to
  isMember(userId: string, orgId: string): Promise<boolean>;
}

const NO_COMPANIES: CompanyLookup = {
  first: async () => null,
  count: async () => 0,
  isMember: async () => false,
};

export function sharedAuthOptions(
  origin: string,
  companies: CompanyLookup = NO_COMPANIES,
  // The origins of companies' identity providers (from SSO_TRUSTED_ORIGINS):
  // the SSO plugin only fetches discovery documents, keys and tokens from
  // origins listed here, so a provider can't point it anywhere else.
  ssoTrustedOrigins: string[] = [],
) {
  return {
    baseURL: origin,
    basePath: AUTH_BASE_PATH,
    trustedOrigins: ssoTrustedOrigins,

    // Users sign in with an email and password. No email provider is set up
    // yet, so addresses aren't verified; a real client project would add
    // emailVerification before going live.
    emailAndPassword: { enabled: true, minPasswordLength: 10 },

    // The OAuth token endpoint is /oauth2/token (from mcp()). Better Auth's
    // own /token endpoint hands out JWTs for the browser session, which an MCP
    // server doesn't need, so it is switched off.
    disabledPaths: ["/token"],

    // Limits how fast one IP address can call the auth endpoints, which stops
    // password guessing and sign-up spam: sign-in and sign-up allow 3 tries
    // per 10 seconds, everything else 100. Better Auth only turns this on when
    // NODE_ENV is "production", which Workers never set, so we turn it on
    // ourselves. The counts live in D1: Better Auth's default, memory, is per
    // Worker copy, so an attacker spread across copies would barely be slowed.
    rateLimit: {
      enabled: true,
      storage: "database",
      customRules: {
        // Dynamic Client Registration (step 16, SECURITY.md R5) needs no
        // sign-in, so it is the cheapest endpoint to flood. Claude and ChatGPT
        // use CIMD instead (NOTES.md, steps 4 to 15), so 5 new apps per
        // minute from one address is plenty for anyone legitimate.
        "/oauth2/register": { window: 60, max: 5 },
        // Step 16 (SECURITY.md R7): the token endpoint (code and refresh
        // exchanges) and the SSO endpoints get their own, tighter limits
        // instead of the default 100 per 10 seconds. A client refreshes a
        // token about once an hour, and a person signs in with SSO a few
        // times a day; a guessing script needs thousands.
        "/oauth2/token": { window: 60, max: 30 },
        "/sso/*": { window: 60, max: 10 },
      },
    },

    advanced: {
      // Cloudflare puts the caller's real IP in this header, and a client
      // can't forge it. The rate limiter counts by this IP.
      ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] },
    },

    plugins: [
      // Signs access tokens as JWTs, so /mcp can check them with the public
      // key alone. The key pair is stored in D1, its private half encrypted
      // with BETTER_AUTH_SECRET.
      jwt({ disableSettingJwtHeader: true }),

      // Companies (tenants), members and roles. Whoever creates a company is
      // its admin, so there are only two roles in this step: admin and member.
      organization({ creatorRole: "admin" }),

      // Makes this Worker the OAuth server for its own MCP endpoint and serves
      // the discovery documents clients read after their first 401.
      mcp({
        resource: mcpResourceUrl(origin),
        loginPage: SIGN_IN_PAGE,
        consentPage: CONSENT_PAGE,

        // What a client may ask for (step 16): the three Stockroom scopes are
        // what /mcp checks per tool (src/scopes.ts). They are also the
        // capability set every registered client gets.
        scopes: OAUTH_SCOPES,
        accessTokenExpiresIn: ACCESS_TOKEN_SECONDS,

        // Dynamic Client Registration (DCR) is deprecated in the 2026-07-28
        // spec but still allowed, and some clients only support it. It stays on
        // as the fallback; clients that support CIMD (below) use that first.
        // Step 16 decision (SECURITY.md R5): keep it, because a client that
        // registers this way still gets nothing without a user who signs in
        // and allows it on the consent page (which shows where the code goes),
        // can't skip consent, and must use PKCE. Registration is rate-limited
        // per address (rateLimit.customRules above).
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        clientRegistrationDefaultApplicationType: "infer",

        // The company goes into the token at sign-in, and stays there for the
        // token's whole life. Someone in one company goes straight on to the
        // consent page. Someone in several is first sent to the company picker
        // (CHOOSE_COMPANY_PAGE), which makes their choice the session's active
        // company and comes back through /oauth2/continue. To work in another
        // company later, they reconnect and choose again: no tool switches it.
        postLogin: {
          page: CHOOSE_COMPANY_PAGE,
          shouldRedirect: async ({ user, isContinuation }) =>
            !isContinuation && (await companies.count(user.id)) > 1,
          consentReferenceId: async ({ session, user }) => {
            // The session's active company, if the user still belongs to it
            // (they may have been removed since they chose it); otherwise the
            // company they joined first. A brand-new account has no active
            // company yet: Better Auth creates its first session before the
            // personal company exists.
            const active = session.activeOrganizationId;
            const orgId =
              typeof active === "string" && active !== "" && (await companies.isMember(user.id, active))
                ? active
                : await companies.first(user.id);
            // Failing here stops the sign-in, so no token is ever issued without a company.
            if (!orgId) throw new Error("The signed-in user has no company");
            return orgId;
          },
        },
        // The consent's reference (the company) becomes the token's org_id.
        customAccessTokenClaims: ({ referenceId }) => ({ [ORG_CLAIM]: referenceId }),
      }),

      // Per-company single sign-on (step 7, prompt 6). An admin links their
      // company's own OIDC identity provider (Okta, Microsoft Entra ID...) to
      // the company; its staff then sign in with their work account and land
      // in that company as members. SSO only proves who they are: their role,
      // and what they may do, still come from our membership table.
      sso({
        organizationProvisioning: { disabled: false, defaultRole: "member" },
      }),

      // Client ID Metadata Documents: the client's ID is a URL to its own
      // description, so no registration step is needed. The spec prefers this.
      cimd({ fetchClientMetadataResource, metadataProfile: "mcp-2026-07-28" }),
    ],
  } satisfies BetterAuthOptions;
}
