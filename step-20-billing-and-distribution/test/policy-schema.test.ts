import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { connect, database, type Sql } from "../src/db";
import { DEMO_ORG } from "../src/seed-sql";
import { forTenant } from "../src/tenant-db";
import { dedicatedOwner, hasDatabase, hasDedicatedDatabase, owner } from "./owner";

// Migration 0010: pgvector, the policy tables and product descriptions.
// Checked in EVERY tenant database (TENANCY.md), because a migration that
// reached the shared database but not the dedicated one would make search
// work for one tier and fail for the other.
//
// Two made-up companies, so nothing here touches real data.
const A = "test_vec_company_a";
const B = "test_vec_company_b";

// A vector of 1,024 numbers, as bge-m3 would make. pgvector reads the text
// form '[0.1,0.2,...]'; the length is checked by the vector(1024) column.
function vector(length = 1024, value = 0.01): string {
  return `[${Array.from({ length }, () => value).join(",")}]`;
}

interface Database {
  name: string;
  available: boolean;
  owner: () => Sql;
  // The Worker's own role (stockroom_app), through Hyperdrive, as in production.
  worker: () => Sql;
}

const DATABASES: Database[] = [
  { name: "shared (neondb)", available: hasDatabase, owner, worker: () => database(env) },
  {
    name: "dedicated (tenant_dedicated_1)",
    available: hasDedicatedDatabase,
    owner: dedicatedOwner,
    worker: () => connect(env.HYPERDRIVE_DEDICATED_1),
  },
];

