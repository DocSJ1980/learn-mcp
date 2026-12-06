-- 0006: the connector role, stockroom_app, that the Worker connects as.
--
-- Two roles from now on:
-- - the owner (neondb_owner on Neon) owns the tables and runs these migrations.
--   On Neon it belongs to neon_superuser and has BYPASSRLS, so row-level
--   security (step 6, prompt 6) would never stop it. The Worker never uses it.
-- - stockroom_app reads and writes business rows and nothing else: it owns no
--   table, may not create or alter anything, may not TRUNCATE, and has no
--   BYPASSRLS, so every policy applies to it.
--
-- It is made here, in SQL, on purpose. A role made in the Neon console, the API
-- or `neon roles create` (without --access) joins neon_superuser and gets
-- BYPASSRLS, which skips every policy. A role made with CREATE ROLE gets only
-- what is granted below.
--
-- No password here: this file is committed. The password is set per branch,
-- outside git (see NOTES.md), and lives only in Hyperdrive and git-ignored files.
--
-- Roles belong to the whole Postgres server, not to one database, so the role
-- may already exist (another test database on the same server, or a Neon branch
-- created from this one). Create it only if it is missing, then check its
-- attributes either way and stop the migration if any is wrong. (The check
-- can't fix them: on Neon only a superuser may even name SUPERUSER in ALTER ROLE.)

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    -- Everything not named here is off by default: no SUPERUSER, no BYPASSRLS.
    CREATE ROLE stockroom_app LOGIN NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT;
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_roles
     WHERE rolname = 'stockroom_app'
       AND (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR NOT rolcanlogin)
  ) THEN
    RAISE EXCEPTION 'stockroom_app exists with too many rights (superuser, BYPASSRLS, CREATEROLE, CREATEDB or REPLICATION). Fix the role by hand, then rerun.';
  END IF;
END
$$;

-- Reach the database and the two schemas, but create nothing in them.
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO stockroom_app', current_database());
END
$$;
GRANT USAGE ON SCHEMA public, staging TO stockroom_app;
REVOKE CREATE ON SCHEMA public, staging FROM PUBLIC;

-- The five business tables: read and write rows. No TRUNCATE (row-level
-- security doesn't apply to it), no REFERENCES, no TRIGGER.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON categories, customers, products, orders, order_items
  TO stockroom_app;

-- categories, customers and products take their ids from identity sequences,
-- so inserting a row needs the right to take the next value.
GRANT USAGE ON SEQUENCE
  categories_category_id_seq, customers_customer_id_seq, products_product_id_seq
  TO stockroom_app;

-- The original spreadsheet and its 1NF/2NF steps are kept for teaching
-- (describe_schema, compare_designs): read only.
GRANT SELECT
  ON staging.flat_sales, staging.order_lines_1nf, staging.orders_2nf,
     staging.products_2nf, staging.order_lines_2nf
  TO stockroom_app;

-- schema_migrations gets no grant: the connector has no business there.
-- A table added later gets its grants in its own migration, so nothing is
-- reachable by accident (no ALTER DEFAULT PRIVILEGES).
