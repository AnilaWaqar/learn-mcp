import { env, exports } from "cloudflare:workers";
import { SignJWT, exportJWK, generateKeyPair, type JWK } from "jose";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { resolveTenant } from "../src/tenant";
import {
  REDIRECT_URI,
  RESOURCE,
  base64url,
  connectUser,
  decodeJwt,
  json,
  randomIp,
  registerClient,
  send,
  sessionCookie,
  type ConnectedUser,
} from "./auth";
import { readReply, toolCall } from "./mcp";

// Per-company single sign-on (prompt 6), end to end, against a fake OIDC
// identity provider at https://idp.test that this file plays: its discovery
// document, its signing keys and its token endpoint. Everything else is the
// real Worker: Better Auth's SSO plugin, the OAuth flow Claude and ChatGPT
// run, the company picker and the MCP tools.

const IDP = "https://idp.test";
const DOMAIN = "acme-sso.test";
const PROVIDER_ID = "acme-idp";
const IDP_CLIENT_ID = "stockroom-at-acme";
const IDP_CLIENT_SECRET = "a-test-secret-the-provider-issued";

// Who the fake provider says is signing in next.
let signingIn = { sub: "", email: "", name: "" };
let privateKey: CryptoKey;
let publicJwk: JWK;

function fakeIdp(url: URL): Response | Promise<Response> {
  if (url.pathname === "/.well-known/openid-configuration") {
    return Response.json({
      issuer: IDP,
      authorization_endpoint: `${IDP}/authorize`,
      token_endpoint: `${IDP}/token`,
      jwks_uri: `${IDP}/jwks`,
      response_types_supported: ["code"],
      subject_types_supported: ["public"],
      id_token_signing_alg_values_supported: ["RS256"],
      token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
      scopes_supported: ["openid", "email", "profile"],
    });
  }
  if (url.pathname === "/jwks") return Response.json({ keys: [publicJwk] });
  if (url.pathname === "/token") {
    return new SignJWT({ email: signingIn.email, name: signingIn.name, email_verified: true })
      .setProtectedHeader({ alg: "RS256", kid: "test-key" })
      .setIssuer(IDP)
      .setAudience(IDP_CLIENT_ID)
      .setSubject(signingIn.sub)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey)
      .then((idToken) => Response.json({ access_token: "idp-access-token", token_type: "Bearer", expires_in: 300, id_token: idToken }));
  }
  return new Response("Not found", { status: 404 });
}

const realFetch = globalThis.fetch;
beforeAll(async () => {
  const keys = await generateKeyPair("RS256", { extractable: true });
  privateKey = keys.privateKey;
  publicJwk = { ...(await exportJWK(keys.publicKey)), kid: "test-key", alg: "RS256", use: "sig" };
  vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    return url.origin === IDP ? Promise.resolve(fakeIdp(url)) : realFetch(input, init);
  });
});
afterAll(() => {
  vi.restoreAllMocks();
});

// Signs a user in with their password, outside any OAuth flow, and returns
// their session cookie: how an admin uses Better Auth's own endpoints.
async function passwordSession(email: string): Promise<string> {
  const response = await send("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery" }),
    ip: randomIp(),
  });
  await json(response, "Sign-in");
  return sessionCookie(response);
}

async function registerProvider(cookie: string, organizationId: string): Promise<Response> {
  return send("/api/auth/sso/register", {
    method: "POST",
    headers: { "Content-Type": "application/json", Cookie: cookie },
    body: JSON.stringify({
      providerId: PROVIDER_ID,
      issuer: IDP,
      domain: DOMAIN,
      organizationId,
      oidcConfig: { clientId: IDP_CLIENT_ID, clientSecret: IDP_CLIENT_SECRET },
    }),
    ip: randomIp(),
  });
}

