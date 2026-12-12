-- 0019: the year-end report as an MCP task (step 14, TASKS.md).
--
-- generate_sales_report runs the same Workflow as step 13's start_sales_report,
-- but as an MCP task: the client follows it with tasks/get, can answer a
-- confirmation with tasks/update and can stop it with tasks/cancel. The task's
-- state is this row (and the Workflow run), never memory, so any copy of the
-- Worker can answer for it.

-- Which tool started the report: 'approval' (start_sales_report, step 13) or 'task' (generate_sales_report).
ALTER TABLE reports ADD COLUMN mode text NOT NULL DEFAULT 'approval' CHECK (mode IN ('approval', 'task'));

-- The period, in whole months. A step 13 report covers one calendar year.
ALTER TABLE reports ADD COLUMN period_start date;
ALTER TABLE reports ADD COLUMN period_end date;
UPDATE reports SET period_start = make_date(year, 1, 1), period_end = make_date(year, 12, 1);
ALTER TABLE reports ALTER COLUMN period_start SET NOT NULL;
ALTER TABLE reports ALTER COLUMN period_end SET NOT NULL;
ALTER TABLE reports ADD CONSTRAINT reports_period_check CHECK (
  extract(day FROM period_start) = 1 AND extract(day FROM period_end) = 1
  AND period_start <= period_end AND period_end < period_start + interval '36 months'
);

-- Progress, for tasks/get's statusMessage and the TaskStatus widget: the
-- orders in the period, how many pages of them, and how many are read.
ALTER TABLE reports ADD COLUMN orders_total integer CHECK (orders_total >= 0);
ALTER TABLE reports ADD COLUMN pages_total integer CHECK (pages_total >= 0);
ALTER TABLE reports ADD COLUMN pages_done integer NOT NULL DEFAULT 0 CHECK (pages_done >= 0);

-- Set while a report of more than 12 months waits for its starter to confirm:
-- the size the confirmation form states ({"months": 18, "orders": 456, "pages": 3}).
ALTER TABLE reports ADD COLUMN confirmation jsonb;

-- Two more states: awaiting_confirmation (the task's input_required) and
-- cancelled (by tasks/cancel, a declined confirmation, or a starter who lost
-- the right while it waited).
ALTER TABLE reports DROP CONSTRAINT reports_status_check;
ALTER TABLE reports ADD CONSTRAINT reports_status_check CHECK (status IN (
  'running', 'awaiting_confirmation', 'awaiting_approval', 'published', 'refused', 'failed', 'expired', 'cancelled'
));

COMMENT ON COLUMN reports.mode IS 'approval: started by start_sales_report; task: started by generate_sales_report as an MCP task.';
COMMENT ON COLUMN reports.confirmation IS 'The size a report of more than 12 months asks its starter to confirm.';
