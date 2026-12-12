-- 0018: year-end sales reports (step 13, REPORTS.md).
--
-- start_sales_report writes one `reports` row, then starts a Cloudflare
-- Workflow run whose instance ID is the report_id. The run reads the year's
-- orders in pages, computes the totals, saves them here and waits for an
-- admin's approval before publishing. Each of its steps can be retried, so
-- every write below is a guarded UPDATE of this one row: running it twice
-- leaves the row as running it once.

CREATE TABLE reports (
  org_id        text        NOT NULL,
  -- Also the Workflow instance ID: 'rpt_' and 32 hex characters.
  report_id     text        NOT NULL CHECK (report_id ~ '^rpt_[0-9a-f]{32}$'),
  -- Who started it (an opaque id from the token). The run re-checks this
  -- user's membership before every step that reads data.
  started_by    text        NOT NULL,
  year          integer     NOT NULL CHECK (year BETWEEN 2000 AND 2100),
  -- running → awaiting_approval → published, or refused (someone lost the
  -- right before publishing), failed (a step kept failing) or expired (no
  -- approval in time).
  status        text        NOT NULL DEFAULT 'running'
                CHECK (status IN ('running', 'awaiting_approval', 'published', 'refused', 'failed', 'expired')),
  -- A plain description of what the run is doing, for get_report_status.
  current_step  text        NOT NULL DEFAULT 'starting',
  -- The finished totals (months, top products and customers), once computed.
  totals        jsonb,
  approved_by   text,
  approved_at   timestamptz,
  published_at  timestamptz,
  -- Why it was refused, failed or expired. Written by the server only.
  reason        text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  updated_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, report_id),
  CHECK ((status = 'published') = (published_at IS NOT NULL))
);

CREATE INDEX reports_latest ON reports (org_id, created_at DESC);

COMMENT ON TABLE reports IS 'One row per year-end sales report run: its progress, its totals and who approved it.';

-- The same guard as every business table (0007).
ALTER TABLE reports ENABLE ROW LEVEL SECURITY;
ALTER TABLE reports FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON reports FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON reports FROM PUBLIC, CURRENT_USER;

-- The connector records reports and their progress; it never deletes one.
GRANT SELECT, INSERT, UPDATE ON reports TO stockroom_app;
