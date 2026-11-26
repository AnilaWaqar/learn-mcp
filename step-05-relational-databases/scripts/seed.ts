// Copies the demo company's sales data ('org_demo', loaded by migration 0005)
// into a real company, so the tools have data to show when you sign in:
//   npm run db:seed -- <your company id>
//
// Your company id is the organization Better Auth made when you created your
// account. After you sign in to the deployed step 05 server, find it with:
//   npx wrangler d1 execute AUTH_DB --remote --command "SELECT id, name FROM organization"
//
// It's safe to run twice: every insert skips rows that already exist (matched
// by name, email or order number), so nothing is duplicated. It runs in one
// transaction, so it copies everything or nothing.
//
// This file runs in Node (24+ runs TypeScript directly), never in the Worker.
import { Pool } from "@neondatabase/serverless";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql.ts";

// Better Auth ids are letters and digits; this also keeps typos and SQL out.
const ORG_ID = /^[A-Za-z0-9]{8,64}$/;

async function main(): Promise<void> {
  const target = process.argv[2];
  if (!target || !ORG_ID.test(target)) {
    throw new Error(
      "Pass your company id: npm run db:seed -- <id>. Find it with:\n" +
        '  npx wrangler d1 execute AUTH_DB --remote --command "SELECT id, name FROM organization"',
    );
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Put your Neon branch's connection string in .dev.vars.");

  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    console.log(`Copying demo data into company ${target} on ${new URL(url).hostname}`);
    await client.query("BEGIN");

    for (const [label, sql] of SEED_STEPS) {
      const result = await client.query(sql, [target, DEMO_ORG]);
      console.log(`  ${label}: ${result.rowCount ?? 0} added`);
    }

    await client.query("COMMIT");
    console.log("Done.");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
