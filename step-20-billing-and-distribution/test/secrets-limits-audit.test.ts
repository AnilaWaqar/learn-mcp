import { env, exports } from "cloudflare:workers";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { AUDIT_OUTCOMES, consumeAuditBatch, outcomeOf, type AuditRecord } from "../src/audit";
import { redactSecrets, safeErrorFields } from "../src/errors";
import { tenantDatabase } from "../src/tenant-db";
import { SLOT_LIMITS, WRITE_LIMIT, userStateFor } from "../src/user-state";
import { WIDGET_CSP } from "../src/widgets";
import { connectUser, randomIp, send, type ConnectedUser } from "./auth";
import { callAs } from "./invite";
import { bearer, mcpRequest, readReply, type JsonRpcResponse } from "./mcp";
import { hasDatabase, owner } from "./owner";

// Step 16, prompt 6 (SECURITY.md R6, R7, R11, R13): no secret in code, logs,
// errors or tool results; per-user limits on every kind of call; an audit
// log of tool calls; and the small header gaps.

const text = (reply: JsonRpcResponse) => JSON.stringify(reply.result ?? reply.error);
let nextId = 16_600_000;

// ---------------------------------------------------------------------------
// Secrets

describe("secrets never reach a log or a reply", () => {
  it("masks connection strings, tokens, webhook secrets, emails and key-like strings in logged messages", () => {
    const message =
      "connect failed postgresql://stockroom_app:npg_S3cretPassw0rd@ep-cool-host-123.eu-central-1.aws.neon.tech/neondb " +
      "with Bearer abc.def-ghi and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.c2lnbmF0dXJl for sara.malik@example.com, " +
      "secret whsec_MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY= key 0123456789abcdef0123456789abcdef0123";
    const masked = redactSecrets(message);
    for (const leak of ["npg_S3cretPassw0rd", "ep-cool-host", "abc.def-ghi", "eyJhbGci", "sara.malik", "whsec_MDEy", "0123456789abcdef0123456789abcdef"]) {
      expect(masked, leak).not.toContain(leak);
    }
    expect(masked).toContain("[url]");
    expect(masked).toContain("[email]");
    const fields = safeErrorFields(new Error(message));
    expect(fields.message).not.toContain("npg_S3cretPassw0rd");
    expect(fields.message).not.toContain("sara.malik");
  });

  // The source and the config are what gets committed: none of them may hold
  // a real secret. Secrets live in Wrangler secrets and git-ignored .dev.vars.
  const SOURCES = {
    ...(import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>),
    ...(import.meta.glob("../wrangler.jsonc", { query: "?raw", import: "default", eager: true }) as Record<string, string>),
    ...(import.meta.glob("../.dev.vars.example", { query: "?raw", import: "default", eager: true }) as Record<string, string>),
  };
  it("are not written in the code or the committed config", () => {
    expect(Object.keys(SOURCES).length).toBeGreaterThan(30);
    for (const [path, source] of Object.entries(SOURCES)) {
      // A connection string with a real password (the example file's
      // placeholders are "password" and "same-as-..."), a Neon password, a
      // webhook secret, or a private key.
      expect(source, path).not.toMatch(/postgres(ql)?:\/\/[^:\s"'`]+:(?!password@|same-as-|<)[^@\s"'`]{6,}@/);
      expect(source, path).not.toMatch(/\bnpg_[A-Za-z0-9]{8,}/);
      expect(source, path).not.toMatch(/\bwhsec_[A-Za-z0-9+/=]{20,}/);
      expect(source, path).not.toMatch(/-----BEGIN [A-Z ]*PRIVATE KEY-----/);
    }
  });

  describe("at run time", () => {
    const logged: string[] = [];
    afterEach(() => vi.restoreAllMocks());

    it("tool results and the Worker's logs never contain the server's secrets or the caller's token", async () => {
      for (const level of ["log", "warn", "error", "info"] as const) {
        vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
          logged.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" "));
        });
      }
      const user = await connectUser("Secret Checker");
      const replies: string[] = [];
      for (const [tool, args] of [
        ["list_my_companies", {}],
        ["get_company_settings", {}],
        ["list_company_members", {}],
        ["invite_member", { email: "someone-new@example.com" }],
        ["remove_member", { email: "nobody@nowhere.example" }],
        ["list_my_invitations", {}],
        ["accept_invitation", { invitation_id: "00000000-0000-4000-8000-000000000000" }],
      ] as const) {
        replies.push(text(await callAs(user, tool, args)));
      }
      const everything = [...replies, ...logged].join("\n");
      for (const secret of [env.BETTER_AUTH_SECRET, env.CONFIRM_STATE_KEY, user.token]) {
        expect(everything.includes(secret)).toBe(false);
      }
      // One tool_call line per call (step 17, src/observability.ts), with ids
      // only: no email from the input, and only the fields the log allows.
      const auditLines = logged.filter((line) => line.includes('"event":"tool_call"'));
      expect(auditLines.length).toBeGreaterThanOrEqual(7);
      expect(auditLines.join("\n")).not.toContain("someone-new@example.com");
      expect(auditLines.join("\n")).not.toContain("nobody@nowhere.example");
      for (const line of auditLines) {
        expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(
          ["clientId", "durationMs", "errorType", "event", "orgId", "outcome", "requestId", "tool", "userId"],
        );
      }
      // A made-up invitation is "not found", not a generic error.
      const accept = auditLines.map((line) => JSON.parse(line) as { tool: string; errorType: string | null }).find((l) => l.tool === "accept_invitation");
      expect(accept?.errorType).toBe("not_found");
    });
  });
});

