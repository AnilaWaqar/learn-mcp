-- 0018: plans and payment (step 20, BILLING.md).
--
-- Three tables, each carrying org_id and kept apart by forced row-level
-- security, like every business table:
--
--   company_plans      the company's plan: the source of truth. A company
--                      with no row is on the free plan.
--   billing_checkouts  every Stripe Checkout session the server created, and
--                      for which company. The webhook finds the company HERE,
--                      never in the event's metadata.
--   billing_events     every Stripe event already applied, so a repeated
--                      delivery changes nothing.
--
-- The webhook arrives with no signed-in user, so row-level security shows it
-- none of these rows. Two narrow functions answer only "which company owns
-- this checkout session / subscription?" and nothing else. They run as the
-- table owner (SECURITY DEFINER), take one exact id and return one company
-- id, so the Worker's role can find the company without being able to read
-- any company's rows. The webhook then sets that company as the tenant and
-- does the rest under row-level security as usual.

CREATE TABLE public.company_plans (
  org_id                 text        PRIMARY KEY,
  plan                   text        NOT NULL CHECK (plan IN ('free', 'pro', 'team')),
  -- Stripe's subscription status, or 'none' for a company that never paid.
  status                 text        NOT NULL CHECK (length(status) BETWEEN 1 AND 40),
  stripe_customer_id     text                 CHECK (stripe_customer_id IS NULL OR stripe_customer_id ~ '^cus_[A-Za-z0-9]{1,250}$'),
  stripe_subscription_id text        UNIQUE   CHECK (stripe_subscription_id IS NULL OR stripe_subscription_id ~ '^sub_[A-Za-z0-9]{1,250}$'),
  current_period_end     timestamptz,
  -- The Stripe event (its `created` time, in seconds) behind the plan now in
  -- force. An event older than this is ignored, so plans never go backwards.
  plan_event_created     bigint      NOT NULL DEFAULT 0,
  updated_at             timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE public.billing_checkouts (
  session_id   text        PRIMARY KEY CHECK (session_id ~ '^cs_(test|live)_[A-Za-z0-9]{1,250}$'),
  org_id       text        NOT NULL,
  plan         text        NOT NULL CHECK (plan IN ('pro', 'team')),
  created_by   text        NOT NULL CHECK (length(created_by) BETWEEN 1 AND 100),
  created_at   timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz
);
CREATE INDEX billing_checkouts_by_org ON public.billing_checkouts (org_id, created_at DESC);

CREATE TABLE public.billing_events (
  event_id     text        PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9]{1,250}$'),
  org_id       text        NOT NULL,
  type         text        NOT NULL CHECK (length(type) BETWEEN 1 AND 100),
  created      bigint      NOT NULL,
  -- applied: the plan changed; ignored_older: a newer change was already in
  -- force; ignored: nothing to change (e.g. an unpaid checkout).
  outcome      text        NOT NULL CHECK (outcome IN ('applied', 'ignored_older', 'ignored')),
  processed_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.company_plans IS 'Each company''s plan (free, pro or team), kept in step with Stripe by the webhook. No row means free.';
COMMENT ON TABLE public.billing_checkouts IS 'Stripe Checkout sessions the server created, and for which company: how the webhook finds the company.';
COMMENT ON TABLE public.billing_events IS 'Stripe events already processed, so a repeat changes nothing.';

ALTER TABLE public.company_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.company_plans FORCE ROW LEVEL SECURITY;
ALTER TABLE public.billing_checkouts ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_checkouts FORCE ROW LEVEL SECURITY;
ALTER TABLE public.billing_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.billing_events FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.company_plans
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON public.billing_checkouts
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
CREATE POLICY tenant_isolation ON public.billing_events
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE ON public.company_plans TO stockroom_app;
GRANT SELECT, INSERT, UPDATE ON public.billing_checkouts TO stockroom_app;
-- Processed events are a record: insert and read, never change or delete.
GRANT SELECT, INSERT ON public.billing_events TO stockroom_app;

-- The lookups below run as the role that owns these tables (the one running
-- this migration). FORCE ROW LEVEL SECURITY applies to the owner too, so it
-- gets a read-only policy of its own on the two tables the lookups read.
-- Only the owner (migrations, the two functions) has it; stockroom_app
-- still sees only its tenant's rows.
DO $$
BEGIN
  EXECUTE format('CREATE POLICY billing_lookup ON public.billing_checkouts FOR SELECT TO %I USING (true)', current_user);
  EXECUTE format('CREATE POLICY billing_lookup ON public.company_plans FOR SELECT TO %I USING (true)', current_user);
END $$;

-- The two narrow lookups. Each returns the company for ONE exact id, or NULL.
-- search_path is pinned so nobody can slip in a look-alike table, and only
-- stockroom_app may call them.
CREATE FUNCTION public.billing_org_for_checkout(p_session_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT org_id FROM public.billing_checkouts WHERE session_id = p_session_id $$;

CREATE FUNCTION public.billing_org_for_subscription(p_subscription_id text) RETURNS text
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, public
  AS $$ SELECT org_id FROM public.company_plans WHERE stripe_subscription_id = p_subscription_id $$;

REVOKE ALL ON FUNCTION public.billing_org_for_checkout(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.billing_org_for_subscription(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.billing_org_for_checkout(text) TO stockroom_app;
GRANT EXECUTE ON FUNCTION public.billing_org_for_subscription(text) TO stockroom_app;
