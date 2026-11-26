// Runs a .sql file against the Neon branch in DATABASE_URL and prints each
// statement's result, so you can predict a query's answer, then run it:
//   npm run db:query -- db/queries/flat_sales_anomalies.sql
//
// Statements are separated by a semicolon at the end of a line. The comment
// lines just above a statement are printed as its heading. Everything runs on
// one connection, in order, so BEGIN ... ROLLBACK blocks work: the anomaly
// demos change data inside a transaction and then undo it. A failing
// statement prints its error and the run carries on, because some demos fail
// on purpose.
//
// This file runs in Node (24+ runs TypeScript directly), never in the Worker.
import { Pool, types } from "@neondatabase/serverless";
import { readFile } from "node:fs/promises";

// Print a DATE exactly as Postgres stores it ("2025-12-23"). By default the
// driver turns it into a JavaScript time at local midnight, which prints in
// UTC and can look like the day before.
const DATE_TYPE_ID = 1082;
types.setTypeParser(DATE_TYPE_ID, (value) => value);

interface Statement {
  heading: string[];
  sql: string;
}

function splitStatements(text: string): Statement[] {
  const statements: Statement[] = [];
  let heading: string[] = [];
  let body: string[] = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = line.trim();
    if (body.length === 0 && trimmed.startsWith("--")) {
      heading.push(trimmed.replace(/^--\s?/, ""));
      continue;
    }
    if (body.length === 0 && trimmed === "") {
      if (heading.length > 0) heading.push("");
      continue;
    }
    body.push(line);
    if (trimmed.endsWith(";")) {
      statements.push({ heading: heading.filter((h, i, all) => h !== "" || i < all.length - 1), sql: body.join("\n") });
      heading = [];
      body = [];
    }
  }
  if (body.join("").trim() !== "") statements.push({ heading, sql: body.join("\n") });
  return statements;
}

async function main(): Promise<void> {
  const file = process.argv[2];
  if (!file) throw new Error("Pass a .sql file: npm run db:query -- db/queries/<file>.sql");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set. Put your Neon branch's connection string in .dev.vars.");

  const statements = splitStatements(await readFile(file, "utf8"));
  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    for (const { heading, sql } of statements) {
      if (heading.length > 0) console.log(`\n${heading.map((line) => `  ${line}`).join("\n")}`);
      console.log(`> ${sql.trim().replace(/\s+/g, " ").slice(0, 160)}`);
      try {
        const result = await client.query(sql);
        if (result.rows.length > 0) console.table(result.rows);
        else console.log(`  (${result.command} ${result.rowCount ?? 0})`);
      } catch (error) {
        console.log(`  ERROR: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    // Never leave a demo transaction open on the shared connection.
    await client.query("ROLLBACK").catch(() => {});
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