// ---------------------------------------------------------------------------
// Rate limits

describe("per-user rate limits on every kind of call", () => {
  let user: ConnectedUser;
  beforeAll(async () => {
    user = await connectUser("Limits User");
  });

  it("count reads and searches in their own buckets, exactly", async () => {
    const someone = await connectUser("Bucket Counter");
    const state = userStateFor(env.USER_STATE, someone);
    for (let i = 0; i < SLOT_LIMITS.search; i++) expect((await state.takeSlot("search")).ok).toBe(true);
    const over = await state.takeSlot("search");
    expect(over).toMatchObject({ ok: false, error: "rate_limited" });
    // Reads and writes are counted apart, so they still work.
    expect((await state.takeSlot("read")).ok).toBe(true);
    expect((await state.takeWriteSlot()).ok).toBe(true);
  });

  it("refuse a search by meaning past its limit before any AI call, with when to retry", async () => {
    const someone = await connectUser("Search Looper");
    const state = userStateFor(env.USER_STATE, someone);
    for (let i = 0; i < SLOT_LIMITS.search; i++) await state.takeSlot("search");
    const reply = await callAs(someone, "search_sales_policy", { question: "What discount can a customer get?" });
    expect(reply.result?.isError).toBe(true);
    expect(text(reply)).toContain(`at most ${SLOT_LIMITS.search} searches by meaning per minute`);
    // Other reads still work.
    expect((await callAs(someone, "list_my_companies")).result?.isError).toBeUndefined();
  });

  it("refuse a read tool past the read limit", async () => {
    const someone = await connectUser("Read Looper");
    const state = userStateFor(env.USER_STATE, someone);
    for (let i = 0; i < SLOT_LIMITS.read; i++) await state.takeSlot("read");
    const reply = await callAs(someone, "list_my_companies");
    expect(text(reply)).toContain(`at most ${SLOT_LIMITS.read} reads per minute`);
  });

  it("refuse the Tasks and Events methods with HTTP 429 and Retry-After once the limit is used", async () => {
    const state = userStateFor(env.USER_STATE, user);
    for (let i = 0; i < WRITE_LIMIT; i++) await state.takeWriteSlot();
    const cancel = await exports.default.fetch(mcpRequest(nextId++, "tasks/cancel", { taskId: "nope" }, bearer(user.token)));
    expect(cancel.status).toBe(429);
    expect(Number(cancel.headers.get("Retry-After"))).toBeGreaterThan(0);
    expect(await cancel.text()).toContain("tasks/cancel: Rate limit reached");

    for (let i = 0; i < SLOT_LIMITS.read; i++) await state.takeSlot("read");
    const poll = await exports.default.fetch(mcpRequest(nextId++, "events/poll", { name: "order.created", cursor: "0" }, bearer(user.token)));
    expect(poll.status).toBe(429);
  });

  it("limit the token endpoint per address", async () => {
    const ip = randomIp();
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) {
      const response = await send("/api/auth/oauth2/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code&code=not-a-code&client_id=nobody&redirect_uri=https%3A%2F%2Fclient.example%2Fcallback",
        ip,
      });
      statuses.push(response.status);
    }
    expect(statuses.slice(0, 30).every((status) => status !== 429)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});

// ---------------------------------------------------------------------------
// The audit log

describe("the audit log", () => {
  it("names each outcome from the result alone", () => {
    expect(outcomeOf({ content: [] })).toBe("ok");
    expect(outcomeOf({ isError: true, content: [{ type: "text", text: "No such member." }] })).toBe("error");
    expect(outcomeOf({ isError: true, content: [{ type: "text", text: "Rate limit reached: ..." }] })).toBe("rate_limited");
    expect(outcomeOf({ isError: true, structuredContent: { confirmation_required: true } })).toBe("needs_confirmation");
    expect(outcomeOf({ resultType: "input_required" })).toBe("needs_confirmation");
    expect(outcomeOf({ resultType: "task" })).toBe("task_started");
  });

  const record = (orgId: string, over: Partial<AuditRecord> = {}): AuditRecord => ({
    auditId: crypto.randomUUID(),
    orgId,
    userId: "user-1",
    clientId: "client-1",
    requestId: crypto.randomUUID(),
    tool: "list_orders",
    outcome: "ok",
    durationMs: 12,
    at: new Date().toISOString(),
    ...over,
  });
  const message = (body: unknown, calls: string[]) => ({ body, ack: () => calls.push("ack"), retry: () => calls.push("retry") });

  it("drops a record of the wrong shape (an argument smuggled in, a bad outcome) without writing it", async () => {
    const calls: string[] = [];
    const result = await consumeAuditBatch(
      [message({ ...record("org-x"), arguments: { email: "a@example.com" } }, calls), message({ ...record("org-x"), outcome: "deleted" }, calls)],
      env,
    );
    expect(result).toEqual({ written: 0, dropped: 2, retried: 0 });
    expect(calls).toEqual(["ack", "ack"]);
    expect(AUDIT_OUTCOMES).toContain("exception");
  });

  describe.skipIf(!hasDatabase)("in Neon", { timeout: 90_000 }, () => {
    it("writes each company's records under its own row-level security, once, and the Worker can't change them", async () => {
      const a = `audit-test-${crypto.randomUUID()}`;
      const b = `audit-test-${crypto.randomUUID()}`;
      const first = record(a);
      const calls: string[] = [];
      const result = await consumeAuditBatch([message(first, calls), message(first, calls), message(record(b, { tool: "create_order", outcome: "needs_confirmation" }), calls)], env);
      expect(result.retried).toBe(0);
      expect(calls).toEqual(["ack", "ack", "ack"]);

      const rows = await owner()`SELECT org_id, tool, outcome FROM public.audit_log WHERE org_id IN (${a}, ${b}) ORDER BY tool`;
      // The repeated message (at-least-once delivery) wrote nothing more.
      expect(rows).toEqual([
        { org_id: b, tool: "create_order", outcome: "needs_confirmation" },
        { org_id: a, tool: "list_orders", outcome: "ok" },
      ]);

      // The Worker's role sees only the company set for the transaction...
      const asA = tenantDatabase(env, { orgId: a, tier: "shared", databaseBinding: "HYPERDRIVE" });
      expect(await asA((tx) => tx`SELECT org_id FROM public.audit_log WHERE org_id IN (${a}, ${b})`)).toEqual([{ org_id: a }]);
      // ...and can't rewrite or erase history.
      await expect(asA((tx) => tx`UPDATE public.audit_log SET outcome = 'ok' WHERE org_id = ${a}`)).rejects.toThrow(/permission denied/);
      await expect(asA((tx) => tx`DELETE FROM public.audit_log WHERE org_id = ${a}`)).rejects.toThrow(/permission denied/);

      await owner()`DELETE FROM public.audit_log WHERE org_id IN (${a}, ${b})`;
    });
  });
});

// ---------------------------------------------------------------------------
// Headers and routes (R13)

describe("pages and widgets", () => {
  it("serve the pages' script with the security headers, and the pages only to GET", async () => {
    const script = await send("/auth-pages.js");
    expect(script.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(script.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
    expect((await send("/sign-in")).headers.get("X-Content-Type-Options")).toBe("nosniff");
    for (const path of ["/sign-in", "/consent", "/choose-company", "/auth-pages.js"]) {
      const posted = await send(path, { method: "POST", body: "x=1" });
      expect(posted.status, path).toBe(405);
      expect(posted.headers.get("Allow")).toBe("GET, HEAD");
    }
  });

  it("declare an empty content security policy on every widget: no outside domain at all", async () => {
    const user = await connectUser("Widget CSP");
    const reply = await readReply(
      await exports.default.fetch(mcpRequest(nextId++, "resources/read", { uri: "ui://stockroom/order-form.html" }, { ...bearer(user.token), "Mcp-Name": "ui://stockroom/order-form.html" })),
    );
    const contents = reply.result?.contents as { _meta?: { ui?: { csp?: unknown } } }[];
    expect(contents[0]?._meta?.ui?.csp).toEqual(WIDGET_CSP);
    expect(Object.values(WIDGET_CSP).every((list) => list.length === 0)).toBe(true);
  });
});
