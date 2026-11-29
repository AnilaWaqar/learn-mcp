// Two companies for the cross-tenant suite (TENANCY.md, prompt 7):
//
//   Alice's company: the SHARED tier, in the shared database, with the demo
//   sales (Sara Malik, the ergonomic chair...) and USD settings.
//   Bob's company:   the DEDICATED tier, in its own database
//   (tenant_dedicated_1), with a small set of its own (Bolt Gizmo, order
//   SO-7001...) and EUR settings.
//
// Every value below exists in only one of them, so if one company ever sees
// the other's, a test finds the marker and fails.
import { env } from "cloudflare:workers";
import type postgres from "postgres";
import { DEMO_ORG, SEED_STEPS } from "../../src/seed-sql";
import { connectUser, type ConnectedUser } from "../../test/auth";
import { dedicatedOwner, hasDatabase, hasDedicatedDatabase, owner } from "../../test/owner";

export const canRun = hasDatabase && hasDedicatedDatabase;

export const ALICE_MARKERS = ["sara.malik@example.com", "Ergonomic chair", "Omar Farooq"];
export const BOB_MARKERS = ["bolt.buyer@bolt.example", "Bolt Buyer", "Bolt Gizmo", "Bolt Category", "SO-7001"];
export const BOB_ORDER = "SO-7001";
export const BOB_CUSTOMER = "bolt.buyer@bolt.example";
export const BOB_PRODUCT = "Bolt Gizmo";
export const ALICE_CUSTOMER = "sara.malik@example.com";
export const ALICE_PRODUCT = "Ergonomic chair";

export interface Companies {
  alice: ConnectedUser & { email: string }; // admin of the shared-tier company
  bob: ConnectedUser & { email: string }; // admin of the dedicated-tier company
}

const TABLES = ["order_items", "orders", "customers", "products", "categories", "company_settings"];

export async function createCompanies(): Promise<Companies> {
  const aliceEmail = `alice-${crypto.randomUUID().slice(0, 8)}@alice.example`;
  const bobEmail = `bob-${crypto.randomUUID().slice(0, 8)}@bolt.example`;
  const alice = { ...(await connectUser("Tenancy Alice", { email: aliceEmail })), email: aliceEmail };
  const bob = { ...(await connectUser("Tenancy Bob", { email: bobEmail })), email: bobEmail };

  // Bob's company moves to its own database (the tenant catalog in D1).
  await env.AUTH_DB.prepare(
    `INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?1, 'dedicated', 'HYPERDRIVE_DEDICATED_1')`,
  )
    .bind(bob.orgId)
    .run();

  const shared = owner();
  try {
    await shared.begin(async (tx) => {
      for (const [, statement] of SEED_STEPS) await tx.unsafe(statement, [alice.orgId, DEMO_ORG]);
    });
  } finally {
    await shared.end();
  }

  const dedicated = dedicatedOwner();
  try {
    await dedicated.begin(async (tx) => {
      const [category] = await tx`
        INSERT INTO public.categories (org_id, name) VALUES (${bob.orgId}, 'Bolt Category') RETURNING category_id`;
      const [product] = await tx`
        INSERT INTO public.products (org_id, category_id, name, list_price)
        VALUES (${bob.orgId}, ${category!.category_id}, 'Bolt Gizmo', 42.00) RETURNING product_id`;
      const [customer] = await tx`
        INSERT INTO public.customers (org_id, name, email, city)
        VALUES (${bob.orgId}, 'Bolt Buyer', 'bolt.buyer@bolt.example', 'Berlin') RETURNING customer_id`;
      for (const [orderId, day] of [
        ["SO-7001", "2025-06-01"],
        ["SO-7002", "2025-06-02"],
      ] as const) {
        await tx`
          INSERT INTO public.orders (org_id, order_id, customer_id, order_date)
          VALUES (${bob.orgId}, ${orderId}, ${customer!.customer_id}, ${day}::date)`;
        await tx`
          INSERT INTO public.order_items (org_id, order_id, product_id, quantity, unit_price)
          VALUES (${bob.orgId}, ${orderId}, ${product!.product_id}, 2, 42.00)`;
      }
      await tx`
        INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
        VALUES (${bob.orgId}, 'EUR', 4, 4242, 'fixture')`;
    });
  } finally {
    await dedicated.end();
  }
  return { alice, bob };
}

async function wipe(sql: postgres.Sql, orgId: string): Promise<void> {
  try {
    await sql.begin(async (tx) => {
      for (const table of TABLES) await tx.unsafe(`DELETE FROM public.${table} WHERE org_id = $1`, [orgId]);
    });
  } finally {
    await sql.end();
  }
}

export async function removeCompanies({ alice, bob }: Companies): Promise<void> {
  await wipe(owner(), alice.orgId);
  await wipe(dedicatedOwner(), bob.orgId);
}
