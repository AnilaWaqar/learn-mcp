-- 0017: the audit log of tool calls (step 16, SECURITY.md R6).
--
-- One row per tool call: who (user and app), which company, which tool, when,
-- how long it took and how it ended. It answers a client's security team's
-- question "who did what, and when".
--
-- What is NOT in it, on purpose: the tool's arguments and its result. They
-- can hold personal data (customer emails, names) and free text, and an audit
-- log is kept longer and read by more people than the data itself. The user
-- and app are opaque ids; their names stay in the sign-in database.
--
-- The Worker sends each record to a queue, and the queue consumer writes it
-- here (src/audit.ts), so a slow or failing audit write never slows or breaks
-- the tool call. Delivery is at least once, so the primary key (org_id,
-- audit_id) makes a repeated write do nothing.
--
-- Append-only for the Worker: stockroom_app may insert and read its own
-- company's rows, but never update or delete them, so a compromised Worker
-- can't rewrite history. Removing old rows is a job for the owner role.

CREATE TABLE public.audit_log (
  org_id      text        NOT NULL,
  audit_id    uuid        NOT NULL,
  at          timestamptz NOT NULL,
  user_id     text        NOT NULL CHECK (length(user_id) BETWEEN 1 AND 100),
  client_id   text                 CHECK (client_id IS NULL OR length(client_id) <= 200),
  request_id  text        NOT NULL CHECK (length(request_id) BETWEEN 1 AND 100),
  tool        text        NOT NULL CHECK (tool ~ '^[a-z][a-z0-9_]{0,63}$'),
  outcome     text        NOT NULL CHECK (outcome IN ('ok', 'error', 'needs_confirmation', 'rate_limited', 'task_started', 'exception')),
  duration_ms integer     NOT NULL CHECK (duration_ms BETWEEN 0 AND 3600000),
  PRIMARY KEY (org_id, audit_id)
);

-- "What happened in this company lately", newest first.
CREATE INDEX audit_log_by_time ON public.audit_log (org_id, at DESC);

COMMENT ON TABLE public.audit_log IS
  'One row per MCP tool call: company, user, app, tool, time, outcome and duration. Never the arguments or the result.';
COMMENT ON COLUMN public.audit_log.outcome IS
  'ok, error (the tool refused or failed in words), needs_confirmation (asked the person first), rate_limited, task_started, or exception (the tool threw).';

ALTER TABLE public.audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.audit_log FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON public.audit_log
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT ON public.audit_log TO stockroom_app;
