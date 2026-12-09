// Applies the numbered SQL files in db/migrations/ to the Neon databases, in
// order, each one exactly once per database. Run it with
//   npm run db:migrate                                           shared database, step-18-dev
//   npm run db:migrate:all                                       EVERY tenant database, step-18-dev
//   node --env-file=.dev.vars.step-18 scripts/migrate.ts --all   every tenant database, step-18
// It connects as the owner role, the only role allowed to change tables.
//
// Every tenant database (TENANCY.md) gets the same migrations: the shared one
// in DATABASE_URL and each dedicated one in DATABASE_URL_DEDICATED_<name>.
// With --all it migrates them one after another and stops at the first
// failure, so no database is left ahead of the code.
//
// How it stays safe:
// - Files are named 0001_name.sql, 0002_name.sql, ... and run in that order.
// - Each file runs in its own transaction, so it either applies completely or
//   not at all. A failed file leaves the database as it was.
// - Each applied file is recorded in public.schema_migrations with a checksum
//   of its contents. It never runs again, and if someone edits it after it ran,
//   the runner stops instead of silently ignoring the change: write a new
//   migration instead.
// - Two runs at once can't both apply the same file. Each transaction takes
//   pg_advisory_xact_lock (released at COMMIT) and then re-checks whether its
//   file was already applied. A transaction-level lock also works through a
//   pooled connection, where a session-level lock wouldn't.
//
// This file runs in Node (24+ runs TypeScript directly), never in the Worker.
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import postgres from "postgres";

const MIGRATIONS_DIR = new URL("../db/migrations/", import.meta.url);
const FILE_NAME = /^\d{4}_[a-z0-9_]+\.sql$/;
// Any fixed number works; every run uses the same one, so runs wait for each other.
const LOCK_ID = 5_050_505;

function checksum(sql: string): string {
  // Ignore Windows/Unix line-ending differences, so a checkout on another OS
  // doesn't look like an edited migration.
  return createHash("sha256").update(sql.replace(/\r\n/g, "\n")).digest("hex");
}

async function migrationFiles(): Promise<string[]> {
  const names = (await readdir(MIGRATIONS_DIR)).filter((name) => name.endsWith(".sql")).sort();
  const misnamed = names.filter((name) => !FILE_NAME.test(name));
  if (misnamed.length > 0) {
    throw new Error(`Migration files must be named like 0001_create_tables.sql. Rename: ${misnamed.join(", ")}`);
  }
  return names;
}

async function applyOne(sql: postgres.Sql, name: string): Promise<"applied" | "skipped"> {
  const text = await readFile(new URL(name, MIGRATIONS_DIR), "utf8");
  const sum = checksum(text);

  // sql.begin runs the callback in one transaction: COMMIT if it returns,
  // ROLLBACK if it throws.
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(${LOCK_ID})`;
    // Checked again under the lock: another run may have applied it meanwhile.
    const [existing] = await tx<{ checksum: string }[]>`
      SELECT checksum FROM public.schema_migrations WHERE name = ${name}`;
    if (existing) {
      if (existing.checksum !== sum) {
        throw new Error(
          `${name} was changed after it was applied. Never edit an applied migration: ` +
            "undo your edit and write a new numbered migration with the change.",
        );
      }
      return "skipped" as const;
    }
    // unsafe() runs the whole file as plain SQL, several statements at once.
    // It's our own reviewed migration file, never input from a user or model.
    await tx.unsafe(text);
    await tx`INSERT INTO public.schema_migrations (name, checksum) VALUES (${name}, ${sum})`;
    return "applied" as const;
  });
}

// Every tenant database's owner connection string, shared first.
function tenantDatabases(all: boolean): [name: string, url: string][] {
  const shared = process.env.DATABASE_URL;
  if (!shared) {
    throw new Error("DATABASE_URL is not set. Put the owner's Neon connection string in .dev.vars.");
  }
  const found: [string, string][] = [["DATABASE_URL", shared]];
  if (all) {
    for (const [name, url] of Object.entries(process.env).sort(([a], [b]) => a.localeCompare(b))) {
      if (/^DATABASE_URL_DEDICATED_[A-Z0-9_]+$/.test(name) && url) found.push([name, url]);
    }
  }
  return found;
}

async function migrate(url: string): Promise<void> {
  // One connection, quietly: Postgres prints a NOTICE for "already exists".
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    const [who] = await sql`SELECT current_database() AS db, current_user AS who`;
    console.log(`Connected to database "${who?.db}" as "${who?.who}" on ${new URL(url).hostname}`);

    // The table that remembers what ran. IF NOT EXISTS makes this safe to repeat.
    await sql`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        name       text        PRIMARY KEY,
        checksum   text        NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`;

    const files = await migrationFiles();
    const known = new Set(files);
    const done = await sql<{ name: string }[]>`SELECT name FROM public.schema_migrations ORDER BY name`;
    for (const { name } of done) {
      if (!known.has(name)) console.warn(`! ${name} is recorded as applied but its file is missing from db/migrations/`);
    }

    let applied = 0;
    for (const name of files) {
      const result = await applyOne(sql, name);
      console.log(`${result === "applied" ? "+ applied" : "  already applied"}  ${name}`);
      if (result === "applied") applied++;
    }
    console.log(files.length === 0 ? "No migration files yet." : `Done: ${applied} applied, ${files.length - applied} already applied.`);
  } finally {
    await sql.end();
  }
}

async function main(): Promise<void> {
  const databases = tenantDatabases(process.argv.includes("--all"));
  for (const [name, url] of databases) {
    console.log(`
== ${name}`);
    await migrate(url);
  }
  if (databases.length > 1) console.log(`
All ${databases.length} tenant databases are up to date.`);
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
