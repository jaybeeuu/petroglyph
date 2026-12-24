#!/usr/bin/env bash
# Provision Petroglyph application infrastructure with Terraform.
#
# Runs terraform init (wiring the S3 remote backend), selects or creates the
# target workspace, runs a plan (aborting if any destroys are detected), and
# applies.  Optionally runs a post-apply verification of expected resources.
#
# The Lambda deployment artifacts are read from the target workspace's state, so
# an apply that is not about Lambda code leaves every deployed function alone.
# Pass an artifact flag only to change one deliberately; the apply is refused if
# the resolved values would blank a deployed function or point it at the
# placeholder zip.
#
# Run `./scripts/bootstrap.sh` once before this script to ensure the remote
# backend S3 bucket, DynamoDB lock table, and Lambda artifact bucket exist.
#
# Usage:
#   ./tf-apply.sh [--profile <aws-profile>] [--workspace <terraform-workspace>]
#                 [--api-zip-bucket <bucket>] [--api-zip-key <key>]
#                 [--zip-var <variable>=<value>]...
#
# Defaults:
#   --profile    petroglyph-admin
#   --workspace  production

set -euo pipefail

# ── Defaults ────────────────────────────────────────────────────────────────

PROFILE="petroglyph-admin"
WORKSPACE="production"
REGION="eu-west-2"
ZIP_OVERRIDES=()

# ── Argument parsing ─────────────────────────────────────────────────────────

while [[ $# -gt 0 ]]; do
  case "$1" in
    --profile)        PROFILE="$2";  shift 2 ;;
    --workspace)      WORKSPACE="$2"; shift 2 ;;
    --api-zip-bucket) ZIP_OVERRIDES+=("api_zip_s3_bucket=$2"); shift 2 ;;
    --api-zip-key)    ZIP_OVERRIDES+=("api_zip_s3_key=$2");    shift 2 ;;
    --zip-var)        ZIP_OVERRIDES+=("$2"); shift 2 ;;
    *) echo "Unknown argument: $1" >&2; exit 1 ;;
  esac
done

AWS="aws --profile $PROFILE --region $REGION"
export AWS_PAGER=""

# ── Helpers ───────────────────────────────────────────────────────────────────

info()    { echo "▶  $*"; }
success() { echo "✓  $*"; }
fail()    { echo "✗  $*" >&2; exit 1; }

assert_contains() {
  local label="$1" needle="$2" haystack="$3"
  if echo "$haystack" | grep -q "$needle"; then
    success "$label"
  else
    fail "$label — '$needle' not found in output"
  fi
}

# ── Resolve backend resources from AWS ───────────────────────────────────────

info "Resolving backend resources (profile: $PROFILE)..."
ACCOUNT_ID=$($AWS sts get-caller-identity --query Account --output text 2>/dev/null) \
  || fail "Cannot authenticate with profile '$PROFILE'. Run: aws sso login --profile $PROFILE"
success "Authenticated — account $ACCOUNT_ID"

TF_STATE_BUCKET="petroglyph-terraform-state-${ACCOUNT_ID}"
DYNAMODB_LOCK_TABLE="petroglyph-terraform-locks"
TF_STATE_KEY="petroglyph/terraform.tfstate"
LAMBDA_ARTIFACT_BUCKET="petroglyph-lambda-artifacts-${ACCOUNT_ID}"

# ── Terraform init ────────────────────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
INFRA_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
cd "$INFRA_DIR"

info "Running terraform init..."
AWS_PROFILE="$PROFILE" terraform init \
  -backend-config="bucket=$TF_STATE_BUCKET" \
  -backend-config="key=$TF_STATE_KEY" \
  -backend-config="region=$REGION" \
  -backend-config="dynamodb_table=$DYNAMODB_LOCK_TABLE" \
  -backend-config="encrypt=true" \
  -reconfigure
success "Terraform init complete"

# ── Workspace ─────────────────────────────────────────────────────────────────

info "Selecting workspace: $WORKSPACE..."
AWS_PROFILE="$PROFILE" terraform workspace select "$WORKSPACE" 2>/dev/null \
  || AWS_PROFILE="$PROFILE" terraform workspace new "$WORKSPACE"
success "Workspace: $WORKSPACE"

# ── Lambda artifact variables ─────────────────────────────────────────────────
#
# Terraform defaults every artifact variable but the API's to "", which disables
# the function, and the API's to nothing at all. Resolve each one from the
# workspace's own state so the apply preserves what is deployed, and refuse to
# continue if that resolution would damage a running function.

info "Resolving Lambda artifacts from workspace state..."
STATE_FILE=$(mktemp)
RESOLVE_LOG=$(mktemp)
trap 'rm -f "$STATE_FILE" "$RESOLVE_LOG"' EXIT
AWS_PROFILE="$PROFILE" terraform show -json > "$STATE_FILE" 2>/dev/null || true

