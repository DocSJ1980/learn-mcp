#!/usr/bin/env bash
# Architecture check for the step 17 server: fails, naming the rule, file and
# line, when the code crosses a boundary in ARCHITECTURE.md. CI runs it on every
# push (.github/workflows/step-17.yml); run it yourself with `pnpm check:architecture`.
#
# How it works: one search per rule over src/ and widgets/ (comment lines are
# skipped), then any match outside the files that rule allows is a failure.
#
# What it CANNOT catch (these rely on the tests and on review):
# - Anything a search can't see: a driver reached through a renamed re-export,
#   a dynamic import(), a string built at run time (a KV key glued together
#   from parts), or a secret read through a variable such as env[name].
# - Whether a query filters by company: row-level security and the
#   cross-tenant suite (test/tenancy/) prove that, not this script.
# - Rule 6 only sees an input field written as `org_id: z...` or `orgId: Id`;
#   test/input-schemas.test.ts and test/tenancy.test.ts check the real
#   tools/list schemas.
# - Code outside src/ and widgets/ (scripts/ and test/ may use the driver).
set -uo pipefail

cd "$(dirname "$0")/.." || { echo "check-architecture: cannot find the step folder" >&2; exit 2; }

for dir in src widgets; do
  if [ ! -d "$dir" ]; then
    echo "check-architecture: the folder $dir/ is missing, so the rules can't be checked" >&2
    exit 2
  fi
done

failed=0

# search RULE PATTERN ALLOWED_FILE... : fails on every match outside the allowed files.
search() {
  local rule="$1" pattern="$2"
  shift 2
  local matches status
  matches=$(grep -rnP --include='*.ts' --include='*.tsx' "$pattern" src widgets)
  status=$?
  if [ "$status" -gt 1 ]; then
    echo "check-architecture: the search for $rule failed (grep exit $status)" >&2
    exit 2
  fi
  [ "$status" -eq 1 ] && return 0
  while IFS= read -r match; do
    local file="${match%%:*}" rest="${match#*:}"
    local line="${rest%%:*}" text="${rest#*:}"
    # Skip comment lines: // …, /* …, * … (JSDoc).
    if [[ "$text" =~ ^[[:space:]]*(//|/\*|\*) ]]; then continue; fi
    local allowed=0
    for ok in "$@"; do [ "$file" = "$ok" ] && allowed=1; done
    if [ "$allowed" -eq 0 ]; then
      echo "FAIL $rule: $file:$line: $(echo "$text" | sed 's/^[[:space:]]*//' | cut -c1-120)"
      failed=1
    fi
  done <<< "$matches"
}

# Rule 1: only the tenant module opens a transaction or sets the company.
# (SAVEPOINTs inside a transaction forTenant opened are allowed anywhere.)
search "rule 1 (only src/db.ts opens a transaction or calls set_config)" \
  "(\"|'|\`)[[:space:]]*(BEGIN|COMMIT|ROLLBACK(?!\s+TO\s+SAVEPOINT)|START TRANSACTION)\b|set_config" \
  src/db.ts src/demo-seed.ts src/migrations.ts

# Rule 2: tools, resources and widgets never import the database driver.
search "rule 2 (only src/db.ts imports the database driver pg)" \
  "from[[:space:]]+[\"']pg[\"']|require\([\"']pg[\"']\)" \
  src/db.ts src/demo-seed.ts src/migrations.ts

# Rule 3: only the tenant router (and sign-up provisioning) gets a raw
# connection; everything else goes through router.forTenant.
search "rule 3 (only the tenant router calls forTenant/createClient from src/db.ts)" \
  "import[[:space:]]*\{[^}]*\b(forTenant|createClient)\b[^}]*\}[[:space:]]*from[[:space:]]*[\"']\./db" \
  src/tenant-router.ts src/provision.ts

# Rule 4: KV keys and Durable Object names come only from the tenant helpers.
search "rule 4a (a company key prefix is written only in src/tenant.ts)" \
  "[\"'\`]org:" \
  src/tenant.ts
search "rule 4b (a Durable Object is named only through tenantObjectName)" \
  "idFromName\((?!tenantObjectName)|getByName\(|newUniqueId\(" \
  src/user-state.ts
search "rule 4c (only src/settings.ts reads or writes Workers KV)" \
  "\bkv\.(get|put|delete|list)\(|SETTINGS_CACHE\.(get|put|delete|list)\(" \
  src/settings.ts

# Rule 5: secrets are read in one place each.
search "rule 5 (secrets are read only in src/auth.ts, src/mcp.ts and src/embeddings.ts)" \
  "env\.(BETTER_AUTH_SECRETS?|CONFIRM_SECRET|WORKERS_AI_API_TOKEN)\b" \
  src/auth.ts src/mcp.ts src/embeddings.ts

# Rule 6: no tool input takes a company or user id.
search "rule 6 (no input schema has an org or user id field)" \
  "\b(org_?id|orgId|user_?id|userId|company_?id|companyId)[[:space:]]*:[[:space:]]*(z\.|Id\b)" \
  src/tenant.ts

# Rule 7: folders import only what they may.
search "rule 7a (widgets import only src/sales-schemas.ts from the server)" \
  "from[[:space:]]+[\"']\.\./src/(?!sales-schemas)" \
  NONE
search "rule 7b (src/ never imports test/, scripts/ or widgets/)" \
  "from[[:space:]]+[\"']\.\./(test|scripts|widgets)/" \
  NONE

if [ "$failed" -ne 0 ]; then
  echo "Architecture check failed: see ARCHITECTURE.md for the rules."
  exit 1
fi
echo "Architecture check passed: 7 rules, no crossings in src/ and widgets/."
