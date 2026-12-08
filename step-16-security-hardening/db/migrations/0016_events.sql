-- 0016: business events (step 15, the MCP Events extension).
--
-- 1. company_settings.monthly_sales_target: the monthly sales total that
--    fires sales.threshold_reached. Empty (NULL) means the event is off for
--    that company. It is separate from sales_threshold, which means "one
--    order this big is a large sale".
--
-- 2. event_outbox: the transactional outbox. createOrder writes an event row
--    in the SAME transaction as the order it describes, so:
--    - a rolled-back order never leaves an event behind;
--    - a committed order always has its event, even if publishing it to the
--      queue fails afterwards (an hourly sweep finds it).
--    The queue consumer delivers each row to webhook subscribers and sets
--    published_at. events/poll and list_recent_events read the rows directly.
--
-- org_seq is the company's own event number (1, 2, 3, ...): the cursor a
-- client keeps. It counts per company, not across the whole table, so a
-- cursor reveals nothing about how busy other companies are. createOrder
-- holds the company's order lock while it picks the next number, so two
-- events in one company never get the same number, and a lower number is
-- never committed after a higher one (a poll can't skip an event).
--
-- event_id is stable for one real-world event (order.created:SO-1042,
-- sales.threshold_reached:2026-12:5000). The unique key (org_id, event_id)
-- makes writing an event idempotent, and keeps the threshold event to one per
-- month and target.
--
-- Same protection as every business table: org_id on every row, row-level
-- security forced, and the Worker's role (stockroom_app) sees and changes
-- only the rows of the company set for the transaction.

ALTER TABLE public.company_settings
  ADD COLUMN monthly_sales_target numeric(14,2) CHECK (monthly_sales_target IS NULL OR monthly_sales_target > 0);

COMMENT ON COLUMN public.company_settings.monthly_sales_target IS
  'The monthly sales total that fires the sales.threshold_reached event once per month; NULL means the event is off.';

CREATE TABLE public.event_outbox (
  org_id       text        NOT NULL,
  org_seq      bigint      NOT NULL CHECK (org_seq >= 1),
  event_id     text        NOT NULL CHECK (length(event_id) BETWEEN 1 AND 200),
  name         text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  data         jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object' AND pg_column_size(data) <= 4096),
  occurred_at  timestamptz NOT NULL DEFAULT now(),
  -- Who caused it, for the logs: the user id and MCP request id, or the
  -- import's. Never sent in an event.
  caused_by    text,
  request_id   text,
  -- Delivery bookkeeping (the queue consumer). A consumer claims a row until
  -- claimed_until, so two consumers never deliver the same row at once; a
  -- consumer that dies mid-delivery loses the claim when it runs out.
  claimed_until timestamptz,
  published_at  timestamptz,
  attempts      integer     NOT NULL DEFAULT 0,
  PRIMARY KEY (org_id, org_seq),
  UNIQUE (org_id, event_id)
);

-- events/poll and list_recent_events: one company's events after a cursor,
-- optionally of one type.
CREATE INDEX event_outbox_by_name ON public.event_outbox (org_id, name, org_seq);
-- The consumer and the sweep: one company's undelivered rows.
CREATE INDEX event_outbox_unpublished ON public.event_outbox (org_id, org_seq) WHERE published_at IS NULL;

COMMENT ON TABLE public.event_outbox IS
  'One row per business event (order.created, sales.threshold_reached), written in the same transaction as the change that caused it, then delivered through a queue.';
COMMENT ON COLUMN public.event_outbox.org_seq IS 'The company''s own event number, used as the cursor; counts 1, 2, 3 per company.';
COMMENT ON COLUMN public.event_outbox.event_id IS 'Stable id of the real-world event, so a copy can be recognised (deduplication).';
COMMENT ON COLUMN public.event_outbox.data IS 'The event payload, small and without personal data; it matches the event''s payloadSchema.';
COMMENT ON COLUMN public.event_outbox.claimed_until IS 'A consumer delivering this row holds it until this time.';
COMMENT ON COLUMN public.event_outbox.published_at IS 'When delivery to every webhook subscriber finished (or was given up on); NULL means not yet.';

ALTER TABLE public.event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.event_outbox FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.event_outbox
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Write its own company's events and update their delivery columns; never
-- delete them (they are the history poll and list_recent_events read).
GRANT SELECT, INSERT ON public.event_outbox TO stockroom_app;
GRANT UPDATE (claimed_until, published_at, attempts) ON public.event_outbox TO stockroom_app;
