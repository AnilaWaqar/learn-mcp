// Runs the same OAuth flow Claude and ChatGPT run when a user connects the
// server, against the Worker in the test runtime, and returns an access token.
//
//   register the app (DCR) -> /oauth2/authorize -> sign up on /sign-in
//   -> allow on /consent -> swap the code for a token at /oauth2/token
import { env, exports } from "cloudflare:workers";
import type { PlanId } from "../src/plans";
import { companyUsageFor } from "../src/user-state";

export const ORIGIN = "http://localhost";
export const RESOURCE = `${ORIGIN}/mcp`;
export const REDIRECT_URI = "https://client.example/callback";
// What Claude and ChatGPT ask for when they connect (step 16): sign-in
// identity, a refresh token and the three Stockroom scopes /mcp checks.
export const CLIENT_SCOPES = "openid profile email offline_access stockroom:read stockroom:write stockroom:admin";

export interface ConnectedUser {
  token: string;
  userId: string;
  orgId: string;
  clientId: string;
}

type TestRequest = Request<unknown, IncomingRequestCfProperties>;

// Which copy of the Worker answers. By default the one the test runtime
// serves; a test that mocks a module passes its own imported copy instead.
export type FetchWorker = (request: TestRequest) => Promise<Response>;
const runtimeWorker: FetchWorker = (request) => exports.default.fetch(request);

// Only the parts of a request these helpers set.
interface SendInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string | URLSearchParams;
  // The caller's IP. Cloudflare sets cf-connecting-ip on every real request,
  // and Better Auth's rate limiter counts sign-in attempts per IP.
  ip?: string;
}

// A random IPv6 address in the documentation range (2001:db8::/32), so each
// test user gets an address no one else has. Better Auth counts IPv6 callers
// by their /64 network (one home or server usually holds a whole /64), so the
// randomness goes in the first 64 bits, not the last.
export function randomIp(): string {
  const groups = Array.from(crypto.getRandomValues(new Uint16Array(2)), (n) => n.toString(16));
  return `2001:db8:${groups.join(":")}::1`;
}

function request(path: string, init: SendInit = {}): TestRequest {
  const headers = new Headers(init.headers);
  headers.set("Host", "localhost");
  // Better Auth refuses cookie-carrying POSTs from other sites (CSRF), so the
  // pages' requests come from our own origin, as they do in a real browser.
  if (init.method === "POST") headers.set("Origin", ORIGIN);
  if (init.ip) headers.set("cf-connecting-ip", init.ip);
  return new Request<unknown, IncomingRequestCfProperties>(`${ORIGIN}${path}`, {
    method: init.method ?? "GET",
    body: init.body,
    headers,
    // Look at each redirect instead of following it, as the flow needs to.
    redirect: "manual",
  });
}

export async function send(path: string, init: SendInit = {}, fetchWorker = runtimeWorker): Promise<Response> {
  return fetchWorker(request(path, init));
}

export async function json<T>(response: Response, step: string): Promise<T> {
  const text = await response.text();
  if (!response.ok) throw new Error(`${step} failed: HTTP ${response.status} ${text}`);
  return JSON.parse(text) as T;
}

