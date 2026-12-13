// Copies the demo company's sales data ('org_demo', loaded by migration 0005)
// into a real company, so the tools have data to show when you sign in:
//   npm run db:seed -- <your company id>
//
// Your company id is the organization Better Auth made when you created your
// account. After you sign in to the deployed server, find it with (--env production for production):
//   npx wrangler d1 execute AUTH_DB --remote --env production --command "SELECT id, name FROM organization"
//
// It runs as the owner (DATABASE_URL): the Worker's own role, stockroom_app,
// can't add categories, products or customers.
//
// It's safe to run twice: every insert skips rows that already exist (matched
// by name, email or order number), so nothing is duplicated. It runs in one
// transaction, so it copies everything or nothing.
//
// This file runs in Node (24+ runs TypeScript directly), never in the Worker.
import postgres from "postgres";
import { DEMO_ORG, SEED_STEPS } from "../src/seed-sql.ts";

// Better Auth ids are letters and digits; this also keeps typos and SQL out.
const ORG_ID = /^[A-Za-z0-9]{8,64}$/;

async function main(): Promise<void> {
  const target = process.argv[2];
  if (!target || !ORG_ID.test(target)) {
    throw new Error(
      "Pass your company id: npm run db:seed -- <id>. Find it with:\n" +
        '  npx wrangler d1 execute AUTH_DB --remote --env production --command "SELECT id, name FROM organization"',
    );
  }
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Put your Neon branch's connection string in .dev.vars.");

  const sql = postgres(url, { max: 1 });
  try {
    console.log(`Copying demo data into company ${target} on ${new URL(url).hostname}`);
    // One transaction: everything is copied, or nothing is.
    await sql.begin(async (tx) => {
      for (const [label, statement] of SEED_STEPS) {
        // Our own fixed SQL, with the two company ids passed as $1 and $2.
        const result = await tx.unsafe(statement, [target, DEMO_ORG]);
        console.log(`  ${label}: ${result.count} added`);
      }
    });
    console.log("Done.");
  } finally {
    await sql.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
