-- 0015: sales reports as MCP tasks (step 14, the Tasks extension).
--
-- generate_sales_report can now cover 1 to 3 calendar years, starting at
-- `year`. A report of more than one year first counts its orders and waits
-- for the person who started it to confirm the size (the task's
-- input_required, answered with tasks/update), so a big job is never started
-- by surprise. And a report can now be cancelled (tasks/cancel), which
-- terminates its Workflow run.
--
-- Only additions and wider checks: every existing row is a one-year report
-- with a status that is still allowed, so nothing already saved changes.

-- How many calendar years the report covers, from `year` on. Existing rows
-- (and start_sales_report's) are one-year reports.
ALTER TABLE public.sales_reports
  ADD COLUMN years integer NOT NULL DEFAULT 1 CHECK (years BETWEEN 1 AND 3),
  -- The orders the run counted before reading them: the size the user is
  -- asked to confirm, and the "page 2 of 4" in the progress line.
  ADD COLUMN planned_orders integer CHECK (planned_orders >= 0),
  ADD CONSTRAINT sales_reports_last_year_check CHECK (year + years - 1 <= 2100);

-- Two new statuses: awaiting_confirmation (the run waits for the starter to
-- confirm a report of more than one year) and cancelled (the user declined,
-- or someone cancelled the task, or the starter lost the right while it
-- waited). The constraint names are the ones Postgres gave 0014's checks.
ALTER TABLE public.sales_reports DROP CONSTRAINT sales_reports_status_check;
ALTER TABLE public.sales_reports ADD CONSTRAINT sales_reports_status_check
  CHECK (status IN ('building', 'waiting_for_year_end', 'awaiting_confirmation', 'awaiting_approval',
                    'published', 'refused', 'expired', 'failed', 'cancelled'));

-- A cancelled report says why, like a refused, expired or failed one.
ALTER TABLE public.sales_reports DROP CONSTRAINT sales_reports_check3;
ALTER TABLE public.sales_reports ADD CONSTRAINT sales_reports_reason_check
  CHECK ((status IN ('refused', 'expired', 'failed', 'cancelled')) = (refused_reason IS NOT NULL));

COMMENT ON COLUMN public.sales_reports.years IS 'How many calendar years the report covers, from year on (1 to 3). More than one needs the starter''s confirmation first.';
COMMENT ON COLUMN public.sales_reports.planned_orders IS 'The orders counted before the run read them: the size the starter confirms, and the progress shown while it reads.';
COMMENT ON COLUMN public.sales_reports.status IS 'building, waiting_for_year_end, awaiting_confirmation, awaiting_approval, published, refused (someone lost the right), expired (no answer in time), failed (a step kept failing) or cancelled (declined or cancelled).';
COMMENT ON COLUMN public.sales_reports.refused_reason IS 'Why the report was refused, expired, failed or cancelled; set only for those statuses.';
