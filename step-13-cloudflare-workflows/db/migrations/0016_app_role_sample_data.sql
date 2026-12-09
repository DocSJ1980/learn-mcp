-- 0016: sample data is loaded by the connector itself (step 11), so the separate
-- provisioner role of 0010, and its two Hyperdrive configs per deployment, go.
--
-- The connector (stockroom_app) could already insert into every business table
-- the sample copy writes, except two. Row-level security still binds it, so
-- each insert must be for the company set for its transaction.
-- - staging.flat_sales: the original spreadsheet, for compare_designs.
-- - tenants: a demo sign-up that picks the enterprise plan records where its own
--   data lives. INSERT only: the connector can't change or remove a company's
--   tier afterwards (the primary key refuses a second row).
GRANT INSERT ON staging.flat_sales TO stockroom_app;
GRANT INSERT ON tenants TO stockroom_app;

-- The provisioner is no longer used: take away what it was given in this database.
REVOKE ALL ON ALL TABLES IN SCHEMA public, staging FROM stockroom_provisioner;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM stockroom_provisioner;
REVOKE ALL ON SCHEMA public, staging FROM stockroom_provisioner;
DO $$
BEGIN
  EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM stockroom_provisioner', current_database());
END
$$;

-- A company with no row is shared-tier, so a first row inserted for a company
-- that already has data would strand that data. Only a brand-new, empty company
-- may be placed by the connector; moving one with data stays the operator's job.
CREATE FUNCTION tenants_only_new_companies() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF current_user = 'stockroom_app' AND EXISTS (SELECT 1 FROM public.customers WHERE org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'a company that already has data cannot be moved' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER tenants_only_new_companies BEFORE INSERT ON tenants
  FOR EACH ROW EXECUTE FUNCTION tenants_only_new_companies();