export function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const array = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  return btoa(String.fromCharCode(...array)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

// The session cookie Better Auth sets at sign-up, to send on the consent step.
export function sessionCookie(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

// Step 1: the app registers itself. Claude and ChatGPT may use CIMD instead,
// which can't run here (it fetches the app's metadata URL over the internet).
export async function registerClient(fetchWorker = runtimeWorker, ip = randomIp()): Promise<string> {
  const client = await json<{ client_id: string }>(
    await send("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "Vitest client",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
      ip,
    }, fetchWorker),
    "Client registration",
  );
  return client.client_id;
}

// Signs a new user up through the whole flow and returns their access token.
export async function connectUser(
  name: string,
  {
    email = `${crypto.randomUUID()}@example.com`,
    fetchWorker = runtimeWorker,
    scope = CLIENT_SCOPES,
    // Step 20: the plan the new company's usage counter starts on. Team (the
    // biggest) by default, so the tests written before step 20 never meet a
    // plan limit or a "large share" confirmation; the billing tests choose.
    // Set as if Stripe had said so just now, so a later copy from Neon (no
    // row there: Free, at time 0) doesn't replace it.
    plan = "team" as PlanId,
  } = {},
): Promise<ConnectedUser> {
  // Each test user connects from their own address, like real users would,
  // so the sign-up rate limit (3 per 10 seconds per IP) doesn't trip.
  const ip = randomIp();
  const clientId = await registerClient(fetchWorker, ip);

  // Step 2: authorize with PKCE. With no session, Better Auth redirects to our
  // sign-in page, carrying the signed authorization request in the query.
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const toSignIn = await send(`/api/auth/oauth2/authorize?${authorize}`, { ip }, fetchWorker);
  const signInUrl = new URL(toSignIn.headers.get("Location") ?? "", ORIGIN);
  if (signInUrl.pathname !== "/sign-in") {
    throw new Error(`Expected a redirect to /sign-in, got ${toSignIn.status} ${signInUrl.href}`);
  }

  // Step 3: sign up on that page. Better Auth answers with the consent page.
  const signUp = await send("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name, email, password: "correct horse battery", oauth_query: signInUrl.search.slice(1) }),
    ip,
  }, fetchWorker);
  const cookie = sessionCookie(signUp);
  const toConsent = await json<{ url: string }>(signUp, "Sign-up");
  const consentUrl = new URL(toConsent.url, ORIGIN);
  if (consentUrl.pathname !== "/consent") throw new Error(`Expected /consent after sign-up, got ${consentUrl.href}`);

  // Step 4: allow access. Better Auth answers with the app's redirect URI and a code.
  const toApp = await json<{ url: string }>(
    await send("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ accept: true, oauth_query: consentUrl.search.slice(1) }),
      ip,
    }, fetchWorker),
    "Consent",
  );
  const code = new URL(toApp.url).searchParams.get("code");
  if (!code) throw new Error(`No authorization code in ${toApp.url}`);

  // Step 5: the app swaps the code (and the PKCE verifier) for an access token.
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
    }, fetchWorker),
    "Token exchange",
  );

  const claims = decodeJwt(tokens.access_token);
  const orgId = String(claims.org_id);
  await companyUsageFor(env.COMPANY_USAGE, { orgId }).setPlan(plan, Math.floor(Date.now() / 1000));
  return {
    token: tokens.access_token,
    userId: String(claims.sub),
    orgId,
    clientId,
  };
}

// Reads a JWT's claims without checking it (the server does the checking).
export function decodeJwt(token: string): Record<string, unknown> {
  const payload = token.split(".")[1] ?? "";
  const padded = payload.replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(atob(padded)) as Record<string, unknown>;
}

// Connects an EXISTING user again, the way someone reconnects the server
// after being added to another company: sign in (not sign up), and, if they
// belong to more than one company, pick one on /choose-company. Returns the
// token and the pages the flow passed through, so tests can check the picker
// appeared. `choose` is the company to pick when the picker appears.
export async function reconnectUser(
  email: string,
  choose?: string,
  fetchWorker = runtimeWorker,
): Promise<ConnectedUser & { pages: string[] }> {
  const ip = randomIp();
  const clientId = await registerClient(fetchWorker, ip);
  const pages: string[] = [];

  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: CLIENT_SCOPES,
    state: "test-state",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource: RESOURCE,
  });
  const toSignIn = await send(`/api/auth/oauth2/authorize?${authorize}`, { ip }, fetchWorker);
  const signInUrl = new URL(toSignIn.headers.get("Location") ?? "", ORIGIN);
  pages.push(signInUrl.pathname);

  const signIn = await send("/api/auth/sign-in/email", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email, password: "correct horse battery", oauth_query: signInUrl.search.slice(1) }),
    ip,
  }, fetchWorker);
  const cookie = sessionCookie(signIn);
  let next = new URL((await json<{ url: string }>(signIn, "Sign-in")).url, ORIGIN);
  pages.push(next.pathname);

  if (next.pathname === "/choose-company") {
    if (!choose) throw new Error("The company picker appeared, but the test didn't say which company to choose");
    // What the picker page's script does: make the choice active, then continue.
    await json(
      await send("/api/auth/organization/set-active", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ organizationId: choose }),
        ip,
      }, fetchWorker),
      "Choosing a company",
    );
    const continued = await json<{ url: string }>(
      await send("/api/auth/oauth2/continue", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: cookie },
        body: JSON.stringify({ postLogin: true, oauth_query: next.search.slice(1) }),
        ip,
      }, fetchWorker),
      "Continuing after the picker",
    );
    next = new URL(continued.url, ORIGIN);
    pages.push(next.pathname);
  }
  if (next.pathname !== "/consent") throw new Error(`Expected /consent, got ${next.href}`);

  const toApp = await json<{ url: string }>(
    await send("/api/auth/oauth2/consent", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ accept: true, oauth_query: next.search.slice(1) }),
      ip,
    }, fetchWorker),
    "Consent",
  );
  const code = new URL(toApp.url).searchParams.get("code");
  if (!code) throw new Error(`No authorization code in ${toApp.url}`);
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
    }, fetchWorker),
    "Token exchange",
  );
  const claims = decodeJwt(tokens.access_token);
  return { token: tokens.access_token, userId: String(claims.sub), orgId: String(claims.org_id), clientId, pages };
}