// What happens when someone connects the server from Claude or ChatGPT and
// chooses "Sign in with your company account": the same OAuth flow as
// connectUser, but the sign-in happens at the company's identity provider.
async function connectWithSso(
  who: { sub: string; email: string; name: string },
  choose?: string,
): Promise<ConnectedUser & { pages: string[] }> {
  signingIn = who;
  const ip = randomIp();
  const clientId = await registerClient(undefined, ip);
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: "openid profile email offline_access",
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const toSignIn = await send(`/api/auth/oauth2/authorize?${authorize}`, { ip });
  const signIn = new URL(toSignIn.headers.get("Location") ?? "", "http://localhost");
  const pages = [signIn.pathname];

  // What the sign-in page's SSO form posts.
  const started = await send("/api/auth/sign-in/sso", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      email: who.email,
      callbackURL: `/api/auth/oauth2/authorize?${signIn.search.slice(1)}`,
      errorCallbackURL: `/sign-in${signIn.search}`,
    }),
    ip,
  });
  const atIdp = new URL((await json<{ url: string }>(started, "Starting SSO")).url);
  expect(atIdp.origin + atIdp.pathname).toBe(`${IDP}/authorize`);
  let cookie = sessionCookie(started);

  // The provider signs the person in and sends the browser back to us.
  const back = new URL(atIdp.searchParams.get("redirect_uri") ?? "");
  back.searchParams.set("code", "code-from-the-idp");
  back.searchParams.set("state", atIdp.searchParams.get("state") ?? "");
  const callback = await send(back.pathname + back.search, { headers: { Cookie: cookie }, ip });
  const afterCallback = new URL(callback.headers.get("Location") ?? "", "http://localhost");
  if (afterCallback.searchParams.get("error")) {
    throw new Error(`SSO callback refused: ${afterCallback.searchParams.get("error")} ${afterCallback.searchParams.get("error_description") ?? ""}`);
  }
  cookie = [cookie, sessionCookie(callback)].filter(Boolean).join("; ");

  // Back into the OAuth request, now signed in.
  const resumed = await send(afterCallback.pathname + afterCallback.search, { headers: { Cookie: cookie }, ip });
  let next = new URL(resumed.headers.get("Location") ?? "", "http://localhost");
  pages.push(next.pathname);
  if (next.pathname === "/choose-company") {
    if (!choose) throw new Error("The company picker appeared, but the test didn't say which company to choose");
    await json(
      await send("/api/auth/organization/set-active", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ organizationId: choose }),
        ip,
      }),
      "Choosing a company",
    );
    const continued = await json<{ url: string }>(
      await send("/api/auth/oauth2/continue", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ postLogin: true, oauth_query: next.search.slice(1) }),
        ip,
      }),
      "Continuing after the picker",
    );
    next = new URL(continued.url, "http://localhost");
    pages.push(next.pathname);
  }
  if (next.pathname !== "/consent") throw new Error(`Expected /consent, got ${next.href}`);

  const toApp = await json<{ url: string }>(
    await send("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ accept: true, oauth_query: next.search.slice(1) }),
      ip,
    }),
    "Consent",
  );
  const code = new URL(toApp.url).searchParams.get("code") ?? "";
  const tokens = await json<{ access_token: string }>(
    await send("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: REDIRECT_URI,
        client_id: clientId,
        code_verifier: verifier,
        resource: RESOURCE,
      }),
      ip,
    }),
    "Token exchange",
  );
  const claims = decodeJwt(tokens.access_token);
  return { token: tokens.access_token, userId: String(claims.sub), orgId: String(claims.org_id), clientId, pages };
}

let nextId = 13000;
async function companiesOf(user: ConnectedUser): Promise<{ name: string; role: string; current: boolean }[]> {
  const reply = await readReply(await exports.default.fetch(toolCall(nextId++, "list_my_companies", {}, user.token)));
  return (reply.result?.structuredContent as { companies: { name: string; role: string; current: boolean }[] }).companies;
}

