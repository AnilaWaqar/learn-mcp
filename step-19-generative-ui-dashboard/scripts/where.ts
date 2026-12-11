// Shows which tenant database holds a company's data, by counting its rows in
// every database: the shared one (DATABASE_URL) and each dedicated one
// (DATABASE_URL_DEDICATED_<name>). Run it for the deployed server with
//   node --env-file=.dev.vars.step-19 scripts/where.ts <company id>
// and for step-19-dev with
//   npm run db:where -- <company id>
//
// A shared-tier company should have rows only in the shared database, and a
// dedicated one only in its own. Rows in both mean data was written before
// the company moved, or the router sent a query to the wrong place.
//
// It only reads. It runs as the owner, which row-level security doesn't
// limit, so it can count any company's rows (the Worker's role can't).
// This file runs in Node (24+ runs TypeScript directly), never in the Worker.
import postgres from "postgres";

const ORG_ID = /^[A-Za-z0-9_]{3,64}$/;
const TABLES = ["orders", "customers", "products", "company_settings"] as const;

function databases(): [string, string][] {
  const found: [string, string][] = [];
  if (process.env.DATABASE_URL) found.push(["shared (DATABASE_URL)", process.env.DATABASE_URL]);
  for (const [name, url] of Object.entries(process.env)) {
    if (/^DATABASE_URL_DEDICATED_\w+$/.test(name) && url) found.push([`dedicated (${name})`, url]);
  }
  return found;
}

async function main(): Promise<void> {
  const orgId = process.argv[2];
  if (!orgId || !ORG_ID.test(orgId)) throw new Error("Pass a company id: scripts/where.ts <company id>");

  const targets = databases();
  if (targets.length === 0) throw new Error("No DATABASE_URL set. Use --env-file=.dev.vars or .dev.vars.step-19.");

  console.log(`Rows for company ${orgId}:`);
  for (const [label, url] of targets) {
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try {
      const counts: string[] = [];
      for (const table of TABLES) {
        // The table name is from the fixed list above, never from input.
        const [row] = await sql.unsafe<{ n: number }[]>(
          `SELECT count(*)::int AS n FROM ${table} WHERE org_id = $1`,
          [orgId],
        );
        counts.push(`${table} ${row?.n ?? 0}`);
      }
      console.log(`  ${label}, database ${new URL(url).pathname.slice(1)}: ${counts.join(", ")}`);
    } finally {
      await sql.end();
    }
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
