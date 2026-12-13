import { createRequestStateCodec, type ServerContext } from "@modelcontextprotocol/server";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vitest";
import { CONFIRM_KEY, CONFIRM_TTL_SECONDS, argsDigest, bindingFor, confirmationCodec } from "../src/confirm";
import { connectUser, reconnectUser, type ConnectedUser } from "./auth";
import { addToCompany } from "./invite";
import { bearer, mcpRequest, readReply, type JsonRpcResponse } from "./mcp";

// Step 16, prompt 4: destructive tools ask the PERSON before they run, and the
// stateless server protects that question with a sealed requestState (or a
// sealed confirmation_token for clients without elicitation). These tests use
// remove_member and invite_member (as admin), which need only D1, so they run
// offline; the tools that need Neon are covered in their own test files.
//
// Every round of a confirmation is a write call, and writes are limited to 20
// a minute per user, so each test gets its own company and admin.

let nextId = 16_400;
const FORM = { elicitation: { form: {} } }; // what a client with form elicitation declares

// A tools/call as a client sends it; `retry` may carry the MRTR retry fields
// (inputResponses, requestState) beside the name and arguments.
function rawCall(user: ConnectedUser, tool: string, args: Record<string, unknown>, capabilities: Record<string, unknown> = {}, retry: Record<string, unknown> = {}) {
  return exports.default.fetch(
    mcpRequest(nextId++, "tools/call", { name: tool, arguments: args, ...retry }, { ...bearer(user.token), "Mcp-Name": tool }, capabilities),
  );
}
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>, capabilities: Record<string, unknown> = {}, retry: Record<string, unknown> = {}) {
  return readReply(await rawCall(user, tool, args, capabilities, retry));
}
// A refusal the SDK sends before the tool runs: read the JSON-RPC error,
// whatever HTTP status it rides on.
async function rpcError(response: Response): Promise<{ code: number; message: string }> {
  const body = (await response.text()).trim();
  const json = body.startsWith("{") ? body : body.split("\n").filter((line) => line.startsWith("data:")).at(-1)!.slice(5);
  const reply = JSON.parse(json) as { error?: { code: number; message: string } };
  expect(reply.error, body).toBeDefined();
  return reply.error!;
}
const text = (reply: JsonRpcResponse) => (reply.result?.content as { text: string }[])[0]!.text;
const accept = (confirm_text: string) => ({ [CONFIRM_KEY]: { action: "accept", content: { confirm_text } } });

interface InputRequired {
  resultType: "input_required";
  requestState: string;
  inputRequests: Record<
    string,
    { method: string; params: { mode?: string; message: string; requestedSchema: { properties: Record<string, Record<string, unknown>>; required: string[] } } }
  >;
}
const asInputRequired = (reply: JsonRpcResponse) => {
  expect(reply.error, JSON.stringify(reply.error)).toBeUndefined();
  return reply.result as unknown as InputRequired;
};

async function isMember(user: ConnectedUser, orgId: string): Promise<boolean> {
  const row = await env.AUTH_DB.prepare(`SELECT 1 AS yes FROM "member" WHERE "userId" = ?1 AND "organizationId" = ?2`)
    .bind(user.userId, orgId)
    .first();
  return row !== null;
}

const newEmail = (what: string) => `${what}-${crypto.randomUUID().slice(0, 8)}@example.com`;

// A company of its own: its admin, and one plain member who can be removed.
interface Company {
  admin: ConnectedUser;
  email: string; // the member's
  member: ConnectedUser; // the member's own sign-in (in their own company)
}
async function newCompany(): Promise<Company> {
  const admin = await connectUser("Confirm Admin");
  const email = newEmail("member");
  const member = await connectUser("Removable", { email });
  // Inviting a plain member isn't confirmed (removing them undoes it); the
  // member then accepts the invitation themselves.
  await addToCompany(admin, member, email);
  return { admin, email, member };
}