describe("per-company single sign-on", () => {
  const adminEmail = `admin-${crypto.randomUUID().slice(0, 8)}@acme.example`;
  let admin: ConnectedUser; // admin of "Acme Admin's company", which links the provider

  beforeAll(async () => {
    admin = await connectUser("Acme Admin", { email: adminEmail });
  });

  it("can't be linked to a company by an outsider, or by one of its members", async () => {
    const outsiderEmail = `outsider-${crypto.randomUUID().slice(0, 8)}@example.com`;
    await connectUser("Outsider", { email: outsiderEmail });
    const outsider = await registerProvider(await passwordSession(outsiderEmail), admin.orgId);
    expect(outsider.ok).toBe(false);
    expect(await outsider.text()).toContain("not a member of the organization");

    // Once added as a member, still not allowed: only admins link a provider.
    const added = await readReply(
      await exports.default.fetch(toolCall(nextId++, "invite_member", { email: outsiderEmail }, admin.token)),
    );
    expect(added.result?.isError).toBeUndefined();
    const member = await registerProvider(await passwordSession(outsiderEmail), admin.orgId);
    expect(member.status).toBe(403);
    expect(await member.text()).toContain("owner or admin");
  });

  it("is linked to the company by its admin", async () => {
    const response = await registerProvider(await passwordSession(adminEmail), admin.orgId);
    expect(response.status, await response.clone().text()).toBe(200);
    const row = await env.AUTH_DB.prepare(`SELECT "organizationId", "domain" FROM "ssoProvider" WHERE "providerId" = ?1`)
      .bind(PROVIDER_ID)
      .first();
    expect(row).toEqual({ organizationId: admin.orgId, domain: DOMAIN });
  });

  it("puts staff who sign in through it into that company, as members, and nowhere else", async () => {
    const staff = await connectWithSso({ sub: "okta|1001", email: `nadia@${DOMAIN}`, name: "Nadia" });
    expect(staff.pages).toEqual(["/sign-in", "/consent"]);
    expect(staff.orgId).toBe(admin.orgId);
    // SSO proved who she is; our membership table says what she may do.
    const tenant = await resolveTenant(env.AUTH_DB, { sub: staff.userId, org_id: staff.orgId, azp: staff.clientId }, "r");
    expect(tenant).toMatchObject({ ok: true, tenant: { orgId: admin.orgId, role: "member" } });
    // No personal company on the side.
    expect(await companiesOf(staff)).toEqual([{ name: "Acme Admin's company", role: "member", current: true }]);
  });

  it("signs the same person back into the same account next time", async () => {
    const first = await connectWithSso({ sub: "okta|1002", email: `omar@${DOMAIN}`, name: "Omar" });
    const again = await connectWithSso({ sub: "okta|1002", email: `omar@${DOMAIN}`, name: "Omar" });
    expect(again.userId).toBe(first.userId);
    expect(again.orgId).toBe(admin.orgId);
  });

  it("isn't offered for an email whose domain has no provider", async () => {
    const response = await send("/api/auth/sign-in/sso", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "someone@not-linked.example", callbackURL: "/sign-in" }),
      ip: randomIp(),
    });
    expect(response.ok).toBe(false);
  });

  it("doesn't take over an existing password account with the same email", async () => {
    // Otherwise any identity provider could claim anyone's email and walk into
    // their account. Better Auth links the two only for a provider whose
    // domain has been verified (the plugin's domainVerification option).
    const email = `zara@${DOMAIN}`;
    const zara = await connectUser("Zara", { email });
    await expect(connectWithSso({ sub: "okta|2001", email, name: "Zara" })).rejects.toThrow(/account not linked/);
    // Her own account and company are untouched.
    expect(await companiesOf(zara)).toEqual([{ name: "Zara's company", role: "admin", current: true }]);
  });

  it("lets staff who also belong to another company choose one when they connect", async () => {
    const staff = { sub: "okta|3001", email: `hina@${DOMAIN}`, name: "Hina" };
    await connectWithSso(staff); // first sign-in: Acme only
    const partner = await connectUser("Partner Co Admin");
    const added = await readReply(
      await exports.default.fetch(toolCall(nextId++, "invite_member", { email: staff.email }, partner.token)),
    );
    expect(added.result?.isError).toBeUndefined();

    const intoPartner = await connectWithSso(staff, partner.orgId);
    expect(intoPartner.pages).toEqual(["/sign-in", "/choose-company", "/consent"]);
    expect(intoPartner.orgId).toBe(partner.orgId);
    const intoAcme = await connectWithSso(staff, admin.orgId);
    expect(intoAcme.orgId).toBe(admin.orgId);
    // Each token speaks for its one company.
    expect((await companiesOf(intoAcme)).find((company) => company.current)?.name).toBe("Acme Admin's company");
    expect((await companiesOf(intoPartner)).find((company) => company.current)?.name).toBe("Partner Co Admin's company");
  });

  it("refuses an ID token the provider didn't sign", async () => {
    const real = privateKey;
    privateKey = (await generateKeyPair("RS256")).privateKey;
    try {
      await expect(connectWithSso({ sub: "okta|666", email: `mallory@${DOMAIN}`, name: "Mallory" })).rejects.toThrow(
        /SSO callback refused: invalid_provider/,
      );
    } finally {
      privateKey = real;
    }
  });
});
