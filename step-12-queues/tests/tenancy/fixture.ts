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
import { testEmbedder } from "../../src/embed";
import { embedProducts, replaceDocument } from "../../src/policy-store";
import { embeddingText, splitPolicy } from "../../src/policy-text";
import { DEMO_ORG, SEED_STEPS } from "../../src/seed-sql";
import { connectUser, type ConnectedUser } from "../../test/auth";
import { dedicatedOwner, hasDatabase, hasDedicatedDatabase, owner } from "../../test/owner";

export const canRun = hasDatabase && hasDedicatedDatabase;

// Search by meaning (step 08): Alice's company has the Harbor policies, Bob's
// the Summit ones. "restocking fee" is only in Harbor's rules, "commercial
// director" only in Summit's, so a passage from the wrong company shows up.
export const ALICE_MARKERS = ["sara.malik@example.com", "Ergonomic chair", "Omar Farooq", "restocking fee", "Harbor net-45"];
export const BOB_MARKERS = [
  "bolt.buyer@bolt.example",
  "Bolt Buyer",
  "Bolt Gizmo",
  "Bolt Category",
  "SO-7001",
  "commercial director",
  "Summit pallet-rate",
];
export const BOB_ORDER = "SO-7001";
export const BOB_CUSTOMER = "bolt.buyer@bolt.example";
export const BOB_PRODUCT = "Bolt Gizmo";
export const ALICE_CUSTOMER = "sara.malik@example.com";
export const ALICE_PRODUCT = "Ergonomic chair";
// Step 12: one bulk import per company, with a failed row whose reason holds
// that company's own marker, so a leak of the other company's import shows.
export const ALICE_IMPORT = "a11ce000-0000-4000-8000-000000000012";
export const BOB_IMPORT = "b0b00000-0000-4000-8000-000000000012";

export interface Companies {
  alice: ConnectedUser & { email: string }; // admin of the shared-tier company
  bob: ConnectedUser & { email: string }; // admin of the dedicated-tier company
}

// Deleting a company's policy documents deletes their passages too (ON DELETE CASCADE).
const TABLES = ["imports", "policy_documents", "order_items", "orders", "customers", "products", "categories", "company_settings", "company_playbook"];

// The policy files, read at build time (the tests run in workerd, which has no
// file system).
const POLICY_FILES = import.meta.glob("../../policies/*/*.md", { query: "?raw", import: "default", eager: true }) as Record<
  string,
  string
>;

// Loads a policy set (policies/<set>/) into a company with the test embedder,
// the way npm run embed does, and embeds the company's described products.
export async function loadPolicies(tx: postgres.TransactionSql, orgId: string, set: string): Promise<void> {
  const prefix = `../../policies/${set}/`;
  for (const [path, text] of Object.entries(POLICY_FILES)) {
    if (!path.startsWith(prefix)) continue;
    const document = splitPolicy(text);
    const vectors = await testEmbedder.embed(document.passages.map((passage) => embeddingText(document.title, passage)));
    await replaceDocument(tx, orgId, path.slice(prefix.length).replace(/\.md$/, ""), document, vectors, testEmbedder.model);
  }
  await embedProducts(tx, orgId, testEmbedder);
}

// A finished import of one row that failed, its reason naming the company's
// own product (one of its markers).
async function seedImport(tx: postgres.TransactionSql, orgId: string, userId: string, importId: string, product: string): Promise<void> {
  await tx`
    INSERT INTO public.imports (org_id, import_id, user_id, request_id, status, total_rows, finished_at)
    VALUES (${orgId}, ${importId}, ${userId}, 'fixture', 'finished', 1, now())`;
  await tx`
    INSERT INTO public.import_rows (org_id, import_id, row_number, status, reason)
    VALUES (${orgId}, ${importId}, 1, 'failed', ${`No product named "${product}" in the fixture import.`})`;
}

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
      await loadPolicies(tx, alice.orgId, "harbor");
      // Step 10: each company's playbook, behind its company-playbook skill.
      await tx`
        INSERT INTO public.company_playbook (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by)
        VALUES (${alice.orgId}, 50000, ${["Harbor net-45 payment terms for repeat buyers"]},
                ${["Harbor regional lead approves the order"]}, 'fixture')`;
      await seedImport(tx, alice.orgId, alice.userId, ALICE_IMPORT, "Ergonomic chair");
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
        INSERT INTO public.products (org_id, category_id, name, list_price, description)
        VALUES (${bob.orgId}, ${category!.category_id}, 'Bolt Gizmo', 42.00,
                'A battery-powered cool box that keeps vaccines and medicines cold during delivery.')
        RETURNING product_id`;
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
      await loadPolicies(tx, bob.orgId, "summit");
      await tx`
        INSERT INTO public.company_playbook (org_id, monthly_revenue_target, product_terms, sign_off_steps, updated_by)
        VALUES (${bob.orgId}, 9000, ${["Summit pallet-rate pricing on 10 or more units"]},
                ${["Summit finance desk confirms credit"]}, 'fixture')`;
      await seedImport(tx, bob.orgId, bob.userId, BOB_IMPORT, "Bolt Gizmo");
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
