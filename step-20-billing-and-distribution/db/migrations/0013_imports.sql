-- 0013: bulk order imports (step 12, Cloudflare Queues).
--
-- bulk_import_orders records one row in imports, then puts the CSV's rows on
-- a queue in batches. The Worker's queue consumer writes each row as an order
-- and records what happened to it in import_rows. get_import_status reads
-- both tables back.
--
-- import_rows' primary key (org_id, import_id, row_number) is what makes the
-- consumer idempotent. Queues deliver a message AT LEAST once, so the same
-- batch can arrive twice. Each row's order and its import_rows row are
-- written in one transaction, and a row that already has an import_rows row
-- is skipped, so a redelivered message never creates a duplicate order.
--
-- Same protection as every business table: org_id on every row, row-level
-- security forced, and the Worker's role (stockroom_app) sees and changes
-- only the rows of the company set for the transaction.

CREATE TABLE public.imports (
  org_id         text        NOT NULL,
  import_id      uuid        NOT NULL,
  user_id        text        NOT NULL,
  request_id     text        NOT NULL,
  status         text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'finished', 'refused')),
  total_rows     integer     NOT NULL CHECK (total_rows BETWEEN 1 AND 500),
  refused_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id),
  CHECK ((status = 'refused') = (refused_reason IS NOT NULL))
);

CREATE TABLE public.import_rows (
  org_id     text    NOT NULL,
  import_id  uuid    NOT NULL,
  row_number integer NOT NULL CHECK (row_number >= 1),
  status     text    NOT NULL CHECK (status IN ('done', 'failed')),
  order_id   text,
  reason     text    CHECK (length(reason) <= 300),
  PRIMARY KEY (org_id, import_id, row_number),
  FOREIGN KEY (org_id, import_id) REFERENCES public.imports (org_id, import_id) ON DELETE CASCADE,
  -- A done row names the order it created; a failed row says why.
  CHECK ((status = 'done' AND order_id IS NOT NULL AND reason IS NULL)
      OR (status = 'failed' AND order_id IS NULL AND reason IS NOT NULL))
);

-- get_import_status lists the failed rows of one import.
CREATE INDEX import_rows_failed ON public.import_rows (org_id, import_id, row_number) WHERE status = 'failed';

COMMENT ON TABLE public.imports IS 'One row per bulk order import: who started it, how many rows, and whether it has finished or was refused.';
COMMENT ON COLUMN public.imports.user_id IS 'The user id of whoever started the import. Their membership and role are re-checked before every batch is written.';
COMMENT ON COLUMN public.imports.request_id IS 'The id of the MCP request that started the import, for the logs.';
COMMENT ON COLUMN public.imports.status IS 'queued, running, finished (every row done or failed) or refused (the user lost the right to import mid-run).';
COMMENT ON COLUMN public.imports.refused_reason IS 'Why the rest of the import was refused; set only when status is refused.';
COMMENT ON TABLE public.import_rows IS 'What happened to each row of an import: done (with the order it created) or failed (with a reason). The key makes a retried queue message safe.';
COMMENT ON COLUMN public.import_rows.row_number IS 'The row''s number in the CSV, counting the first data row (after the header) as 1.';
COMMENT ON COLUMN public.import_rows.order_id IS 'The order the row created, e.g. SO-1201; set only for done rows.';
COMMENT ON COLUMN public.import_rows.reason IS 'Why the row failed, in words the user can act on; set only for failed rows.';

ALTER TABLE public.imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.imports FORCE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.import_rows FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.imports
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON public.import_rows
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Read, record and update its own company's imports; never delete them.
GRANT SELECT, INSERT, UPDATE ON public.imports TO stockroom_app;
GRANT SELECT, INSERT ON public.import_rows TO stockroom_app;
