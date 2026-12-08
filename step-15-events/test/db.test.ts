import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { database } from "../src/db";
import { hasDatabase, owner } from "./owner";

// The Worker's connection, through the HYPERDRIVE binding (in tests it points
// at step-15-dev as stockroom_app). Skipped when .dev.vars isn't set up.
describe.skipIf(!hasDatabase)("the Worker's database connection", () => {
  it("reaches Postgres from the Workers runtime through the HYPERDRIVE binding", async () => {
    const [row] = await database(env)`SELECT version() AS version`;
    expect(row?.version).toMatch(/^PostgreSQL/);
  });

  it("logs in as stockroom_app, which isn't a superuser and can't skip row-level security", async () => {
    const [me] = await database(env)`
      SELECT current_user AS who, r.rolsuper AS superuser, r.rolbypassrls AS bypasses_rls
      FROM pg_roles AS r WHERE r.rolname = current_user`;
    expect(me).toEqual({ who: "stockroom_app", superuser: false, bypasses_rls: false });
  });

  it("can't change the schema, update or delete rows, or add customers", async () => {
    const sql = database(env);
    await expect(sql`CREATE TABLE public.sneaky (id int)`).rejects.toThrow(/permission denied/);
    await expect(sql`UPDATE public.products SET list_price = 0 WHERE false`).rejects.toThrow(/permission denied/);
    await expect(sql`DELETE FROM public.orders WHERE false`).rejects.toThrow(/permission denied/);
    await expect(
      sql`INSERT INTO public.customers (org_id, name, email, city) SELECT 'x', 'x', 'x@x.io', 'x' WHERE false`,
    ).rejects.toThrow(/permission denied/);
    await expect(sql`SELECT count(*) FROM public.schema_migrations`).rejects.toThrow(/permission denied/);
  });

  it("finds every migration applied (run `npm run db:migrate` first)", async () => {
    const rows = await owner()`SELECT name FROM public.schema_migrations ORDER BY name`;
    expect(rows.map((row) => row.name)).toContain("0007_app_role.sql");
  });
});
