-- 0014: each company's sales playbook (step 10): targets, product terms and
-- sign-off steps. Plain data an admin typed. The server quotes it inside the
-- company-playbook skill (src/skills.ts); it is never run as instructions.

CREATE TABLE company_playbooks (
  org_id                 text          PRIMARY KEY,
  monthly_revenue_target numeric(14,2) CHECK (monthly_revenue_target >= 0),
  monthly_order_target   integer       CHECK (monthly_order_target >= 0),
  product_terms          jsonb         NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(product_terms) = 'array' AND jsonb_array_length(product_terms) <= 10),
  sign_off_steps         jsonb         NOT NULL DEFAULT '[]'
    CHECK (jsonb_typeof(sign_off_steps) = 'array' AND jsonb_array_length(sign_off_steps) <= 8),
  updated_at             timestamptz   NOT NULL DEFAULT now(),
  -- The user who last changed it (an opaque id from the token).
  updated_by             text          NOT NULL
);

COMMENT ON TABLE company_playbooks IS
  'One row per company: its sales targets, product terms and sign-off steps. No row means none are recorded.';

-- The same guard as every business table (0007).
ALTER TABLE company_playbooks ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_playbooks FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON company_playbooks FOR ALL TO PUBLIC
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));
REVOKE TRUNCATE ON company_playbooks FROM PUBLIC, CURRENT_USER;

GRANT SELECT, INSERT, UPDATE ON company_playbooks TO stockroom_app;
-- Demo sign-ups get a sample playbook (src/demo-seed.ts). SELECT is for ON CONFLICT.
GRANT SELECT, INSERT ON company_playbooks TO stockroom_provisioner;