// The codec the server uses, rebuilt from the test key, to mint a state the
// server can't be asked for: one that has already expired. Its bind ignores
// ctx (it uses the given user), so an empty one is enough.
async function expiredState(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<string> {
  const codec = createRequestStateCodec<{ tool: string; args: string }>({
    key: env.CONFIRM_STATE_KEY,
    ttlSeconds: 1,
    bind: () => bindingFor({ orgId: user.orgId, userId: user.userId, clientId: user.clientId }, "tools/call"),
  });
  const state = await codec.mint({ tool, args: await argsDigest(args) }, {} as ServerContext);
  await new Promise((resolve) => setTimeout(resolve, 2_100));
  return state;
}

describe("confirmations for destructive tools", () => {
  let outsider: ConnectedUser; // an admin of yet another company

  beforeAll(async () => {
    outsider = await connectUser("Other Company Admin");
  });

  it("binds exactly the company, user, app and method, and nothing a client can choose", () => {
    const tenant = { orgId: "org-1", userId: "user-1", clientId: "client-1" };
    expect(bindingFor(tenant, "tools/call")).toBe("stockroom-confirm/v1\0org-1\0user-1\0client-1\0tools/call");
    for (const changed of [{ ...tenant, orgId: "org-2" }, { ...tenant, userId: "user-2" }, { ...tenant, clientId: "client-2" }]) {
      expect(bindingFor(changed, "tools/call")).not.toBe(bindingFor(tenant, "tools/call"));
    }
    expect(bindingFor(tenant, "resources/read")).not.toBe(bindingFor(tenant, "tools/call"));
  });

  it("digests the arguments the same way whatever their key order, and differently when one changes", async () => {
    expect(await argsDigest({ a: 1, b: "x" })).toBe(await argsDigest({ b: "x", a: 1 }));
    expect(await argsDigest({ email: "a@example.com" })).not.toBe(await argsDigest({ email: "b@example.com" }));
  });

  it("builds no server without a key of at least 32 characters, so nothing runs unconfirmed", () => {
    const tenant = { orgId: "o", userId: "u", clientId: "c", role: "admin", tier: "shared", databaseBinding: "HYPERDRIVE", requestId: "r" } as const;
    expect(() => confirmationCodec(undefined, tenant)).toThrow(/CONFIRM_STATE_KEY/);
    expect(() => confirmationCodec("too-short", tenant)).toThrow(/CONFIRM_STATE_KEY/);
    expect(() => confirmationCodec(env.CONFIRM_STATE_KEY, tenant)).not.toThrow();
  });

  it("asks a client with form elicitation through input_required, saying exactly what will happen", async () => {
    const { admin, email, member } = await newCompany();
    const result = asInputRequired(await call(admin, "remove_member", { email }, FORM));
    expect(result.resultType).toBe("input_required");
    expect(typeof result.requestState).toBe("string");
    const form = result.inputRequests[CONFIRM_KEY]!;
    expect(form.method).toBe("elicitation/create");
    expect(form.params.mode).toBe("form");
    expect(form.params.message).toContain(`Remove ${email} (member) from your company`);
    expect(form.params.message).toContain(`type the member's email address: ${email}`);
    // One plain text field: never a password, token or payment detail.
    expect(Object.keys(form.params.requestedSchema.properties)).toEqual(["confirm_text"]);
    expect(form.params.requestedSchema.properties.confirm_text!.type).toBe("string");
    expect(form.params.requestedSchema.properties.confirm_text!.format).toBeUndefined();
    expect(JSON.stringify(form)).not.toMatch(/password|token|card|cvv/i);
    // The sealed state is signed, not encrypted: it carries a digest of the
    // arguments, never the arguments, and a short expiry.
    const body = JSON.parse(atob(result.requestState.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { exp: number };
    expect(JSON.stringify(body)).not.toContain(email);
    expect(body.exp).toBeGreaterThan(Date.now() / 1000);
    expect(body.exp).toBeLessThanOrEqual(Date.now() / 1000 + CONFIRM_TTL_SECONDS + 1);
    // Asking changed nothing.
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("runs only when the person types the word, and asks again when it doesn't match", async () => {
    const { admin, email, member } = await newCompany();
    const first = asInputRequired(await call(admin, "remove_member", { email }, FORM));

    const wrong = asInputRequired(
      await call(admin, "remove_member", { email }, FORM, { inputResponses: accept("someone-else@example.com"), requestState: first.requestState }),
    );
    expect(wrong.resultType).toBe("input_required");
    expect(wrong.inputRequests[CONFIRM_KEY]!.params.message).toContain("didn't match");
    expect(await isMember(member, admin.orgId)).toBe(true);

    // Case and spaces around it don't matter.
    const done = await call(admin, "remove_member", { email }, FORM, {
      inputResponses: accept(`  ${email.toUpperCase()} `),
      requestState: wrong.requestState,
    });
    expect(done.result?.isError, text(done)).toBeUndefined();
    expect(done.result?.structuredContent).toEqual({ email });
    expect(await isMember(member, admin.orgId)).toBe(false);
  });

  it("changes nothing when the person declines or closes the form", async () => {
    const { admin, email, member } = await newCompany();
    for (const action of ["decline", "cancel"]) {
      const first = asInputRequired(await call(admin, "remove_member", { email }, FORM));
      const reply = await call(admin, "remove_member", { email }, FORM, { inputResponses: { [CONFIRM_KEY]: { action } }, requestState: first.requestState });
      expect(reply.result?.isError).toBe(true);
      expect(text(reply)).toContain("didn't confirm");
    }
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("refuses an answer whose requestState is missing", async () => {
    const { admin, email, member } = await newCompany();
    const reply = await call(admin, "remove_member", { email }, FORM, { inputResponses: accept(email) });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toContain("without its sealed request state");
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("refuses a requestState that was changed, before the tool runs (-32602)", async () => {
    const { admin, email, member } = await newCompany();
    const first = asInputRequired(await call(admin, "remove_member", { email }, FORM));
    const [version, body, mac] = first.requestState.split(".") as [string, string, string];
    // Change the body (as if to point at another payload) and, separately, the MAC.
    const forgedBody = btoa(JSON.stringify({ ...JSON.parse(atob(body.replaceAll("-", "+").replaceAll("_", "/"))), exp: 4_102_444_800 }))
      .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
    for (const changed of [`${version}.${forgedBody}.${mac}`, `${version}.${body}.${mac.startsWith("A") ? "B" : "A"}${mac.slice(1)}`]) {
      const error = await rpcError(await rawCall(admin, "remove_member", { email }, FORM, { inputResponses: accept(email), requestState: changed }));
      expect(error.code).toBe(-32602);
      expect(error.message).toBe("Invalid or expired requestState");
    }
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("refuses an expired requestState (-32602)", async () => {
    const { admin, email, member } = await newCompany();
    const expired = await expiredState(admin, "remove_member", { email });
    const error = await rpcError(await rawCall(admin, "remove_member", { email }, FORM, { inputResponses: accept(email), requestState: expired }));
    expect(error.code).toBe(-32602);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("refuses a confirmation replayed by another admin of the same company (-32602)", async () => {
    const { admin, email, member } = await newCompany();
    const colleagueEmail = newEmail("colleague");
    await addToCompany(admin, await connectUser("Colleague", { email: colleagueEmail }), colleagueEmail, "admin");
    const colleague = await reconnectUser(colleagueEmail, admin.orgId);

    const first = asInputRequired(await call(admin, "remove_member", { email }, FORM));
    const error = await rpcError(await rawCall(colleague, "remove_member", { email }, FORM, { inputResponses: accept(email), requestState: first.requestState }));
    expect(error.code).toBe(-32602);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("refuses a confirmation replayed by a user from another company (-32602)", async () => {
    const { admin, email, member } = await newCompany();
    const first = asInputRequired(await call(admin, "remove_member", { email }, FORM));
    const error = await rpcError(await rawCall(outsider, "remove_member", { email }, FORM, { inputResponses: accept(email), requestState: first.requestState }));
    expect(error.code).toBe(-32602);
    expect(await isMember(member, admin.orgId)).toBe(true);
  });

  it("refuses a confirmation used for different arguments or for another tool", async () => {
    const { admin, email, member } = await newCompany();
    const second = newEmail("second");
    const secondUser = await connectUser("Second", { email: second });
    await addToCompany(admin, secondUser, second);
    const first = asInputRequired(await call(admin, "remove_member", { email }, FORM));

    // The same sealed yes, aimed at a different member...
    const moved = await call(admin, "remove_member", { email: second }, FORM, { inputResponses: accept(second), requestState: first.requestState });
    expect(moved.result?.isError).toBe(true);
    expect(text(moved)).toContain("different action or different arguments");
    // ...and at another tool (making someone new an admin).
    const third = newEmail("third");
    await connectUser("Third", { email: third });
    const tool = await call(admin, "invite_member", { email: third, role: "admin" }, FORM, { inputResponses: accept(third), requestState: first.requestState });
    expect(tool.result?.isError).toBe(true);
    expect(text(tool)).toContain("different action or different arguments");

    expect(await isMember(member, admin.orgId)).toBe(true);
    expect(await isMember(secondUser, admin.orgId)).toBe(true);
  });

  it("confirms making someone an admin, but not adding a plain member, nor an action refused anyway", async () => {
    const { admin } = await newCompany();
    const email = newEmail("future-admin");
    await connectUser("Future Admin", { email });
    const asked = asInputRequired(await call(admin, "invite_member", { email, role: "admin" }, FORM));
    expect(asked.inputRequests[CONFIRM_KEY]!.params.message).toContain(`Invite ${email} to your company as an ADMIN`);

    const missing = await call(admin, "remove_member", { email: "nobody-here@example.com" }, FORM);
    expect(missing.result?.isError).toBe(true);
    expect(text(missing)).toContain("isn't in your company");
  });

  describe("the two-call fallback, for clients without elicitation", () => {
    async function tokenFor(user: ConnectedUser, email: string): Promise<string> {
      const reply = await call(user, "remove_member", { email });
      const token = (reply.result?.structuredContent as { confirmation_token?: string } | undefined)?.confirmation_token;
      expect(token, text(reply)).toBeTypeOf("string");
      return token!;
    }

    it("first returns only a summary and a sealed token, and changes nothing; the token then runs it", async () => {
      const { admin, email, member } = await newCompany();
      const reply = await call(admin, "remove_member", { email });
      expect(reply.result?.isError).toBe(true);
      expect(text(reply)).toContain("Not done yet");
      expect(text(reply)).toContain(`Remove ${email} (member)`);
      const structured = reply.result?.structuredContent as { confirmation_required: boolean; confirmation_token: string };
      expect(structured.confirmation_required).toBe(true);
      expect(text(reply)).toContain(structured.confirmation_token);
      expect(await isMember(member, admin.orgId)).toBe(true);

      const done = await call(admin, "remove_member", { email, confirmation_token: structured.confirmation_token });
      expect(done.result?.isError, text(done)).toBeUndefined();
      expect(await isMember(member, admin.orgId)).toBe(false);
    });

    it.each([
      ["changed", "isn't valid"],
      ["expired", "has expired"],
      ["from another admin of the same company", "different user, company or app"],
      ["from another company", "different user, company or app"],
      ["for other arguments", "different action or different arguments"],
    ])("refuses a token %s", async (how, message) => {
      const { admin, email, member } = await newCompany();
      let token: string;
      let caller = admin;
      let args: Record<string, unknown> = { email };
      if (how === "changed") {
        const good = await tokenFor(admin, email);
        token = `${good.slice(0, -2)}${good.endsWith("AA") ? "BB" : "AA"}`;
      } else if (how === "expired") {
        token = await expiredState(admin, "remove_member", { email });
      } else if (how === "from another admin of the same company") {
        const colleagueEmail = newEmail("colleague");
        await addToCompany(admin, await connectUser("Colleague", { email: colleagueEmail }), colleagueEmail, "admin");
        caller = await reconnectUser(colleagueEmail, admin.orgId);
        token = await tokenFor(admin, email);
      } else if (how === "from another company") {
        token = await tokenFor(admin, email);
        // The other company's admin, aiming it at a real member of THEIR
        // company: the refusal must come from the token, not "not found".
        const other = await newCompany();
        caller = other.admin;
        args = { email: other.email };
      } else {
        const second = newEmail("second");
        await addToCompany(admin, await connectUser("Second", { email: second }), second);
        token = await tokenFor(admin, second);
      }
      const reply = await call(caller, "remove_member", { ...args, confirmation_token: token });
      expect(reply.result?.isError, text(reply)).toBe(true);
      expect(text(reply)).toContain(message);
      expect(text(reply)).toContain("Nothing was changed");
      expect(await isMember(member, admin.orgId)).toBe(true);
    });
  });

  it("gives every confirmed tool a confirmation_token input", async () => {
    const reply = await readReply(await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(outsider.token))));
    const tools = reply.result?.tools as { name: string; inputSchema: { properties?: Record<string, unknown> } }[];
    const confirmed = ["remove_member", "invite_member", "accept_invitation", "clear_draft", "bulk_import_orders", "add_policy_document", "cancel_sales_report", "generate_sales_report"];
    for (const name of confirmed) {
      expect(tools.find((tool) => tool.name === name)?.inputSchema.properties, name).toHaveProperty("confirmation_token");
    }
  });
});
