-- 0009: each company's own settings (book lesson 19.11): rules are data, one row
-- per company, read inside that company's transaction.
--
-- A company with no row uses the defaults in src/settings.ts until an admin
-- saves its own with update_company_settings. Workers KV caches the row under
-- org:<orgId>:settings; this table stays the source of truth.

CREATE TABLE company_settings (
  org_id                  text          PRIMARY KEY,
  -- ISO 4217 code. A label for reports: order amounts are stored in PKR and are not converted.
  currency                text          NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  -- 1 = January ... 12 = December. Pakistan's fiscal year starts in July (7).
  fiscal_year_start_month smallint      NOT NULL CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
  -- Orders at or above this total (in PKR, as orders are stored) count as large sales for the company.
  sales_threshold         numeric(14,2) NOT NULL CHECK (sales_threshold >= 0),
  updated_at              timestamptz   NOT NULL DEFAULT now(),
  -- The user who last changed them (an opaque user id from the token, never a name or email).
  updated_by              text          NOT NULL
);

COMMENT ON TABLE company_settings IS
  'One row per company: its currency label, fiscal year start month and sales threshold. No row means the defaults.';

-- The same guard as every business table (0007).
ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_settings FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON company_settings FROM PUBLIC, CURRENT_USER;

-- Read and save the company's own row. No DELETE: a company always has
-- settings, saved or default.
GRANT SELECT, INSERT, UPDATE ON company_settings TO stockroom_app;
