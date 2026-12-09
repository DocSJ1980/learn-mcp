-- 0017: bulk order imports (step 12, IMPORTS.md).
--
-- bulk_import_orders writes one `imports` row and puts the CSV rows on a queue;
-- the Worker's queue consumer writes the orders later, in the background.
-- Delivery is at least once, so the consumer's writes must be safe to repeat:
-- - import_rows: one row per CSV row, keyed (org_id, import_id, row_no), written
--   in the same transaction as the order it creates. A repeated message finds
--   its rows already there and skips them.
-- - import_batches: one row per queue message, keyed (org_id, import_id,
--   batch_no). The import is finished when every batch has one.
-- Counts are always counted from these tables, never kept as counters that a
-- repeated message would add to twice.

CREATE TABLE imports (
  org_id         text        NOT NULL,
  import_id      uuid        NOT NULL,
  -- The admin who started it (an opaque id from the token). The consumer
  -- re-checks this user's membership and role before every batch.
  started_by     text        NOT NULL,
  rows_total     integer     NOT NULL CHECK (rows_total BETWEEN 1 AND 2000),
  batches_total  integer     NOT NULL CHECK (batches_total BETWEEN 1 AND 2000),
  -- queued → done when every batch is accounted for; refused when the user
  -- lost the right to import partway through.
  status         text        NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'done', 'refused')),
  refused_reason text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  finished_at    timestamptz,
  PRIMARY KEY (org_id, import_id)
);

CREATE TABLE import_batches (
  org_id       text        NOT NULL,
  import_id    uuid        NOT NULL,
  batch_no     integer     NOT NULL CHECK (batch_no >= 1),
  -- processed: the consumer handled it; refused: the user had lost the right;
  -- dead: it ran out of retries and the dead-letter consumer closed it.
  outcome      text        NOT NULL CHECK (outcome IN ('processed', 'refused', 'dead')),
  finished_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, import_id, batch_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE
);

CREATE TABLE import_rows (
  org_id     text    NOT NULL,
  import_id  uuid    NOT NULL,
  row_no     integer NOT NULL CHECK (row_no >= 2),  -- the CSV line number; line 1 is the header
  ok         boolean NOT NULL,
  -- The order this row became part of, when ok.
  order_id   text,
  -- Why it failed, when not ok. Written by the server, never copied from the CSV.
  error      text,
  CHECK (ok = (error IS NULL)),
  PRIMARY KEY (org_id, import_id, row_no),
  FOREIGN KEY (org_id, import_id) REFERENCES imports (org_id, import_id) ON DELETE CASCADE
);

COMMENT ON TABLE imports IS 'One row per bulk order import: who started it, its size and whether it has finished.';
COMMENT ON TABLE import_batches IS 'One row per queue message of an import that has been dealt with; makes a repeated message harmless.';
COMMENT ON TABLE import_rows IS 'One row per CSV row the consumer dealt with: the order it became, or why it failed.';

-- The same guard as every business table (0007).
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['imports', 'import_batches', 'import_rows'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    EXECUTE format('REVOKE TRUNCATE ON %I FROM PUBLIC, CURRENT_USER', t);
  END LOOP;
END $$;

-- The connector may record imports and their progress; nothing here is ever deleted by it.
GRANT SELECT, INSERT, UPDATE ON imports TO stockroom_app;
GRANT SELECT, INSERT ON import_batches, import_rows TO stockroom_app;
