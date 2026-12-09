-- 0003: the plan a person picked on the sign-up page of a demo deployment
-- (DEMO_MODE): "shared" or "enterprise". A Better Auth additional user field
-- (auth.ts); the Better Auth CLI adds it as this column. Read once, when the
-- person's company is created.
alter table "user" add column "demoPlan" text;
