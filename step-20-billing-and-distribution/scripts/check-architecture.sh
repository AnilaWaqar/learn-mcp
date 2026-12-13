#!/usr/bin/env bash
# Checks the rules in ARCHITECTURE.md (step 17, prompt 6). CI runs it on every
# push. Run it from the step folder: bash scripts/check-architecture.sh
#
# For each rule it searches the source and fails, naming the rule, the file and
# the line, when it finds the thing outside the files the rule allows. It fails
# (exit 1), never passes, if a folder or file it needs is missing or a search
# itself errors.
#
# What a text search CANNOT catch (review and tests still have to):
#  - A rule broken indirectly: `const b = sql.begin; b(...)`, a re-export of
#    the driver under another name, `env["BETTER_" + "AUTH_SECRET"]`, or a
#    secret taken by destructuring (`const { CONFIRM_STATE_KEY } = env`).
#  - Dynamic imports (`await import("postgres")`) and imports built at run time.
#  - A key or object name built from pieces ("org" + ":" + id), or a
#    Durable Object reached through a stub passed in from elsewhere.
#  - A tool input schema defined in another file and imported into a tool
#    file, or a field named something else that still carries a company or
#    user ID.
#  - Code inside a block comment that doesn't start each line with `*`, or an
#    `import type` spread over several lines (its `from` line looks like a
#    plain import and is reported; split it onto one line or allow it).
#  - Whether the code is right: only where things are, not what they do.
set -euo pipefail

cd "$(dirname "$0")/.."

failures=0

fail() {
  echo "FAIL [$1] $2"
  failures=$((failures + 1))
}

# Every path the rules depend on must exist, or the check proves nothing.
for path in src widgets src/tenant-db.ts src/tenant.ts src/user-state.ts src/db.ts src/auth.ts src/server.ts; do
  if [ ! -e "$path" ]; then
    echo "ERROR: $path is missing, so the architecture can't be checked."
    exit 1
  fi
done
if ! compgen -G "src/*-tools.ts" > /dev/null; then
  echo "ERROR: no src/*-tools.ts files found, so the tool rules can't be checked."
  exit 1
fi

# search PATTERN FILES...: prints "file:line:text" for each match, skipping
# comment lines. grep's exit 1 (no match) is fine; 2 (an error) stops the check.
# Each search is stored in $m first (m=$(search ...)): an assignment carries
# the search's exit status, so `set -e` stops the check if a search fails.
# Passed straight as an argument, a failed search would be ignored.
search() {
  local pattern="$1"
  shift
  local out status=0
  out=$(grep -rnHE --include='*.ts' --include='*.tsx' -e "$pattern" "$@") || status=$?
  if [ "$status" -gt 1 ]; then
    echo "ERROR: the search for '$pattern' failed (grep exit $status)." >&2
    exit 2
  fi
  # Drop comment lines: the text after "file:line:" starts with // or *.
  printf '%s\n' "$out" | grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|\*|/\*)' | grep -v '^$' || true
}

# report RULE MESSAGE ALLOWED_REGEX MATCHES: every match whose file isn't
# allowed is a failure.
report() {
  local rule="$1" message="$2" allowed="$3" matches="$4"
  [ -z "$matches" ] && return 0
  while IFS= read -r match; do
    local file="${match%%:*}"
    if [ -n "$allowed" ] && [[ "$file" =~ $allowed ]]; then
      continue
    fi
    fail "$rule" "$message: $match"
  done <<< "$matches"
}

# A1. Only the tenant module opens a transaction and sets the tenant.
m=$(search '\.begin\(' src)
report A1 "a database transaction opened outside src/tenant-db.ts" '^src/tenant-db\.ts$' \
  "$m"
m=$(search "set_config\([[:space:]]*'app\.tenant_id'" src)
report A1 "the tenant set outside src/tenant-db.ts" '^src/tenant-db\.ts$' \
  "$m"

