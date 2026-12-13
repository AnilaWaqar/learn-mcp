-- 0007: a least-privilege role for the Worker.
--
-- Until now the server connected as neondb_owner, the role that owns every
-- table. On Neon that role is a member of neon_superuser and has BYPASSRLS,
-- so it would skip every row-level security policy (step 06 adds them in
-- 0008). It can also change or drop any table.
--
-- The Worker now connects as stockroom_app instead:
--   - it can read the five business tables and the demo spreadsheet,
--   - it can add orders and order lines (the create_order tool),
--   - it can't update or delete rows, change the schema, create roles, or
--     skip row-level security (NOBYPASSRLS),
--   - it can't read schema_migrations.
-- neondb_owner keeps running migrations and the seed script.
--
-- The role is created WITHOUT a password (NOLOGIN), so no secret is ever in a
-- migration or in git. `npm run db:app-role` gives it LOGIN and a password from
-- .dev.vars. It's created with SQL on purpose: roles made in the Neon console
-- join neon_superuser and get BYPASSRLS; roles made with SQL don't.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
  END IF;
END
$$;

GRANT USAGE ON SCHEMA public TO stockroom_app;
GRANT SELECT ON public.categories, public.products, public.customers, public.orders, public.order_items
  TO stockroom_app;
-- create_order writes these two tables, inside one transaction.
GRANT INSERT ON public.orders, public.order_items TO stockroom_app;

-- compare_designs reads the original spreadsheet. It's the shared demo
-- import, not any company's data, so it has no org_id.
GRANT USAGE ON SCHEMA staging TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;
