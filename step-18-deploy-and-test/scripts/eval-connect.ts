// Connects the eval user to the deployed (staging) server and returns an
// access token, through the same OAuth flow Claude and ChatGPT run (and that
// test/auth.ts runs against the Worker in the test runtime):
//
//   /oauth2/authorize -> sign in (or sign up) -> /consent -> /oauth2/token
//
// The eval user is a real account on the deployed server, made once by
// `npm run evals:setup`, whose company holds a copy of the demo data. Its
// email, password and OAuth client id live only in .dev.vars (git-ignored),
// and nothing here prints them.
//
// This file runs in Node, never in the Worker.

export const DEFAULT_SERVER = "https://learn-mcp-step-18-staging.stockroom-fde.workers.dev";
// Never opened: the flow stops at the redirect and reads the code from it.
const REDIRECT_URI = "https://evals.stockroom.invalid/callback";
// What Claude and ChatGPT ask for when they connect.
const SCOPES = "openid profile email offline_access stockroom:read stockroom:write stockroom:admin";

export interface EvalConnection {
  server: string; // the origin, e.g. https://learn-mcp-step-18-staging.….workers.dev
  token: string;
  orgId: string;
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString("base64url");
}

// The server's answer as JSON, or a clear error that names the step (never
// the request body, which may hold the password).
async function json<T>(response: Response, step: string): Promise<T> {
  const text = await response.text();
  if (!response.ok) throw new Error(`${step} failed: HTTP ${response.status} ${text.slice(0, 300)}`);
  return JSON.parse(text) as T;
}

function cookieOf(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
}

// Better Auth refuses cookie-carrying POSTs from other sites (CSRF), so each
// POST says it comes from the server's own origin, as its pages do.
function post(server: string, path: string, body: string | URLSearchParams, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${server}${path}`, {
    method: "POST",
    headers: { Origin: server, ...(typeof body === "string" ? { "Content-Type": "application/json" } : {}), ...headers },
    body,
    redirect: "manual",
  });
}

// Registers an OAuth client for the evals (done once, by evals:setup).
export async function registerEvalClient(server: string): Promise<string> {
  const client = await json<{ client_id: string }>(
    await post(
      server,
      "/api/auth/oauth2/register",
      JSON.stringify({
        client_name: "Stockroom evals",
        redirect_uris: [REDIRECT_URI],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      }),
    ),
    "Client registration",
  );
  return client.client_id;
}

// The whole flow. `signUp` is true only the first time (evals:setup).
export async function connectEvalUser(
  { server, clientId, email, password, name = "Stockroom Evals" }: { server: string; clientId: string; email: string; password: string; name?: string },
  { signUp = false } = {},
): Promise<EvalConnection> {
  const resource = `${server}/mcp`;
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  const authorize = new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    scope: SCOPES,
    state: "evals",
    code_challenge: challenge,
    code_challenge_method: "S256",
    resource,
  });

  // With no session, the server sends us to its sign-in page, carrying the
  // signed authorization request in the query.
  // A browser gets a 302; a client that doesn't ask for HTML (Node's fetch
  // sends Accept: */*) gets the same redirect as JSON, { redirect, url }.
  const toSignIn = await fetch(`${server}/api/auth/oauth2/authorize?${authorize}`, { redirect: "manual" });
  const location = toSignIn.headers.get("Location") ?? ((await toSignIn.json().catch(() => ({}))) as { url?: string }).url ?? "";
  const signInUrl = new URL(location, server);
  if (signInUrl.pathname !== "/sign-in") throw new Error(`Expected a redirect to /sign-in, got ${toSignIn.status} ${signInUrl.pathname}`);
  const oauthQuery = signInUrl.search.slice(1);

  const signedIn = signUp
    ? await post(server, "/api/auth/sign-up/email", JSON.stringify({ name, email, password, oauth_query: oauthQuery }))
    : await post(server, "/api/auth/sign-in/email", JSON.stringify({ email, password, oauth_query: oauthQuery }));
  const cookie = cookieOf(signedIn);
  let next = new URL((await json<{ url: string }>(signedIn, signUp ? "Sign-up" : "Sign-in")).url, server);

  // The eval user belongs to one company, so there is no picker. Consent may
  // already be remembered; if not, allow it.
  if (next.pathname === "/consent") {
    next = new URL(
      (
        await json<{ url: string }>(
          await post(server, "/api/auth/oauth2/consent", JSON.stringify({ accept: true, oauth_query: next.search.slice(1) }), { Cookie: cookie }),
          "Consent",
        )
      ).url,
      server,
    );
  }
  const code = next.searchParams.get("code");
  if (!code) throw new Error(`No authorization code after sign-in (ended at ${next.pathname})`);

  const tokens = await json<{ access_token: string }>(
    await post(
      server,
      "/api/auth/oauth2/token",
      new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT_URI, client_id: clientId, code_verifier: verifier, resource }),
    ),
    "Token exchange",
  );
  const claims = JSON.parse(Buffer.from(tokens.access_token.split(".")[1] ?? "", "base64url").toString("utf8")) as { org_id?: unknown };
  if (typeof claims.org_id !== "string") throw new Error("The access token has no company (org_id).");
  return { server, token: tokens.access_token, orgId: claims.org_id };
}

// The connection from .dev.vars, as `npm run evals` uses it.
export async function connectFromEnv(): Promise<EvalConnection> {
  const server = (process.env.EVAL_SERVER_URL ?? DEFAULT_SERVER).replace(/\/+$/, "");
  const { EVAL_EMAIL: email, EVAL_PASSWORD: password, EVAL_CLIENT_ID: clientId } = process.env;
  if (!email || !password || !clientId) {
    throw new Error("EVAL_EMAIL, EVAL_PASSWORD and EVAL_CLIENT_ID are not set in .dev.vars. Run `npm run evals:setup` first.");
  }
  return connectEvalUser({ server, clientId, email, password });
}
