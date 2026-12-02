-- 0008: ROW-LEVEL SECURITY on every business table (book lessons 19.8, 19.9).
--
-- Until now, keeping companies apart depended on every query remembering
-- `WHERE org_id = ...`. One forgotten filter, and one company sees another's
-- orders. Row-level security (RLS) makes Postgres itself add that filter to
-- EVERY query on these tables, as a second guard behind the tools' own code.
--
-- How the company reaches Postgres: each tool call runs in a transaction that
-- starts with
--     SELECT set_config('app.tenant_id', <company from the verified token>, true)
-- (src/tenant.ts, forTenant). The `true` means "for this transaction only", so
-- when the transaction ends the setting is gone, and a pooled connection never
-- carries one company's setting into the next request.
--
-- The policies below compare each row's org_id with that setting:
--   USING       which rows a query may SEE (and so read, or try to change)
--   WITH CHECK  which rows a query may WRITE (insert or change to)
-- current_setting('app.tenant_id', true) is NULL (or '') when no company is
-- set, and `org_id = NULL` is never true: a query run without a company sees
-- nothing and can write nothing. It fails closed.
--
-- ENABLE turns RLS on. FORCE applies it even to the table's owner, so no role
-- that happens to own a table skips it by accident. (neondb_owner still skips
-- it, because it has BYPASSRLS: that's the role for migrations and seeding,
-- and the Worker never uses it. stockroom_app has NOBYPASSRLS.)
--
-- staging.flat_sales has no RLS: it's the shared demo spreadsheet, with no
-- org_id and no company's data in it.

ALTER TABLE public.categories  ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.categories  FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.products    ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.products    FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.customers   ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.customers   FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.orders      ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.orders      FORCE  ROW LEVEL SECURITY;
ALTER TABLE public.order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.order_items FORCE  ROW LEVEL SECURITY;

-- One policy per table, for the Worker's role only, for every kind of
-- statement (FOR ALL). The role's GRANTs (0007) still decide WHAT it may do
-- (read, or add orders); the policy decides WHICH company's rows.

CREATE POLICY tenant_isolation ON public.categories
  FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON public.products
  FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON public.customers
  FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON public.orders
  FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON public.order_items
  FOR ALL TO stockroom_app
  USING      (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
