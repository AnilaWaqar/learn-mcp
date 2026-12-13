-- 0014: year-end sales reports (step 13, Cloudflare Workflows).
--
-- start_sales_report records one row here, then starts a Workflow run whose
-- instance id is the row's report_id. The Workflow reads the year's orders in
-- pages, computes the totals, saves them in `report`, waits for an admin's
-- approval and then publishes. get_report_status and approve_report read this
-- row FIRST, through row-level security, so a report id from another company
-- is never found and its Workflow run is never touched.
--
-- Every write the Workflow makes is safe to repeat (a step can run again after
-- a crash): each UPDATE moves the row only from the status it expects, so a
-- second run of the same step changes nothing.
--
-- Same protection as every business table: org_id on every row, row-level
-- security forced, and the Worker's role (stockroom_app) sees and changes only
-- the rows of the company set for the transaction.

CREATE TABLE public.sales_reports (
  org_id         text        NOT NULL,
  report_id      uuid        NOT NULL,
  requested_by   text        NOT NULL,
  request_id     text        NOT NULL,
  year           integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  status         text        NOT NULL DEFAULT 'building'
                             CHECK (status IN ('building', 'waiting_for_year_end', 'awaiting_approval',
                                               'published', 'refused', 'expired', 'failed')),
  current_step   text        NOT NULL DEFAULT 'starting' CHECK (length(current_step) <= 100),
  report         jsonb,
  approved_by    text,
  approved_at    timestamptz,
  published_at   timestamptz,
  refused_reason text        CHECK (length(refused_reason) <= 300),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  -- A report waiting for approval or published has its totals saved.
  CHECK (status NOT IN ('awaiting_approval', 'published') OR report IS NOT NULL),
  -- A published report says who approved it and when.
  CHECK ((status = 'published') = (published_at IS NOT NULL)),
  CHECK (status <> 'published' OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)),
  -- A refused, expired or failed report says why; the others don't.
  CHECK ((status IN ('refused', 'expired', 'failed')) = (refused_reason IS NOT NULL))
);

-- start_sales_report looks for a report of the same year that is still going.
CREATE INDEX sales_reports_by_year ON public.sales_reports (org_id, year, created_at DESC);

COMMENT ON TABLE public.sales_reports IS 'One row per year-end sales report: who asked for it, where its Workflow run has got to, the saved totals, and who approved and published it.';
COMMENT ON COLUMN public.sales_reports.report_id IS 'The report''s id, which is also the id of its Cloudflare Workflow run.';
COMMENT ON COLUMN public.sales_reports.requested_by IS 'The user id of whoever started the report. Their membership is re-checked before the report is published.';
COMMENT ON COLUMN public.sales_reports.request_id IS 'The id of the MCP request that started the report, for the logs.';
COMMENT ON COLUMN public.sales_reports.year IS 'The calendar year the report covers (1 January to 31 December).';
COMMENT ON COLUMN public.sales_reports.status IS 'building, waiting_for_year_end, awaiting_approval, published, refused (someone lost the right), expired (no approval in time) or failed (a step kept failing).';
COMMENT ON COLUMN public.sales_reports.current_step IS 'The Workflow step the run is on or last finished, in words, for get_report_status.';
COMMENT ON COLUMN public.sales_reports.report IS 'The finished totals: the year, by month, top products and top customers. Null until the save step runs.';
COMMENT ON COLUMN public.sales_reports.approved_by IS 'The user id of the admin whose approval published the report.';
COMMENT ON COLUMN public.sales_reports.refused_reason IS 'Why the report was refused, expired or failed; set only for those statuses.';

ALTER TABLE public.sales_reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sales_reports FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.sales_reports
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read, record and update its own company's reports; never delete them.
GRANT SELECT, INSERT, UPDATE ON public.sales_reports TO stockroom_app;
