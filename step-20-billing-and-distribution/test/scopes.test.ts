import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { METHOD_SCOPES, SCOPES, STOCKROOM_SCOPES, TOOL_SCOPES } from "../src/scopes";
import { ORIGIN, connectUser, send, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, toolCall } from "./mcp";

// Step 16, prompt 3 (SECURITY.md R4): OAuth scopes per tool, checked on every
// request, beside the role check that reads the database. These tests use only
// D1 (sign-in data) and the Durable Object, so they run offline: a refusal
// happens before any tool touches Neon.

let nextId = 17_000;
const challengeOf = (response: Response) => response.headers.get("WWW-Authenticate") ?? "";

// Everyone below connects through the same OAuth flow Claude and ChatGPT use,
// asking for a different set of scopes.
let full: ConnectedUser; // all three Stockroom scopes (what Claude and ChatGPT ask for)
let readOnly: ConnectedUser; // stockroom:read only
let noStockroom: ConnectedUser; // sign-in identity only, no Stockroom scope
beforeAll(async () => {
  full = await connectUser("Full Scopes");
  readOnly = await connectUser("Read Only", { scope: "openid profile email offline_access stockroom:read" });
  noStockroom = await connectUser("No Stockroom", { scope: "openid profile email offline_access" });
});

describe("what the server tells clients to ask for", () => {
  it("advertises exactly the three Stockroom scopes in its resource metadata", async () => {
    const metadata = (await (await send("/.well-known/oauth-protected-resource/mcp")).json()) as { scopes_supported?: string[] };
    expect(metadata.scopes_supported).toEqual([...STOCKROOM_SCOPES]);
  });

  it("names them in the 401 a client gets before it has signed in", async () => {
    const response = await exports.default.fetch(mcpRequest(nextId++, "tools/list"));
    expect(response.status).toBe(401);
    expect(challengeOf(response)).toContain(`scope="${STOCKROOM_SCOPES.join(" ")}"`);
  });

  it("puts the granted scopes in the token", () => {
    const scope = (token: string) => String(JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))).scope).split(" ");
    expect(scope(full.token)).toEqual(expect.arrayContaining([...STOCKROOM_SCOPES]));
    expect(scope(readOnly.token)).toContain(SCOPES.read);
    expect(scope(readOnly.token)).not.toContain(SCOPES.write);
  });
});

describe("the scope table", () => {
  it("gives every tool the server lists a scope, and lists nothing extra", async () => {
    const reply = await readReply(await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(full.token))));
    const names = (reply.result?.tools as { name: string }[]).map((tool) => tool.name).sort();
    expect(names).toEqual(Object.keys(TOOL_SCOPES).sort());
  });

  it("matches each tool's own annotations: read tools are read-only, the others aren't", async () => {
    const reply = await readReply(await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(full.token))));
    for (const tool of reply.result?.tools as { name: string; annotations?: { readOnlyHint?: boolean } }[]) {
      const readOnlyTool = tool.annotations?.readOnlyHint === true;
      if (TOOL_SCOPES[tool.name] === SCOPES.read) expect(readOnlyTool, tool.name).toBe(true);
      // An admin-only READ (the member list) is the one exception.
      else if (tool.name !== "list_company_members") expect(readOnlyTool, tool.name).toBe(false);
    }
  });
});

describe("a token without the scope a request needs", () => {
  it("can't even list the tools without stockroom:read: 403 insufficient_scope", async () => {
    const response = await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(noStockroom.token)));
    expect(response.status).toBe(403);
    expect(challengeOf(response)).toContain('error="insufficient_scope"');
    expect(challengeOf(response)).toContain(`scope="${SCOPES.read}"`);
  });

  it("can read with stockroom:read", async () => {
    const reply = await readReply(await exports.default.fetch(toolCall(nextId++, "list_my_companies", {}, readOnly.token)));
    expect(reply.result?.isError).toBeUndefined();
    // Resources (the widgets) need only the read scope too.
    const widget = await readReply(
      await exports.default.fetch(
        mcpRequest(
          nextId++,
          "resources/read",
          { uri: "ui://stockroom/order-form.html" },
          { "Mcp-Name": "ui://stockroom/order-form.html", ...bearer(readOnly.token) },
        ),
      ),
    );
    expect(widget.error).toBeUndefined();
  });

  it.each([
    ["create_order", { customer_email: "sara.malik@example.com", lines: [{ product: "Desk lamp", quantity: 1 }] }, SCOPES.write],
    ["clear_draft", {}, SCOPES.write],
    ["remove_member", { email: "someone@example.com" }, SCOPES.admin],
    ["update_company_settings", { currency: "EUR" }, SCOPES.admin],
  ])("is refused %s before it runs, with a 403 naming %s", async (tool, args, scope) => {
    const response = await exports.default.fetch(toolCall(nextId++, tool, args, readOnly.token));
    expect(response.status, tool).toBe(403);
    const challenge = challengeOf(response);
    expect(challenge).toContain('error="insufficient_scope"');
    expect(challenge).toContain(`scope="${scope}"`);
    // ...and where the client can read this server's metadata to step up.
    expect(challenge).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("is refused the hand-written Tasks and Events methods that need write", async () => {
    for (const [method, params] of [
      ["events/subscribe", { name: "order.created", delivery: { url: "https://hooks.example.com/x", secret: "whsec_x" } }],
      ["events/unsubscribe", { name: "order.created", delivery: { url: "https://hooks.example.com/x" } }],
      ["tasks/cancel", { taskId: "anything" }],
      ["tasks/update", { taskId: "anything" }],
    ] as const) {
      expect(METHOD_SCOPES[method]).toBe(SCOPES.write);
      const response = await exports.default.fetch(mcpRequest(nextId++, method, params, bearer(readOnly.token)));
      expect(response.status, method).toBe(403);
      expect(challengeOf(response), method).toContain(`scope="${SCOPES.write}"`);
    }
  });

  it("may still use the read methods (events/list) with stockroom:read", async () => {
    const reply = await readReply(await exports.default.fetch(mcpRequest(nextId++, "events/list", {}, bearer(readOnly.token))));
    expect(reply.error).toBeUndefined();
  });
});

describe("scope and role are two separate guards", () => {
  it("an admin scope doesn't make a member an admin: the role check in D1 still refuses", async () => {
    // This user's token carries all three scopes, admin included. Make them a
    // plain member in D1: the token doesn't change.
    const member = await connectUser("Scoped Member");
    await env.AUTH_DB.prepare(`UPDATE "member" SET "role" = 'member' WHERE "userId" = ?1 AND "organizationId" = ?2`)
      .bind(member.userId, member.orgId)
      .run();
    const reply = await readReply(await exports.default.fetch(toolCall(nextId++, "list_company_members", {}, member.token)));
    expect(reply.result?.isError).toBe(true);
    expect((reply.result?.content as { text: string }[])[0]!.text).toContain("Forbidden (403)");
  });

  it("an admin role doesn't help a token that wasn't granted the admin scope", async () => {
    // readOnly is the admin of their own company, but this connection only
    // asked for read access.
    const response = await exports.default.fetch(toolCall(nextId++, "list_company_members", {}, readOnly.token));
    expect(response.status).toBe(403);
  });
});

describe("the consent page", () => {
  it("explains each Stockroom scope in plain words", async () => {
    const script = await (await send("/auth-pages.js")).text();
    for (const scope of STOCKROOM_SCOPES) expect(script).toContain(scope);
    expect(script).toContain("if you are an admin");
  });
});
