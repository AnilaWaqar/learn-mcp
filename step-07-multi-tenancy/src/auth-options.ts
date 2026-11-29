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
    rateLimit: { enabled: true, storage: "database" },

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

        // Dynamic Client Registration (DCR) is deprecated in the 2026-07-28
        // spec but still allowed, and some clients only support it. It stays on
        // as the fallback; clients that support CIMD (below) use that first.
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
