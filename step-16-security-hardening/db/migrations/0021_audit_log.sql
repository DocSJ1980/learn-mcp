-- 0021: the audit log (step 16, SECURITY.md R11).
--
-- One row per tool call: who (the user id from the verified token), which
-- tool, when, how it ended and how long it took. Never the arguments or the
-- result, so no customer names, emails, CSV text or secrets are copied here.
-- The connector may only add rows and read them: nobody using the app can
-- change or delete its own trail.

CREATE TABLE audit_log (
  org_id       text        NOT NULL,
  seq          bigint      GENERATED ALWAYS AS IDENTITY,
  at           timestamptz NOT NULL DEFAULT now(),
  -- Opaque ids from the verified token, or a service identity (service-events, service-reports).
  user_id      text        NOT NULL CHECK (length(user_id) <= 64),
  request_id   text        NOT NULL CHECK (length(request_id) <= 64),
  tool         text        NOT NULL CHECK (tool ~ '^[a-z_]{1,40}$'),
  outcome      text        NOT NULL CHECK (outcome IN ('ok', 'error', 'forbidden', 'rate_limited', 'confirm_asked', 'refused', 'failed')),
  -- A short reason code for refusals (for example 'expired'), never free text.
  detail       text        CHECK (detail ~ '^[a-z_]{1,20}$'),
  duration_ms  integer     NOT NULL CHECK (duration_ms >= 0),
  PRIMARY KEY (org_id, seq)
);

CREATE INDEX audit_log_recent ON audit_log (org_id, at DESC);

COMMENT ON TABLE audit_log IS
  'Every tool call: user, tool, time, outcome, duration. No arguments, results, personal data or secrets.';

-- The same guard as every business table (0007).
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON audit_log FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON audit_log FROM PUBLIC, CURRENT_USER;

-- Append-only for the app: no UPDATE, no DELETE.
GRANT SELECT, INSERT ON audit_log TO stockroom_app;
