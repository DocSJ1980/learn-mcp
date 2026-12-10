-- 0010: the provisioner role, stockroom_provisioner, used ONLY when a new
-- account signs up on a demo deployment (DEMO_MODE, src/provision.ts): it puts
-- the new company in the tenants catalog (if the person chose the enterprise
-- plan) and copies the demo sales data into it.
--
-- It is a separate role so the connector (stockroom_app, 0006) keeps exactly
-- the rights it had: tools still can't write the catalog or the staging tables.
-- The provisioner can only ADD rows: no UPDATE, no DELETE, no TRUNCATE, and no
-- BYPASSRLS, so every policy applies to it and each write must match the
-- company set for its transaction. It can't change an existing company's
-- tier: a catalog row is inserted once, and only the operator (the owner,
-- pnpm db:tenant:set) can change or remove it.
--
-- Same pattern as 0006: created in SQL so it doesn't join neon_superuser, no
-- password here (set per branch, outside git), and the migration stops if an
-- existing role has too many rights.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_provisioner') THEN
    CREATE ROLE stockroom_provisioner LOGIN NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = 'stockroom_provisioner'
       AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR NOT rolcanlogin)
  ) THEN
    RAISE EXCEPTION 'stockroom_provisioner exists with too many rights (superuser, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION). Fix the role by hand, then rerun.';
  END IF;
END
$$;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_provisioner', current_database());
END
$$;
GRANT USAGE ON SCHEMA public, staging TO stockroom_provisioner;

-- Read the demo company and insert the new company's copy. SELECT is needed
-- for the copy's joins and ON CONFLICT checks; row-level security limits it to
-- the company set for the transaction.
GRANT SELECT, INSERT ON categories, customers, products, orders, order_items, staging.flat_sales TO stockroom_provisioner;
GRANT USAGE ON SEQUENCE categories_category_id_seq, customers_customer_id_seq, products_product_id_seq TO stockroom_provisioner;

-- Place a brand-new company on a tier, once. No SELECT, UPDATE or DELETE.
GRANT INSERT ON tenants TO stockroom_provisioner;