for (const db of DATABASES) {
  describe.skipIf(!db.available)(`migration 0010 in the ${db.name} database`, () => {
    async function cleanUp(): Promise<void> {
      // Deleting the documents deletes their passages too (ON DELETE CASCADE).
      await db.owner()`DELETE FROM public.policy_documents WHERE org_id IN (${A}, ${B})`;
    }

    beforeAll(async () => {
      await cleanUp();
      // Set up as the owner: one document with one passage for each company.
      await db.owner().begin(async (tx) => {
        for (const [org, title] of [
          [A, "Company A discounts"],
          [B, "Company B discounts"],
        ] as const) {
          await tx`INSERT INTO public.policy_documents (org_id, document_id, title) VALUES (${org}, 'discounts', ${title})`;
          await tx`
            INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
            VALUES (${org}, 'discounts', 3, ${`${title}: rule 1`}, ${vector()}::vector, 'test-model')`;
        }
      });
    });

    afterAll(cleanUp);

    it("has pgvector installed and the migration recorded", async () => {
      const sql = db.owner();
      const [extension] = await sql`SELECT extversion FROM pg_extension WHERE extname = 'vector'`;
      expect(extension?.extversion).toMatch(/^0\.8\./);
      const migrations = await sql`SELECT name FROM public.schema_migrations`;
      expect(migrations.map((row) => row.name)).toContain("0010_policy_search.sql");
    });

    it("forces row-level security on both new tables, with USING and WITH CHECK", async () => {
      const tables = await db.owner()`
        SELECT c.relname AS name, c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
        FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname IN ('policy_documents', 'policy_passages')
        ORDER BY c.relname`;
      expect(tables).toEqual([
        { name: "policy_documents", enabled: true, forced: true },
        { name: "policy_passages", enabled: true, forced: true },
      ]);

      const policies = await db.owner()`
        SELECT tablename, cmd, roles::text[] AS roles, qual, with_check
        FROM pg_policies WHERE schemaname = 'public' AND tablename IN ('policy_documents', 'policy_passages')
        ORDER BY tablename`;
      expect(policies).toHaveLength(2);
      for (const policy of policies) {
        expect(policy.cmd).toBe("ALL");
        expect(policy.roles).toEqual(["stockroom_app"]);
        expect(policy.qual).toContain("current_setting('app.tenant_id'");
        expect(policy.with_check).toContain("current_setting('app.tenant_id'");
      }
    });

    it("shows the Worker's role only its own company's documents and passages", async () => {
      const seen = await forTenant(db.worker(), A, async (tx) => ({
        documents: await tx`SELECT org_id, title FROM public.policy_documents`,
        passages: await tx`SELECT org_id, document_id, line, content FROM public.policy_passages`,
      }));
      // No WHERE clause on purpose: row-level security alone keeps B's rows out.
      expect(seen.documents).toEqual([{ org_id: A, title: "Company A discounts" }]);
      expect(seen.passages).toEqual([
        { org_id: A, document_id: "discounts", line: 3, content: "Company A discounts: rule 1" },
      ]);
    });

    it("shows nothing at all when no company is set (it fails closed)", async () => {
      const rows = await db.worker().begin(
        async (tx) => tx`SELECT org_id FROM public.policy_passages UNION ALL SELECT org_id FROM public.policy_documents`,
      );
      expect(rows).toEqual([]);
    });

    it("refuses to let one company write into another's documents", async () => {
      await expect(
        forTenant(db.worker(), A, (tx) =>
          tx`INSERT INTO public.policy_documents (org_id, document_id, title) VALUES (${B}, 'sneaky', 'Sneaky')`,
        ),
      ).rejects.toThrow(/row-level security/);
      await expect(
        forTenant(db.worker(), A, (tx) =>
          tx`
            INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
            VALUES (${B}, 'discounts', 9, 'Sneaky rule', ${vector()}::vector, 'test-model')`,
        ),
      ).rejects.toThrow(/row-level security/);
    });

    it("can't delete another company's passages, even with no WHERE clause", async () => {
      // Delete, note what went, then throw so the transaction rolls back and
      // A's own passage survives for the other tests.
      let deleted: string[] = [];
      await forTenant(db.worker(), A, async (tx) => {
        deleted = (await tx`DELETE FROM public.policy_passages RETURNING org_id`).map((row) => row.org_id as string);
        throw new Error("roll back");
      }).catch(() => undefined);
      expect(deleted).toEqual([A]);
      const [left] = await db.owner()`SELECT count(*)::int AS n FROM public.policy_passages WHERE org_id IN (${A}, ${B})`;
      expect(left?.n).toBe(2);
    });

    it("gives the Worker's role no UPDATE, and no new rights on products", async () => {
      await expect(
        forTenant(db.worker(), A, (tx) => tx`UPDATE public.policy_passages SET content = 'x' WHERE false`),
      ).rejects.toThrow(/permission denied/);
      await expect(
        forTenant(db.worker(), A, (tx) => tx`UPDATE public.products SET description_embedding = NULL WHERE false`),
      ).rejects.toThrow(/permission denied/);
    });

    it("refuses a vector of the wrong length (the column must match the model)", async () => {
      await expect(
        db.owner()`
          INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
          VALUES (${A}, 'discounts', 7, 'Too short', ${vector(1023)}::vector, 'test-model')`,
      ).rejects.toThrow(/expected 1024 dimensions/);
    });

    it("keeps the company in every key: a passage can't point at another company's document", async () => {
      await expect(
        db.owner()`
          INSERT INTO public.policy_passages (org_id, document_id, line, content, embedding, embedding_model)
          VALUES (${A}, 'returns', 1, 'B has a returns document, A does not', ${vector()}::vector, 'test-model')`,
      ).rejects.toThrow(/foreign key/);
      const [key] = await db.owner()`
        SELECT pg_get_constraintdef(oid) AS definition FROM pg_constraint
        WHERE conrelid = 'public.policy_passages'::regclass AND contype = 'p'`;
      expect(key?.definition).toBe("PRIMARY KEY (org_id, document_id, line)");
    });

    it("refuses an embedding saved without the name of its model", async () => {
      await expect(
        db.owner()`
          UPDATE public.products SET description_embedding = ${vector()}::vector, embedding_model = NULL
          WHERE org_id = ${DEMO_ORG} AND name = 'Stapler'`,
      ).rejects.toThrow(/products_embedding_has_model/);
    });

    it("describes every demo product, and the seed copies descriptions to a new company", async () => {
      const [demo] = await db.owner()`
        SELECT count(*)::int AS products, count(description)::int AS described
        FROM public.products WHERE org_id = ${DEMO_ORG}`;
      expect(demo).toEqual({ products: 14, described: 14 });

      const seed = (await import("../src/seed-sql")).SEED_STEPS;
      const target = "test_vec_seed_target";
      try {
        await db.owner().begin(async (tx) => {
          for (const [, statement] of seed.slice(0, 2)) await tx.unsafe(statement, [target, DEMO_ORG]); // categories, products
        });
        const [copied] = await db.owner()`
          SELECT description FROM public.products WHERE org_id = ${target} AND name = 'Desk lamp'`;
        expect(copied?.description).toMatch(/desk lamp/i);
      } finally {
        await db.owner().begin(async (tx) => {
          await tx`DELETE FROM public.products WHERE org_id = ${target}`;
          await tx`DELETE FROM public.categories WHERE org_id = ${target}`;
        });
      }
    });
  });
}
