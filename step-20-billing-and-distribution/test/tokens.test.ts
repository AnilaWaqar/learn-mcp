import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createAuth } from "../src/auth";
import { ORIGIN, RESOURCE, connectUser, decodeJwt, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, toolCall } from "./mcp";

// Step 16, prompt 3 (SECURITY.md R4): every token is checked for issuer,
// audience and expiry, a token missing its user or company gets a clear 401,
// and the user's token is never passed on to another service.
//
// The tokens below are signed with THIS server's own key (Better Auth's
// signJWT), so the only thing wrong with each is the claim the test changes.
// A forged signature is refused too; test/security.test.ts covers that.

const ISSUER = `${ORIGIN}/api/auth`;
let alice: ConnectedUser;
let claims: Record<string, unknown>;
beforeAll(async () => {
  alice = await connectUser("Alice Tokens");
  claims = decodeJwt(alice.token);
});

async function signed(changes: Record<string, unknown>, remove: string[] = []): Promise<string> {
  const payload: Record<string, unknown> = { ...claims, ...changes };
  for (const key of remove) delete payload[key];
  const { token } = await createAuth(env, ORIGIN).api.signJWT({ body: { payload } });
  return token;
}

let nextId = 16_000;
const listTools = (token: string) => exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(token)));

describe("the token checks", () => {
  it("accept a copy of a real token signed with our key (so the refusals below are about one claim each)", async () => {
    const response = await listTools(await signed({}));
    expect(response.status).toBe(200);
  });

  it("issue tokens for this server's /mcp only, from this server's issuer, for one hour", () => {
    // The audience is this /mcp, plus (because the client asked for openid)
    // our own auth server's userinfo endpoint. No other server is in it.
    const audiences = ([] as unknown[]).concat(claims.aud);
    expect(audiences).toContain(RESOURCE);
    expect(audiences.every((aud) => String(aud).startsWith(`${ORIGIN}/`))).toBe(true);
    expect(claims.iss).toBe(ISSUER);
    expect(Number(claims.exp) - Number(claims.iat)).toBe(3600);
  });

  it("refuse a token whose audience is another server", async () => {
    // A token our own auth server signed, but for someone else's MCP server:
    // the "token made for one door" (book lesson 18.6) must not open this one.
    for (const aud of ["https://other-server.example/mcp", ORIGIN, `${ORIGIN}/mcp/other`]) {
      const response = await listTools(await signed({ aud }));
      expect(response.status, String(aud)).toBe(401);
      expect(response.headers.get("WWW-Authenticate") ?? "").toMatch(/^Bearer /);
    }
  });

  it("refuse a token from another issuer", async () => {
    const response = await listTools(await signed({ iss: "https://evil.example/api/auth" }));
    expect(response.status).toBe(401);
  });

  it("refuse an expired token", async () => {
    const now = Math.floor(Date.now() / 1000);
    const response = await listTools(await signed({ iat: now - 7200, exp: now - 60 }));
    expect(response.status).toBe(401);
  });

  it("answer a token without a company with 401 invalid_token and where to sign in again", async () => {
    const response = await listTools(await signed({}, ["org_id"]));
    expect(response.status).toBe(401);
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
    expect(((await response.json()) as { error_description?: string }).error_description).toMatch(/Sign in again/);
  });

  it("answer someone no longer in the company with a clear 403", async () => {
    // A valid token for a company this user was never a member of.
    const response = await listTools(await signed({ org_id: "a-company-alice-is-not-in" }));
    expect(response.status).toBe(403);
    expect(await response.text()).toMatch(/no longer a member/);
  });
});

describe("no token passthrough", () => {
  afterEach(() => vi.restoreAllMocks());

  it("never sends the user's token to another service", async () => {
    // Stand in for the internet and record every request the Worker sends out
    // while Alice uses the server, including the calls that do go out (the
    // DNS lookup for a webhook URL, the webhook verification).
    const outbound: { url: string; headers: Headers }[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      outbound.push({ url: request.url, headers: request.headers });
      return new Response("{}", { status: 404 });
    });

    await exports.default.fetch(toolCall(nextId++, "list_my_companies", {}, alice.token));
    await exports.default.fetch(toolCall(nextId++, "get_company_settings", {}, alice.token));
    await exports.default.fetch(
      mcpRequest(
        nextId++,
        "events/subscribe",
        {
          name: "order.created",
          arguments: {},
          delivery: { mode: "webhook", url: "https://hooks.example.com/stockroom", secret: `whsec_${btoa("0123456789abcdef0123456789abcdef")}` },
        },
        bearer(alice.token),
      ),
    );

    // Something did go out (so the check below means something)...
    expect(outbound.length).toBeGreaterThan(0);
    // ...and none of it carried Alice's token, in any header or in the URL.
    for (const request of outbound) {
      expect(request.url).not.toContain(alice.token);
      for (const [name, value] of request.headers) {
        expect(value, `${name} on ${request.url}`).not.toContain(alice.token);
      }
    }
  });
});
