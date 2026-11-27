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
import { readFile } from "node:fs/promises";
import postgres from "postgres";

// Print a DATE exactly as Postgres stores it ("2025-12-23"). By default the
// driver turns it into a JavaScript time at local midnight, which prints in
// UTC and can look like the day before.
const DATE_TYPE_ID = 1082;
const keepDatesAsText = {
  date: { to: DATE_TYPE_ID, from: [DATE_TYPE_ID], serialize: (value: string) => value, parse: (value: string) => value },
};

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
  const db = postgres(url, { max: 1, types: keepDatesAsText, onnotice: () => {} });
  // reserve() keeps one connection for the whole file, so a BEGIN in one
  // statement and the ROLLBACK a few statements later happen on the same one.
  const conn = await db.reserve();
  try {
    for (const { heading, sql } of statements) {
      if (heading.length > 0) console.log(`\n${heading.map((line) => `  ${line}`).join("\n")}`);
      console.log(`> ${sql.trim().replace(/\s+/g, " ").slice(0, 160)}`);
      try {
        // Our own reviewed .sql files only: unsafe() runs the text as written.
        const result = await conn.unsafe(sql);
        if (result.length > 0) console.table([...result]);
        else console.log(`  (${result.command} ${result.count ?? 0})`);
      } catch (error) {
        console.log(`  ERROR: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  } finally {
    // Never leave a demo transaction open on the shared connection.
    await conn.unsafe("ROLLBACK").catch(() => {});
    conn.release();
    await db.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