# A2. Only the tenant helpers build KV keys and Durable Object names.
m=$(search "[\"'\`]org:" src)
report A2 "an org: key built outside src/tenant.ts (use tenantKey or tenantObjectName)" '^src/tenant\.ts$' \
  "$m"
m=$(search '\b(getByName|idFromName|idFromString)\(' src)
report A2 "a Durable Object looked up by name outside src/user-state.ts" '^src/user-state\.ts$' \
  "$m"
m=$(search '\b(getByName|idFromName|idFromString)\(' src/user-state.ts)
while IFS= read -r match; do
  [ -z "$match" ] && continue
  if [[ "$match" != *"tenantObjectName("* ]]; then
    fail A2 "a Durable Object name not built with tenantObjectName: $match"
  fi
done <<< "$m"

# A3. Secrets are read in one place each.
m=$(search '\benv\.BETTER_AUTH_SECRET\b' src)
report A3 "BETTER_AUTH_SECRET read outside src/auth.ts" '^src/auth\.ts$' \
  "$m"
m=$(search '\benv\.CONFIRM_STATE_KEY\b' src)
report A3 "CONFIRM_STATE_KEY read outside src/server.ts" '^src/server\.ts$' \
  "$m"
# Step 20: the Stripe secrets only in src/stripe.ts, the upgrade-link key
# only in src/billing-link.ts.
m=$(search '\benv\.(STRIPE_SECRET_KEY|STRIPE_WEBHOOK_SECRET)\b' src)
report A3 "a Stripe secret read outside src/stripe.ts" '^src/stripe\.ts$' \
  "$m"
m=$(search '\benv\.BILLING_LINK_KEY\b' src)
report A3 "BILLING_LINK_KEY read outside src/billing-link.ts" '^src/billing-link\.ts$' \
  "$m"
m=$(search '\benv\.(ANTHROPIC_API_KEY|EVAL_[A-Z_]+|DATABASE_URL[A-Z0-9_]*|APP_ROLE_PASSWORD)\b' src)
report A3 "a scripts-only secret read by the Worker" '' \
  "$m"

# A4a. Tools never touch the database driver.
m=$(search "from[[:space:]]+[\"'](postgres|\./db)[\"']" src/*-tools.ts)
report A4a "a tool file imports the database driver" '' \
  "$m"

# A4b. Only src/db.ts imports the driver as code (elsewhere: import type).
m=$(search "from[[:space:]]+[\"']postgres[\"']" src)
while IFS= read -r match; do
  [ -z "$match" ] && continue
  file="${match%%:*}"
  text="${match#*:*:}"
  if [ "$file" != "src/db.ts" ] && ! [[ "$text" =~ ^[[:space:]]*import[[:space:]]+type[[:space:]] ]]; then
    fail A4b "the postgres driver imported as code outside src/db.ts: $match"
  fi
done <<< "$m"

# A4c. Folders stay apart.
m=$(search "from[[:space:]]+[\"'](\.\./)+src/" widgets)
report A4c "widgets/ imports src/" '' \
  "$m"
m=$(search "from[[:space:]]+[\"'](\.\./)+(widgets|scripts|test|tests)/" src)
report A4c "src/ imports widgets/, scripts/, test/ or tests/" '' \
  "$m"

# A4d. No company or user in a tool's input.
m=$(search "\b(orgId|org_id|organizationId|organization_id|userId|user_id)[\"']?[[:space:]]*:[[:space:]]*z\b" src/*-tools.ts)
report A4d "a tool input field for a company or user ID (they come only from the token)" '' \
  "$m"

if [ "$failures" -gt 0 ]; then
  echo "Architecture check FAILED: $failures problem(s). See ARCHITECTURE.md."
  exit 1
fi
echo "Architecture check passed: rules A1, A2, A3, A4a, A4b, A4c and A4d (ARCHITECTURE.md)."
