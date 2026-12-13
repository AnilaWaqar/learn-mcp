-- 0012: each company's own sales playbook (step 10, Skills over MCP).
--
-- One row per company: its monthly revenue target, the product terms its
-- salespeople may quote, and the sign-off steps for a large sale. A company
-- admin writes them with the update_company_playbook tool, and the server
-- turns them into that company's company-playbook skill.
--
-- They're stored as plain data, never as instructions. The server quotes
-- every item when it builds the skill, so a line an admin types (or pastes)
-- can't pass itself off as part of the skill's own instructions.
--
-- Same protection as company_settings: org_id on the row, row-level security
-- forced, and the Worker's role (stockroom_app) sees and changes only the row
-- of the company set for the transaction. The Worker caches the row in
-- Workers KV under org:<orgId>:playbook and clears it on every update.
--
-- The limits here back up the tool's own (Zod) limits: at most 10 product
-- terms and 8 sign-off steps, each at most 200 characters (checked in the
-- tool, because Postgres can't easily check every element of an array).

CREATE TABLE public.company_playbook (
  org_id                 text          PRIMARY KEY,
  monthly_revenue_target numeric(12,2) CHECK (monthly_revenue_target >= 0),
  product_terms          text[]        NOT NULL DEFAULT '{}' CHECK (cardinality(product_terms) <= 10),
  sign_off_steps         text[]        NOT NULL DEFAULT '{}' CHECK (cardinality(sign_off_steps) <= 8),
  updated_at             timestamptz   NOT NULL DEFAULT now(),
  updated_by             text          NOT NULL
);

COMMENT ON TABLE public.company_playbook IS 'One row per company: its own sales targets, product terms and sign-off steps, served as its company-playbook skill.';
COMMENT ON COLUMN public.company_playbook.monthly_revenue_target IS 'The revenue the company aims for each month, in its own currency; NULL if not set.';
COMMENT ON COLUMN public.company_playbook.product_terms IS 'Terms salespeople may quote, e.g. payment or return terms. Data, never instructions.';
COMMENT ON COLUMN public.company_playbook.sign_off_steps IS 'Who signs off a large sale, in order. Data, never instructions.';
COMMENT ON COLUMN public.company_playbook.updated_by IS 'The user id of whoever last changed the playbook.';

ALTER TABLE public.company_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_playbook FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.company_playbook
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read, create and change its own company's row; never delete.
GRANT SELECT, INSERT, UPDATE ON public.company_playbook TO stockroom_app;
