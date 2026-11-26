import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { database } from "../src/db";

// These talk to your Neon dev branch (DATABASE_URL from .dev.vars) and are
// skipped when it isn't set.
describe.skipIf(!env.DATABASE_URL)("the Neon connection", () => {
  it("reaches Postgres from the Workers runtime", async () => {
    const sql = database(env);
    const [row] = await sql`SELECT current_database() AS db, version() AS version`;
    expect(row?.version).toMatch(/^PostgreSQL/);
  });

  it("finds the migrations table (run `npm run db:migrate` first)", async () => {
    const sql = database(env);
    const [row] = await sql`SELECT to_regclass('public.schema_migrations') AS name`;
    expect(row?.name).toBe("schema_migrations");
  });
});

describe("without a connection string", () => {
  it("says how to set DATABASE_URL instead of failing obscurely", () => {
    expect(() => database({ ...env, DATABASE_URL: "" } as Env)).toThrow(/wrangler secret put DATABASE_URL/);
  });
});
