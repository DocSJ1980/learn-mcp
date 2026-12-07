-- 0002: the SSO plugin's table (step 07, prompt 6): one row per identity
-- provider a company admin has linked to their organization. Generated with
-- the Better Auth CLI (pnpm auth:schema writes the whole schema; this is the one
-- table it added) and applied with:
--   pnpm exec wrangler d1 migrations apply learn-mcp-step-09-auth --local (or --remote)
-- oidcConfig holds the provider's client id and secret, so this table is auth
-- data and stays in D1 with the rest of it.
create table "ssoProvider" ("id" text not null primary key, "issuer" text not null, "oidcConfig" text, "samlConfig" text, "userId" text not null references "user" ("id") on delete cascade, "providerId" text not null unique, "organizationId" text, "domain" text not null);

create index "ssoProvider_organizationId_idx" on "ssoProvider" ("organizationId");
