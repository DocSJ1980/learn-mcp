-- 0008: the tenants catalog, which says where each company's data lives (TENANCY.md).
--
-- One row per company that is NOT on the default tier. A company with no row
-- is shared-tier: its rows live in the shared tables of this database, kept
-- apart by row-level security. An enterprise company has a row naming the
-- Worker's Hyperdrive binding for its own Neon database, such as
-- HYPERDRIVE_RETAILER. Only the tenant router (src/tenant-router.ts) reads it;
-- no tool knows it exists.
--
-- The binding NAME is stored, never a connection string: the strings live in
-- Hyperdrive and in git-ignored files only.
--
-- Like every numbered migration, this runs on every tenant database, so a
-- dedicated database gets an (empty) tenants table too. Only the shared
-- database's copy is read.

CREATE TABLE tenants (
  org_id           text        PRIMARY KEY,
  tier             text        NOT NULL CHECK (tier IN ('shared', 'enterprise')),
  -- HYPERDRIVE_ plus capitals, digits and _; the router refuses anything else.
  database_binding text        CHECK (database_binding ~ '^HYPERDRIVE_[A-Z0-9_]{1,50}$'),
  created_at       timestamptz NOT NULL DEFAULT now(),
  -- An enterprise company always names its database; a shared one never does.
  CONSTRAINT tenants_binding_matches_tier CHECK ((tier = 'enterprise') = (database_binding IS NOT NULL))
);

COMMENT ON TABLE tenants IS
  'Where each company''s business data lives. No row: shared tier (shared tables, row-level security). '
  'enterprise: the company''s own Neon database, reached through the Hyperdrive binding named in database_binding.';
COMMENT ON COLUMN tenants.database_binding IS
  'The Worker''s Hyperdrive binding for the company''s own database (enterprise tier only). Never a connection string.';

-- The same guard as every business table (0007): a transaction sees only the
-- row of the company set for it, so one company can't read where another's
-- data lives. Forced, for every role, and never TRUNCATEd.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON tenants FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON tenants FROM PUBLIC, CURRENT_USER;

-- The connector may read its own company's row, and nothing more. Only the
-- owner (pnpm db:tenant:set) changes a company's tier.
GRANT SELECT ON tenants TO stockroom_app;
