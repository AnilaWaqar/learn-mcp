import { env, exports } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type postgres from "postgres";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql";
import { resolveTenant } from "../src/tenant";
import { hyperdriveFor } from "../src/tenant-db";
import { connectUser, type ConnectedUser } from "./auth";
import { readReply, toolCall, type JsonRpcResponse } from "./mcp";
import { dedicatedOwner, hasDatabase, hasDedicatedDatabase, owner } from "./owner";

// The tenant router (src/tenant-db.ts) and the tenant catalog in D1
// (auth-migrations/0003_tenants.sql): shared-tier companies go to the shared
// database, an enterprise company to its own.

async function makeDedicated(orgId: string, binding = "HYPERDRIVE_DEDICATED_1"): Promise<void> {
  await env.AUTH_DB.prepare(`INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?1, 'dedicated', ?2)`)
    .bind(orgId, binding)
    .run();
}

describe("hyperdriveFor", () => {
  it("sends a shared-tier company to the shared database", () => {
    expect(hyperdriveFor(env, { tier: "shared", databaseBinding: "HYPERDRIVE" })).toBe(env.HYPERDRIVE);
  });

  it("sends a dedicated company to its own database", () => {
    expect(hyperdriveFor(env, { tier: "dedicated", databaseBinding: "HYPERDRIVE_DEDICATED_1" })).toBe(
      env.HYPERDRIVE_DEDICATED_1,
    );
    expect(env.HYPERDRIVE_DEDICATED_1).not.toBe(env.HYPERDRIVE);
  });

  it.each([
    ["the shared database", "HYPERDRIVE"],
    ["a binding that doesn't exist", "HYPERDRIVE_DEDICATED_9"],
    ["a binding that isn't a database", "AUTH_DB"],
  ])("never sends a dedicated company to %s", (_, databaseBinding) => {
    expect(() => hyperdriveFor(env, { tier: "dedicated", databaseBinding })).toThrow("No dedicated database binding");
  });
});

describe("the tenant catalog", () => {
  let user: ConnectedUser;
  beforeAll(async () => {
    user = await connectUser("Catalog tester");
  });

  it("puts a company with no catalog row on the shared tier", async () => {
    const result = await resolveTenant(env.AUTH_DB, { sub: user.userId, org_id: user.orgId, azp: user.clientId }, "r");
    expect(result).toMatchObject({ ok: true, tenant: { tier: "shared", databaseBinding: "HYPERDRIVE" } });
  });

  it("refuses a row that would send a dedicated company to the shared database", async () => {
    await expect(makeDedicated(user.orgId, "HYPERDRIVE")).rejects.toThrow(/CHECK constraint/);
    await expect(
      env.AUTH_DB.prepare(`INSERT INTO "tenants" VALUES (?1, 'shared', 'HYPERDRIVE_DEDICATED_1', current_timestamp)`)
        .bind(user.orgId)
        .run(),
    ).rejects.toThrow(/CHECK constraint/);
  });

  it("refuses a row for a company that doesn't exist", async () => {
    await expect(makeDedicated("org_that_does_not_exist")).rejects.toThrow(/FOREIGN KEY/);
  });

  it("is read on every request, so moving a company takes effect on its next call", async () => {
    await makeDedicated(user.orgId);
    const result = await resolveTenant(env.AUTH_DB, { sub: user.userId, org_id: user.orgId, azp: user.clientId }, "r");
    expect(result).toMatchObject({ ok: true, tenant: { tier: "dedicated", databaseBinding: "HYPERDRIVE_DEDICATED_1" } });
  });
});

// Through the real Worker and both real databases on step-11-dev.
const TABLES = ["order_items", "orders", "customers", "products", "categories", "company_settings"];

async function removeCompany(sql: postgres.Sql, orgId: string): Promise<void> {
  await sql.begin(async (tx) => {
    for (const table of TABLES) await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [orgId]);
  });
  await sql.end();
}

async function countOrders(sql: postgres.Sql, orgId: string): Promise<number> {
  try {
    const [row] = await sql`SELECT count(*)::int AS n FROM public.orders WHERE org_id = ${orgId}`;
    return Number(row?.n);
  } finally {
    await sql.end();
  }
}

let nextId = 7000;
async function call(user: ConnectedUser, tool: string, args: Record<string, unknown>): Promise<JsonRpcResponse> {
  return readReply(await exports.default.fetch(toolCall(nextId++, tool, args, user.token)));
}
function text(reply: JsonRpcResponse): string {
  return (reply.result?.content as { text: string }[])[0]!.text;
}

describe.skipIf(!hasDatabase || !hasDedicatedDatabase)("routing through /mcp", () => {
  let shared: ConnectedUser; // Sana's company: the shared tier
  let enterprise: ConnectedUser; // Ehsan's company: its own database

  beforeAll(async () => {
    shared = await connectUser("Sana Shared");
    enterprise = await connectUser("Ehsan Enterprise");
    await makeDedicated(enterprise.orgId);
    // Each company's data goes into its own database: the demo sales, copied
    // by the same seed SQL that npm run db:seed uses.
    for (const [sql, orgId] of [
      [owner(), shared.orgId],
      [dedicatedOwner(), enterprise.orgId],
    ] as const) {
      await sql.begin(async (tx) => {
        for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [orgId, DEMO_ORG]);
      });
      await sql.end();
    }
  });

  afterAll(async () => {
    await removeCompany(owner(), shared.orgId);
    await removeCompany(dedicatedOwner(), enterprise.orgId);
  });

  it("puts each company's data in its own database and nowhere else", async () => {
    expect(await countOrders(owner(), shared.orgId)).toBeGreaterThan(0);
    expect(await countOrders(dedicatedOwner(), shared.orgId)).toBe(0);
    expect(await countOrders(dedicatedOwner(), enterprise.orgId)).toBeGreaterThan(0);
    expect(await countOrders(owner(), enterprise.orgId)).toBe(0);
  });

  it("serves both companies through the same tools, which don't know the tier", async () => {
    for (const user of [shared, enterprise]) {
      const reply = await call(user, "list_orders", { limit: 3 });
      expect(reply.result?.isError, text(reply)).toBeUndefined();
      expect((reply.result?.structuredContent as { orders: unknown[] }).orders).toHaveLength(3);
    }
  });

  it("writes an enterprise company's new order into its own database only", async () => {
    const before = [await countOrders(dedicatedOwner(), enterprise.orgId), await countOrders(owner(), enterprise.orgId)];
    const reply = await call(enterprise, "create_order", {
      customer_email: "sara.malik@example.com",
      lines: [{ product: "Ergonomic chair", quantity: 1 }],
    });
    expect(reply.result?.isError, text(reply)).toBeUndefined();
    expect(await countOrders(dedicatedOwner(), enterprise.orgId)).toBe(before[0]! + 1);
    expect(await countOrders(owner(), enterprise.orgId)).toBe(before[1]);
  });
});
