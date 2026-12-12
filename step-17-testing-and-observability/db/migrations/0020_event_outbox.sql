-- 0020: events (step 15, EVENTS.md).
--
-- The transactional outbox: create_order and submit_draft insert their events
-- here in the SAME transaction as the order. A rolled-back order leaves no
-- event; a committed one always has its event, even if the queue send after
-- the commit fails (the cron sweeper finds the unpublished row later).
-- events/poll and list_recent_events read this table too, so it is also the
-- event history clients can catch up from.

CREATE TABLE event_outbox (
  org_id        text        NOT NULL,
  -- The position of the event, for cursors: events/poll returns events after
  -- the caller's cursor in this order. Shared across companies, but a cursor
  -- only ever finds rows of the caller's own company (row-level security).
  seq           bigint      GENERATED ALWAYS AS IDENTITY,
  -- The stable ID every delivery carries, so a client that sees it twice ignores the copy.
  event_id      text        NOT NULL CHECK (event_id ~ '^evt_[0-9a-f]{32}$'),
  name          text        NOT NULL CHECK (name IN ('order.created', 'sales.threshold_reached')),
  -- The payload. Small: IDs and amounts, never personal data (EVENTS.md).
  data          jsonb       NOT NULL CHECK (octet_length(data::text) < 4096),
  occurred_at   timestamptz NOT NULL DEFAULT now(),
  -- The tenant envelope of the request that caused it (opaque IDs from the token).
  user_id       text        NOT NULL,
  request_id    text        NOT NULL,
  -- Set by the queue consumer once every subscriber has been sent it.
  published_at  timestamptz,
  PRIMARY KEY (org_id, seq),
  UNIQUE (org_id, event_id)
);

-- What the consumer and the sweeper look for: a company's unpublished events.
CREATE INDEX event_outbox_unpublished ON event_outbox (org_id, seq) WHERE published_at IS NULL;

COMMENT ON TABLE event_outbox IS
  'Events (order.created, sales.threshold_reached), written in the same transaction as the change that caused them, then published through a queue.';

-- The same guard as every business table (0007).
ALTER TABLE event_outbox ENABLE ROW LEVEL SECURITY;
ALTER TABLE event_outbox FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON event_outbox FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON event_outbox FROM PUBLIC, CURRENT_USER;

-- The connector writes events and marks them published; it never deletes or rewrites one.
GRANT SELECT, INSERT ON event_outbox TO stockroom_app;
GRANT UPDATE (published_at) ON event_outbox TO stockroom_app;

-- The monthly sales target sales.threshold_reached watches, in PKR. 0 turns the event off.
ALTER TABLE company_settings ADD COLUMN monthly_sales_target numeric(14,2) NOT NULL DEFAULT 100000
  CHECK (monthly_sales_target >= 0);
COMMENT ON COLUMN company_settings.monthly_sales_target IS
  'Monthly sales total in PKR; the order that takes a month from below it to at or above it fires sales.threshold_reached. 0 = off.';
