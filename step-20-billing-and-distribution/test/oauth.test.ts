import { describe, expect, it } from "vitest";
import { ORIGIN, RESOURCE, connectUser, decodeJwt, send } from "./auth";
import { mcpRequest, readReply } from "./mcp";
import { exports } from "cloudflare:workers";

describe("signing in to the server", () => {
  it("answers a request without a token with 401 and where to sign in", async () => {
    const response = await exports.default.fetch(mcpRequest(1, "tools/list"));
    expect(response.status).toBe(401);
    // The header points the client at the protected-resource metadata, which
    // is how Claude and ChatGPT find the sign-in server (RFC 9728).
    const challenge = response.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toMatch(/^Bearer /);
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("publishes the protected-resource metadata", async () => {
    const metadata = (await (await send("/.well-known/oauth-protected-resource/mcp")).json()) as Record<
      string,
      unknown
    >;
    expect(metadata.resource).toBe(RESOURCE);
    expect(metadata.authorization_servers).toEqual([`${ORIGIN}/api/auth`]);
  });

  it("publishes authorization-server metadata with CIMD and the DCR fallback", async () => {
    const response = await send("/.well-known/oauth-authorization-server/api/auth");
    expect(response.status).toBe(200);
    const metadata = (await response.json()) as Record<string, unknown>;
    expect(metadata.issuer).toBe(`${ORIGIN}/api/auth`);
    expect(metadata.client_id_metadata_document_supported).toBe(true);
    expect(metadata.registration_endpoint).toBe(`${ORIGIN}/api/auth/oauth2/register`);
    expect(metadata.code_challenge_methods_supported).toContain("S256");
  });

  it("runs the full OAuth flow and puts the user and company in the token", async () => {
    const user = await connectUser("Alice");
    const claims = decodeJwt(user.token);
    // Issued for our /mcp URL. Because the app asked for `openid`, the token
    // may also name Better Auth's userinfo endpoint as a second audience.
    expect([claims.aud].flat()).toContain(RESOURCE);
    expect(claims.iss).toBe(`${ORIGIN}/api/auth`);
    expect(claims.org_id).toEqual(expect.any(String));

    const reply = await readReply(
      await exports.default.fetch(mcpRequest(2, "tools/list", {}, { Authorization: `Bearer ${user.token}` })),
    );
    expect(reply.result?.tools).toBeDefined();
  });

  it("refuses a token whose claims were edited", async () => {
    const user = await connectUser("Mallory");
    // Mallory rewrites her token to claim someone else's company, keeping the
    // original signature. The signature no longer matches, so it's refused.
    const [header, payload, signature] = user.token.split(".");
    const claims = decodeJwt(user.token);
    const edited = btoa(JSON.stringify({ ...claims, org_id: "someone-elses-company" }))
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/, "");
    expect(edited).not.toBe(payload);
    const tampered = `${header}.${edited}.${signature}`;
    const response = await exports.default.fetch(mcpRequest(3, "tools/list", {}, { Authorization: `Bearer ${tampered}` }));
    expect(response.status).toBe(401);
  });
});
