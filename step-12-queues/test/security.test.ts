import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { createAuth } from "../src/auth";
import { ORIGIN, randomIp, send } from "./auth";
import { mcpRequest } from "./mcp";

// Checks from step 4's security review (see NOTES.md).

describe("password guessing", () => {
  it("is slowed down: a 4th sign-in attempt within 10 seconds gets 429", async () => {
    const ip = randomIp();
    const attempt = () =>
      send("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: "victim@example.com", password: "wrong-password-guess" }),
        ip,
      });

    const statuses: number[] = [];
    for (let i = 0; i < 4; i++) statuses.push((await attempt()).status);
    // Three wrong guesses are answered normally (401); the fourth is refused.
    expect(statuses.slice(0, 3)).toEqual([401, 401, 401]);
    expect(statuses[3]).toBe(429);

    // Someone else, on another address, isn't affected.
    const other = await send("/api/auth/sign-in/email", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: "victim@example.com", password: "wrong-password-guess" }),
      ip: randomIp(),
    });
    expect(other.status).toBe(401);
  });
});

describe("the auth secret", () => {
  it.each([
    ["missing", undefined],
    ["too short", "short-secret"],
  ])("refuses to start when it's %s", (_case, secret) => {
    const badEnv = { ...env, BETTER_AUTH_SECRET: secret } as unknown as Env;
    expect(() => createAuth(badEnv, ORIGIN)).toThrow(/BETTER_AUTH_SECRET/);
  });
});

describe("tokens", () => {
  it("accepts only an Authorization: Bearer header", async () => {
    // Only the Bearer header is accepted (bearer_methods_supported: header).
    const basic = await exports.default.fetch(mcpRequest(1, "tools/list", {}, { Authorization: "Basic dXNlcjpwYXNz" }));
    expect(basic.status).toBe(401);
  });

  it("refuses a well-formed JWT that this server didn't sign", async () => {
    // A JWT signed with someone else's key, claiming our audience and issuer.
    const key = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
      "verify",
    ])) as CryptoKeyPair;
    const encode = (value: unknown) =>
      btoa(JSON.stringify(value)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const header = encode({ alg: "ES256", typ: "JWT" });
    const now = Math.floor(Date.now() / 1000);
    const payload = encode({
      iss: `${ORIGIN}/api/auth`,
      aud: `${ORIGIN}/mcp`,
      sub: "attacker",
      azp: "attacker-app",
      org_id: "someone-elses-company",
      iat: now,
      exp: now + 3600,
    });
    const signature = new Uint8Array(
      await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(`${header}.${payload}`)),
    );
    const forged = `${header}.${payload}.${btoa(String.fromCharCode(...signature)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;

    const response = await exports.default.fetch(mcpRequest(2, "tools/list", {}, { Authorization: `Bearer ${forged}` }));
    expect(response.status).toBe(401);
  });
});

describe("the auth endpoints", () => {
  it("send no CORS headers, so other sites' scripts can't read their answers", async () => {
    const response = await send("/api/auth/get-session", { headers: { Origin: "https://evil.example" } });
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
  });

  it("refuse a POST from another site (CSRF)", async () => {
    // A form on evil.example posting to our sign-in endpoint from your browser.
    const request = new Request<unknown, IncomingRequestCfProperties>(`${ORIGIN}/api/auth/sign-in/email`, {
      method: "POST",
      headers: {
        Host: "localhost",
        Origin: "https://evil.example",
        Cookie: "better-auth.session_token=anything",
        "Content-Type": "application/json",
        "cf-connecting-ip": randomIp(),
      },
      body: JSON.stringify({ email: "victim@example.com", password: "whatever-password" }),
    });
    expect((await exports.default.fetch(request)).status).toBe(403);
  });

  it("require PKCE: an authorize request without a code_challenge is refused", async () => {
    const client = await send("/api/auth/oauth2/register", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_name: "No-PKCE client",
        redirect_uris: ["https://client.example/callback"],
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code"],
        response_types: ["code"],
      }),
      ip: randomIp(),
    });
    const { client_id } = (await client.json()) as { client_id: string };
    const params = new URLSearchParams({
      response_type: "code",
      client_id,
      redirect_uri: "https://client.example/callback",
      scope: "openid",
      state: "s",
      resource: `${ORIGIN}/mcp`,
    });
    const response = await send(`/api/auth/oauth2/authorize?${params}`, { ip: randomIp() });
    // Refused: either an error page, or a redirect back to the app carrying an
    // error. Never the sign-in page, which would continue the flow.
    const location = response.headers.get("Location") ?? "";
    expect(location).not.toContain("/sign-in");
    if (location) expect(new URL(location).searchParams.get("error")).toBeTruthy();
    else expect(response.status).toBeGreaterThanOrEqual(400);
  });
});

describe("the sign-in and consent pages", () => {
  it("can't be framed by another site and run no inline scripts", async () => {
    for (const path of ["/sign-in", "/consent"]) {
      const response = await send(path);
      const csp = response.headers.get("Content-Security-Policy") ?? "";
      expect(csp).toContain("frame-ancestors 'none'");
      // Scripts only from our own origin: no 'unsafe-inline' for scripts.
      expect(csp).toMatch(/script-src 'self';/);
      // And the page has no inline <script> (every script tag has a src).
      expect(await response.text()).not.toMatch(/<script(?![^>]* src=)/);
    }
  });

  it("tells the user where the browser goes next on the consent page", async () => {
    const html = await (await send("/consent")).text();
    expect(html).toContain('id="redirect-host"');
  });
});
