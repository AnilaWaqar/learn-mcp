import { McpServer } from "@modelcontextprotocol/server";
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { createMcpHandler } from "agents/mcp/server";
import { beforeAll, describe, expect, it, vi } from "vitest";
import type { TenantRunner } from "../src/tenant-db";
import { safeErrorFields } from "../src/errors";
import { registerSalesTools } from "../src/sales-tools";
import { connectUser, type ConnectedUser } from "./auth";
import { bearer, mcpRequest, readReply, toolCall, type JsonRpcResponse } from "./mcp";

// What the model sees, and how bad input is refused. These run offline: input
// validation happens before any database query.
let user: ConnectedUser;
beforeAll(async () => {
  user = await connectUser("Tools tester");
});

let nextId = 1;
async function call(tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}

interface ListedTool {
  name: string;
  description?: string;
  inputSchema: {
    properties?: Record<string, { type?: string; enum?: unknown[]; format?: string; pattern?: string; maxLength?: number }>;
  };
  outputSchema?: unknown;
  annotations?: { title?: string; readOnlyHint?: boolean; destructiveHint?: boolean };
}

async function listTools(): Promise<ListedTool[]> {
  const reply = await readReply(await exports.default.fetch(mcpRequest(nextId++, "tools/list", {}, bearer(user.token))));
  return reply.result?.tools as ListedTool[];
}