SET_ARGS=()
for override in ${ZIP_OVERRIDES[@]+"${ZIP_OVERRIDES[@]}"}; do
  SET_ARGS+=(--set "$override")
done

if ! RESOLVED_VARS=$(node "$SCRIPT_DIR/resolve-lambda-artifact-vars.mjs" \
    --state "$STATE_FILE" \
    --artifact-bucket "$LAMBDA_ARTIFACT_BUCKET" \
    ${SET_ARGS[@]+"${SET_ARGS[@]}"} 2>"$RESOLVE_LOG"); then
  RESOLVE_ERROR=$(cat "$RESOLVE_LOG")
  fail "${RESOLVE_ERROR:-Refusing to apply: could not resolve the Lambda artifacts from state}"
fi
success "Lambda artifacts preserved"

VAR_ARGS=()
while IFS= read -r var_arg; do
  if [[ -n "$var_arg" ]]; then
    VAR_ARGS+=("$var_arg")
  fi
done <<< "$RESOLVED_VARS"

# ── Plan (abort on destroys) ──────────────────────────────────────────────────

info "Running terraform plan..."
PLAN_OUT=$(AWS_PROFILE="$PROFILE" terraform plan \
  ${VAR_ARGS[@]+"${VAR_ARGS[@]}"} \
  -no-color 2>&1)

if echo "$PLAN_OUT" | grep -qE "[1-9][0-9]* to destroy"; then
  fail "Plan contains destroys — aborting. Review the plan:\n$PLAN_OUT"
fi
success "Plan contains no destroys"

# ── Apply ─────────────────────────────────────────────────────────────────────

info "Running terraform apply..."
AWS_PROFILE="$PROFILE" terraform apply \
  ${VAR_ARGS[@]+"${VAR_ARGS[@]}"} \
  -auto-approve
success "Apply complete"

# ── Verification ──────────────────────────────────────────────────────────────

info "Running verification checks..."

TABLES=$($AWS dynamodb list-tables --query 'TableNames[?contains(@, `petroglyph`)]' --output text)
for table in \
  "petroglyph-file-records-${WORKSPACE}" \
  "petroglyph-refresh-tokens-${WORKSPACE}" \
  "petroglyph-sync-profiles-${WORKSPACE}" \
  "petroglyph-users-${WORKSPACE}"; do
  assert_contains "DynamoDB table: $table" "$table" "$TABLES"
done

$AWS s3api head-bucket --bucket "petroglyph-staged-pdfs-${WORKSPACE}" \
  && success "S3 bucket: petroglyph-staged-pdfs-${WORKSPACE}" \
  || fail "S3 bucket not found: petroglyph-staged-pdfs-${WORKSPACE}"

LIFECYCLE=$($AWS s3api get-bucket-lifecycle-configuration \
  --bucket "petroglyph-staged-pdfs-${WORKSPACE}" --output text 2>&1)
assert_contains "S3 lifecycle rule enabled" "Enabled" "$LIFECYCLE"

EXPECTED_SSM_PARAMETERS=(
  "github/client-id"
  "github/client-secret"
  "jwt/private-key"
  "jwt/public-key"
  "onedrive/client-id"
  "onedrive/client-secret"
)

PARAMS=$($AWS ssm get-parameters-by-path \
  --path "/petroglyph/${WORKSPACE}/" --recursive \
  --query 'Parameters[].Name' --output text)
for param in "${EXPECTED_SSM_PARAMETERS[@]}"; do
  assert_contains "SSM parameter: /petroglyph/${WORKSPACE}/${param}" \
    "/petroglyph/${WORKSPACE}/${param}" "$PARAMS"
done

PARAM_COUNT=$(echo "$PARAMS" | wc -w)
if [[ "$PARAM_COUNT" -eq "${#EXPECTED_SSM_PARAMETERS[@]}" ]]; then
  success "SSM parameter count: $PARAM_COUNT (all live parameters present, no extras)"
else
  fail "SSM parameter count: expected ${#EXPECTED_SSM_PARAMETERS[@]}, got $PARAM_COUNT"
fi

for role in \
  "petroglyph-api-${WORKSPACE}" \
  "petroglyph-ingest-onedrive-${WORKSPACE}" \
  "petroglyph-processor-${WORKSPACE}"; do
  $AWS iam get-role --role-name "$role" --query 'Role.RoleName' --output text &>/dev/null \
    && success "IAM role: $role" \
    || fail "IAM role not found: $role"
done

# ── Done ──────────────────────────────────────────────────────────────────────

echo ""
echo "════════════════════════════════════════════════════════"
echo "  Apply complete — workspace: $WORKSPACE"
echo "════════════════════════════════════════════════════════"
