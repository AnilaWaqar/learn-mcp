-- 0009: each company's own settings (book lesson 19.11).
--
-- One row per company: the currency its amounts are in, the month its fiscal
-- year starts, and the order value it calls a "large" sale. They're data, not
-- code: every company runs the same code and reads its own row.
--
-- Same protection as the business tables: org_id on the row, row-level
-- security forced, and the Worker's role (stockroom_app) sees and changes only
-- the row of the company set for the transaction. The Worker caches the row in
-- Workers KV under org:<orgId>:settings and clears it on every update.

CREATE TABLE public.company_settings (
  org_id                  text          PRIMARY KEY,
  currency                text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  fiscal_year_start_month smallint      NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  sales_threshold         numeric(12,2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  updated_by              text          NOT NULL
);

COMMENT ON TABLE public.company_settings IS 'One row per company: its own currency, fiscal year start and large-sale threshold.';
COMMENT ON COLUMN public.company_settings.currency IS 'ISO 4217 code of the currency the company''s amounts are in, e.g. USD.';
COMMENT ON COLUMN public.company_settings.fiscal_year_start_month IS 'Month the fiscal year starts: 1 = January, 7 = July.';
COMMENT ON COLUMN public.company_settings.sales_threshold IS 'An order at or above this value counts as a large sale.';
COMMENT ON COLUMN public.company_settings.updated_by IS 'The user id of whoever last changed the settings.';

ALTER TABLE public.company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_settings FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.company_settings
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read, create and change its own company's row; never delete.
GRANT SELECT, INSERT, UPDATE ON public.company_settings TO stockroom_app;

-- The demo company's settings, which `npm run db:seed` copies with its sales.
INSERT INTO public.company_settings (org_id, currency, fiscal_year_start_month, sales_threshold, updated_by)
VALUES ('org_demo', 'USD', 1, 1000.00, 'migration')
ON CONFLICT (org_id) DO NOTHING;
