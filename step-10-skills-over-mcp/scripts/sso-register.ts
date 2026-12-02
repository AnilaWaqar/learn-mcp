// Links one company's OIDC identity provider (Okta, Microsoft Entra ID,
// Google Workspace...) to that company on a running step 10 server:
//   node --env-file=.dev.vars.sso scripts/sso-register.ts
//
// It does what a company admin would do in an admin screen: signs in to the
// server as that admin, with their password, and calls Better Auth's
// /api/auth/sso/register. Better Auth checks they're an admin of the company.
// The settings come from .dev.vars.sso (never committed; the SSO block at the
// end of .dev.vars.example lists them), because the client secret is a secret.
//
// Before you run it:
//   1. In the identity provider, create an OIDC "web" app and set its sign-in
//      redirect URI to the callback this script prints (run it once to see it).
//   2. Add the provider's origin (e.g. https://dev-12345.okta.com) to
//      SSO_TRUSTED_ORIGINS in wrangler.jsonc and deploy: the server only talks
//      to identity providers listed there.
//
// This file runs in Node (24+ runs TypeScript directly), never in the Worker.

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is not set. Put it in .dev.vars.sso: see the SSO block at the end of .dev.vars.example.`);
  return value;
}

async function main(): Promise<void> {
  const server = new URL(required("SSO_SERVER_URL")).origin;
  const providerId = required("SSO_PROVIDER_ID");
  if (!/^[a-z0-9-]{3,40}$/.test(providerId)) throw new Error("SSO_PROVIDER_ID must be 3-40 lower-case letters, digits or dashes.");
  console.log(`The provider's redirect URI must be: ${server}/api/auth/sso/callback/${providerId}`);

  // Sign in as the company's admin. Better Auth wants the request to come from
  // its own origin (its CSRF check), as the sign-in page's would.
  const headers = { "Content-Type": "application/json", Origin: server };
  const signIn = await fetch(`${server}/api/auth/sign-in/email`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: required("SSO_ADMIN_EMAIL"), password: required("SSO_ADMIN_PASSWORD") }),
  });
  if (!signIn.ok) throw new Error(`Signing in as the admin failed: HTTP ${signIn.status} ${await signIn.text()}`);
  const cookie = signIn.headers
    .getSetCookie()
    .map((value) => value.split(";")[0])
    .join("; ");

  // Which company: SSO_ORGANIZATION_ID if set, otherwise the admin's first company.
  let organizationId = process.env.SSO_ORGANIZATION_ID?.trim();
  if (!organizationId) {
    const session = (await (await fetch(`${server}/api/auth/get-session`, { headers: { Cookie: cookie } })).json()) as {
      session?: { activeOrganizationId?: string };
    };
    organizationId = session.session?.activeOrganizationId;
    if (!organizationId) throw new Error("Couldn't tell which company to link. Set SSO_ORGANIZATION_ID.");
  }

  const register = await fetch(`${server}/api/auth/sso/register`, {
    method: "POST",
    headers: { ...headers, Cookie: cookie },
    body: JSON.stringify({
      providerId,
      issuer: required("SSO_ISSUER"),
      domain: required("SSO_DOMAIN"),
      organizationId,
      oidcConfig: { clientId: required("SSO_CLIENT_ID"), clientSecret: required("SSO_CLIENT_SECRET") },
    }),
  });
  if (!register.ok) throw new Error(`Linking the provider failed: HTTP ${register.status} ${await register.text()}`);
  console.log(`Linked ${providerId} to company ${organizationId}. Staff with @${required("SSO_DOMAIN")} emails can now`);
  console.log('choose "Sign in with your company account (SSO)" when they connect the server.');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