describe("the tools the model sees", () => {
  it("are the seven sales tools, the ten company tools, the three search tools, the four draft tools, the two import tools, the five report tools, the event tool and the two plan tools, and nothing else", async () => {
    const names = (await listTools()).map((tool) => tool.name).sort();
    expect(names).toEqual([
      "accept_invitation",
      "add_policy_document",
      "add_to_draft",
      "answer_business_question",
      "approve_report",
      "bulk_import_orders",
      "cancel_sales_report",
      "clear_draft",
      "compare_designs",
      "create_order",
      "decline_invitation",
      "describe_schema",
      "find_products",
      "generate_sales_report",
      "get_company_settings",
      "get_import_status",
      "get_my_plan",
      "get_report_status",
      "get_sales_forecast",
      "get_sales_summary",
      "invite_member",
      "list_company_members",
      "list_my_companies",
      "list_my_invitations",
      "list_orders",
      "list_recent_events",
      "open_order_form",
      "remove_member",
      "search_sales_policy",
      "show_dashboard",
      "start_sales_report",
      "submit_draft",
      "update_company_playbook",
      "update_company_settings",
      "upgrade_plan",
      "view_draft",
    ]);
  });

  // The tools that change something, and how. Hosts use these hints to decide
  // what to confirm with the user.
  const WRITES: Record<string, { destructiveHint: boolean; idempotentHint: boolean }> = {
    create_order: { destructiveHint: false, idempotentHint: false }, // twice means two orders
    update_company_settings: { destructiveHint: false, idempotentHint: true }, // same values, same result
    update_company_playbook: { destructiveHint: false, idempotentHint: true }, // same values, same playbook
    invite_member: { destructiveHint: false, idempotentHint: true }, // inviting again renews the one invitation
    // The invited person's answer (step 16): joining or declining once; again changes nothing.
    accept_invitation: { destructiveHint: false, idempotentHint: true },
    decline_invitation: { destructiveHint: false, idempotentHint: true },
    remove_member: { destructiveHint: true, idempotentHint: true }, // takes someone's access away
    add_policy_document: { destructiveHint: true, idempotentHint: true }, // replaces a document; same text, same result
    // The draft order (step 11), kept in the user's own Durable Object.
    add_to_draft: { destructiveHint: false, idempotentHint: false }, // only adds; twice adds twice
    clear_draft: { destructiveHint: true, idempotentHint: true }, // the draft can't be brought back
    submit_draft: { destructiveHint: false, idempotentHint: false }, // adds an order; a later draft is a new order
    // Bulk import (step 12): only adds orders, and the same CSV twice imports twice.
    bulk_import_orders: { destructiveHint: false, idempotentHint: false },
    // Sales reports (step 13): only adds a report; once one is finished, the
    // same call starts a new one.
    start_sales_report: { destructiveHint: false, idempotentHint: false },
    // Approving twice publishes once.
    approve_report: { destructiveHint: false, idempotentHint: true },
    // The same report job as an MCP task (step 14): like start_sales_report.
    generate_sales_report: { destructiveHint: false, idempotentHint: false },
    // Its tasks/cancel, as a tool: the run is stopped and can't be resumed;
    // cancelling twice changes nothing more.
    cancel_sales_report: { destructiveHint: true, idempotentHint: true },
    // Step 20: opens a Stripe Checkout page; nothing is charged until the
    // person pays there, and each call makes a new checkout.
    upgrade_plan: { destructiveHint: false, idempotentHint: false },
  };

  // generate_sales_report answers a client with Tasks with a task handle, which
  // has no structuredContent; the SDK refuses such a result when the tool has
  // an outputSchema. So it is the one tool without one.
  const NO_OUTPUT_SCHEMA = new Set(["generate_sales_report"]);

  it("are read-only unless they're one of the fifteen writes, each with a title and (but one) an output schema", async () => {
    for (const tool of await listTools()) {
      expect(tool.annotations?.title, `${tool.name} needs an annotations.title`).toBeTruthy();
      if (NO_OUTPUT_SCHEMA.has(tool.name)) expect(tool.outputSchema, tool.name).toBeUndefined();
      else expect(tool.outputSchema, `${tool.name} needs an outputSchema`).toBeDefined();
      const write = WRITES[tool.name];
      if (write) {
        expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: false, ...write });
      } else {
        expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
      }
    }
  });

  it("mark create_order as a write that isn't safe to repeat", async () => {
    const tool = (await listTools()).find((t) => t.name === "create_order")!;
    // Hosts use these to decide what to confirm with the user: it writes
    // (not read-only), only adds (not destructive), and twice means two orders.
    expect(tool.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: false, idempotentHint: false });
  });

  it("never take open-ended text: every string input is an enum, or has a format, pattern or length limit", async () => {
    // A value can never become SQL anyway (every value is a parameter), but
    // tight inputs keep the model sending what the tool expects.
    for (const tool of await listTools()) {
      for (const [name, property] of Object.entries(tool.inputSchema.properties ?? {})) {
        if (property.type === "string") {
          const bounded = property.enum ?? property.format ?? property.pattern ?? property.maxLength;
          expect(bounded, `${tool.name}.${name} is unbounded free text`).toBeDefined();
        }
      }
    }
  });

  it("publish only portable schemas: no Unicode property escapes in any pattern", async () => {
    // ChatGPT refused the whole app ("Invalid MCP tool schema") over one
    // pattern with \p{Cc}. Checks that need them run in the server (refine).
    for (const tool of await listTools()) {
      expect(JSON.stringify(tool.inputSchema), `${tool.name} has a \\p{...} pattern`).not.toMatch(/\\\\[pP]\{/);
    }
  });

  it("name every business question and comparison in their descriptions", async () => {
    const tools = await listTools();
    const answer = tools.find((tool) => tool.name === "answer_business_question")!;
    const questions = answer.inputSchema.properties?.question?.enum as string[];
    expect(questions).toHaveLength(10);
    for (const question of questions) expect(answer.description).toContain(question);

    const compare = tools.find((tool) => tool.name === "compare_designs")!;
    for (const comparison of compare.inputSchema.properties?.comparison?.enum as string[]) {
      expect(compare.description).toContain(comparison);
    }
  });
});

