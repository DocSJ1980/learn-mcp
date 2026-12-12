-- 0015: which draft an order came from (step 11). submit_draft stores the
-- draft's id here, so retrying a submit whose reply was lost finds the saved
-- order instead of recording it twice. NULL for orders not built from a draft.
-- Row-level security and the connector's grants on orders already cover it.
ALTER TABLE orders ADD COLUMN draft_id uuid;
ALTER TABLE orders ADD CONSTRAINT orders_draft_once UNIQUE (org_id, draft_id);
COMMENT ON COLUMN orders.draft_id IS 'The draft order this came from, if any; one order per draft.';
