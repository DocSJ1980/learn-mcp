-- 0007: row-level security on every business table (book lessons 19.8 and 19.9).
--
-- Every table that holds a company's rows gets the same policy: a row is
-- visible (USING) and may be written (WITH CHECK) only when its org_id equals
-- the company set for the current transaction:
--
--     SELECT set_config('app.tenant_id', $1, true);   -- true: this transaction only
--
-- current_setting('app.tenant_id', true) returns NULL when nothing is set (and
-- '' on a pooled connection that set it in an earlier transaction). Neither
-- equals any org_id, so a query with no company set sees nothing and may write
-- nothing: it fails closed. The Worker sets the company in one place only,
-- forTenant() in src/db.ts, from the verified token.
--
-- FORCE makes the policies apply to the tables' owner too, so the seed script
-- sets the company the same way (src/demo-seed.ts). Note: on Neon the owner
-- role also has BYPASSRLS (from neon_superuser), which skips policies even when
-- forced. That is why the Worker never connects as the owner (migration 0006),
-- and why the policy is for every role (TO PUBLIC), not only stockroom_app: a
-- role added later is covered without anyone remembering to add it.
--
-- The policy says WITH CHECK explicitly. Leaving it out would still be safe
-- (PostgreSQL then checks new rows with USING), but writing it keeps the rule
-- for writes visible, and the role test checks both expressions.

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.categories', 'public.customers', 'public.products', 'public.orders', 'public.order_items',
    'staging.flat_sales', 'staging.order_lines_1nf', 'staging.orders_2nf', 'staging.products_2nf',
    'staging.order_lines_2nf'
  ] LOOP
    EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %s FOR ALL TO PUBLIC
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    -- TRUNCATE ignores row-level security, so nobody may TRUNCATE a business
    -- table: not the connector (never granted, 0006) and not the owner, which
    -- holds every right on its own tables until it gives one up.
    EXECUTE format('REVOKE TRUNCATE ON %s FROM PUBLIC, CURRENT_USER', t);
  END LOOP;
END
$$;

-- Lesson 19.10, gap 3: a SECURITY DEFINER function runs with its owner's
-- rights and would skip the policies for whoever calls it. There are none, and
-- functions the owner creates from now on are not executable by everyone by
-- default, so one added later must be granted on purpose (and the role check
-- looks for any SECURITY DEFINER function the connector can run). This has to
-- be the global default: a per-schema default can only add rights, not remove them.
ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC;