describe("bad input", () => {
  it.each([
    ["answer_business_question", { question: "SELECT * FROM customers" }, "question must be one of"],
    ["answer_business_question", { question: "top_products", limit: 0 }, "limit must be at least 1"],
    ["answer_business_question", { question: "top_products", limit: 500 }, "limit can be at most 50"],
    ["answer_business_question", { question: "monthly_revenue", year: 1999 }, "2000 or later"],
    ["describe_schema", { table: "pg_user" }, "table must be one of"],
    ["compare_designs", { comparison: "everything" }, "comparison must be one of"],
    ["list_orders", { from: "2025-13-45" }, "YYYY-MM-DD"],
    ["list_orders", { from: "2025-06-01", to: "2025-01-01" }, "from must be on or before to"],
    ["list_orders", { customer_email: "not-an-email" }, "must be an email address"],
    ["list_orders", { limit: 51 }, "Use nextCursor"],
    ["list_orders", { cursor: "garbage" }, "isn't one list_orders made"],
    ["get_sales_summary", { group_by: "weekday" }, "group_by must be one of"],
    ["search_sales_policy", { question: "hi" }, "at least 3 characters"],
    ["search_sales_policy", { question: "x".repeat(501) }, "at most 500 characters"],
    ["find_products", { description: "a lamp", limit: 6 }, "from 1 to 5"],
    ["add_policy_document", { document_id: "Bad Name", text: "# T\n1. A rule." }, "short lowercase name"],
    ["create_order", { customer_email: "sara.malik@example.com", lines: [] }, "at least one line"],
    ["create_order", { customer_email: "sara", lines: [{ product: "Stapler", quantity: 1 }] }, "email address"],
    ["create_order", { customer_email: "a@b.io", lines: [{ product: "Stapler", quantity: 0 }] }, "at least 1"],
    [
      "create_order",
      { customer_email: "a@b.io", lines: [{ product: "Stapler", quantity: 1 }, { product: "stapler", quantity: 2 }] },
      "only once",
    ],
    [
      "create_order",
      { customer_email: "a@b.io", lines: Array.from({ length: 21 }, (_, i) => ({ product: `P${i}`, quantity: 1 })) },
      "at most 20 lines",
    ],
    ["add_to_draft", { customer_email: "sara", product: "Stapler", quantity: 1 }, "email address"],
    ["add_to_draft", { product: "Stapler", quantity: 0 }, "at least 1"],
    ["add_to_draft", { product: "Stapler", quantity: 1001 }, "at most 1000"],
    ["add_to_draft", { product: "", quantity: 1 }, "can't be empty"],
    ["view_draft", { draft_id: "someone-elses" }, "draft_id"],
  ])("%s %j is refused with a hint", async (tool, args, hint) => {
    const reply = await call(tool, args);
    expect(reply.result?.isError).toBe(true);
    expect((reply.result?.content as { text: string }[])[0]!.text).toContain(hint);
  });
});

describe("a database failure", () => {
  it("is reported as a safe next step, and the real error goes to the logs", async () => {
    // A throwaway server whose database is down.
    const down: TenantRunner = () => Promise.reject(new Error("connect ECONNREFUSED 10.0.0.1:5432 (internal detail)"));
    const tenant = { userId: "user_x", orgId: "org_x", role: "member" as const, tier: "shared" as const, databaseBinding: "HYPERDRIVE", requestId: "req_x", clientId: "test" };
    const handler = createMcpHandler(() => {
      const server = new McpServer({ name: "down", version: "0.0.0" });
      registerSalesTools(server, down, tenant);
      return server;
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const reply = await readReply(
        await handler(toolCall(1, "describe_schema", {}), env, createExecutionContext()),
      );
      const text = (reply.result?.content as { text: string }[])[0]!.text;
      expect(reply.result?.isError).toBe(true);
      expect(text).toContain("Try again in a moment");
      expect(text).not.toContain("internal detail");
      expect(logged).toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it("logs what failed, never with which data (no parameters, row values or messages from Postgres)", () => {
    // The shape of a postgres.js error for a duplicate customer email.
    const pgError = Object.assign(new Error('duplicate key value violates unique constraint "customers_org_id_email_key"'), {
      severity: "ERROR",
      code: "23505",
      table_name: "customers",
      constraint_name: "customers_org_id_email_key",
      detail: "Key (org_id, email)=(org_abc123, sara.malik@example.com) already exists.",
      query: "INSERT INTO public.customers ... VALUES ($1, $2, $3, $4)",
      parameters: ["org_abc123", "Sara Malik", "sara.malik@example.com", "Dubai"],
    });
    const logged = safeErrorFields(pgError);
    expect(logged).toEqual({
      kind: "postgres",
      code: "23505",
      severity: "ERROR",
      table_name: "customers",
      constraint_name: "customers_org_id_email_key",
    });
    expect(JSON.stringify(logged)).not.toMatch(/sara|org_abc123|Dubai/);
  });
});
