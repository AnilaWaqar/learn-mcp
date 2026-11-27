// Applies the numbered SQL files in db/migrations/ to the Neon database in
// DATABASE_URL, in order, each one exactly once. Run it with
//   npm run db:migrate
// which reads DATABASE_URL from .dev.vars (your dev branch).
//
// How it stays safe:
// - Files are named 0001_name.sql, 0002_name.sql, ... and run in that order.
// - Each file runs in its own transaction, so it either applies completely or
//   not at all. A failed file leaves the database as it was.
// - Each applied file is recorded in public.schema_migrations with a checksum
//   of its contents. It never runs again, and if someone edits it after it ran,
//   the runner stops instead of silently ignoring the change: write a new
//   migration instead.
// - Two runs at once can't both apply the same file. Neon's pooled connection
//   string hands each transaction to whichever server connection is free, so a
//   lock held for a whole session isn't reliable. Instead each transaction takes
//   pg_advisory_xact_lock (released at COMMIT) and then re-checks whether its
//   file was already applied.
//
// This file runs in Node (24+ runs TypeScript directly), never in the Worker.
import { Pool, type PoolClient } from "@neondatabase/serverless";
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";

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

async function appliedChecksum(client: PoolClient, name: string): Promise<string | undefined> {
  const { rows } = await client.query<{ checksum: string }>(
    "SELECT checksum FROM public.schema_migrations WHERE name = $1",
    [name],
  );
  return rows[0]?.checksum;
}

async function applyOne(client: PoolClient, name: string): Promise<"applied" | "skipped"> {
  const sql = await readFile(new URL(name, MIGRATIONS_DIR), "utf8");
  const sum = checksum(sql);

  await client.query("BEGIN");
  try {
    await client.query("SELECT pg_advisory_xact_lock($1)", [LOCK_ID]);
    // Checked again under the lock: another run may have applied it meanwhile.
    const existing = await appliedChecksum(client, name);
    if (existing !== undefined) {
      await client.query("ROLLBACK");
      if (existing !== sum) {
        throw new Error(
          `${name} was changed after it was applied. Never edit an applied migration: ` +
            "undo your edit and write a new numbered migration with the change.",
        );
      }
      return "skipped";
    }
    await client.query(sql);
    await client.query("INSERT INTO public.schema_migrations (name, checksum) VALUES ($1, $2)", [name, sum]);
    await client.query("COMMIT");
    return "applied";
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  }
}

async function main(): Promise<void> {
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is not set. Put your Neon branch's connection string in .dev.vars.");
  }

  const pool = new Pool({ connectionString: url });
  const client = await pool.connect();
  try {
    const { rows } = await client.query<{ db: string; who: string }>("SELECT current_database() AS db, current_user AS who");
    console.log(`Connected to database "${rows[0]?.db}" as "${rows[0]?.who}" on ${new URL(url).hostname}`);

    // The table that remembers what ran. IF NOT EXISTS makes this safe to repeat.
    await client.query(`
      CREATE TABLE IF NOT EXISTS public.schema_migrations (
        name       text        PRIMARY KEY,
        checksum   text        NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      )`);

    const files = await migrationFiles();
    const known = new Set(files);
    const { rows: done } = await client.query<{ name: string }>("SELECT name FROM public.schema_migrations ORDER BY name");
    for (const { name } of done) {
      if (!known.has(name)) console.warn(`! ${name} is recorded as applied but its file is missing from db/migrations/`);
    }

    let applied = 0;
    for (const name of files) {
      const result = await applyOne(client, name);
      console.log(`${result === "applied" ? "+ applied" : "  already applied"}  ${name}`);
      if (result === "applied") applied++;
    }
    console.log(files.length === 0 ? "No migration files yet." : `Done: ${applied} applied, ${files.length - applied} already applied.`);
  } finally {
    client.release();
    await pool.end();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
