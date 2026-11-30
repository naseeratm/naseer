#!/usr/bin/env bash
# ==============================================================================
# NASEER Universal CAE Studio — Post-Deployment Production Smoke Test
# Verifies /api/health, /api/health/ready, /api/metrics, HTTP security headers,
# and strict RBAC rejection (HTTP 401) of unauthenticated protected requests.
#
# Usage:
#   bash scripts/verify-production-stack.sh https://cae.example.com
# ==============================================================================
set -euo pipefail

BASE_URL="${1:-http://127.0.0.1:8000}"
BASE_URL="${BASE_URL%/}"
METRICS_TOKEN="${NASEER_METRICS_TOKEN:-}"

echo "[NASEER Verify] Probing production stack at ${BASE_URL}"

# 1. Liveness / Health + Security Headers
HEADERS_FILE="$(mktemp)"
trap 'rm -f "${HEADERS_FILE}"' EXIT

HTTP_CODE="$(curl -sS -D "${HEADERS_FILE}" -o /dev/null -w '%{http_code}' "${BASE_URL}/api/health")"
if [[ "${HTTP_CODE}" != "200" ]]; then
  echo "[FAIL] GET /api/health returned HTTP ${HTTP_CODE} (expected 200)" >&2
  exit 1
fi
echo "[PASS] GET /api/health -> HTTP 200"

for hdr in "x-content-type-options: nosniff" "x-frame-options: deny" "referrer-policy: strict-origin-when-cross-origin"; do
  if ! grep -iq "${hdr}" "${HEADERS_FILE}"; then
    echo "[FAIL] Missing required security header: ${hdr}" >&2
    exit 1
  fi
done
echo "[PASS] Required commercial security headers verified"

# 2. Readiness Probe (DB + Redis + >=1 Worker)
READY_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/health/ready")"
if [[ "${READY_CODE}" != "200" ]]; then
  echo "[FAIL] GET /api/health/ready returned HTTP ${READY_CODE} (expected 200)" >&2
  exit 1
fi
echo "[PASS] GET /api/health/ready -> HTTP 200 (DB, Redis, and Worker ready)"

# 3. Prometheus Metrics Exposition
METRICS_ARGS=()
if [[ -n "${METRICS_TOKEN}" ]]; then
  METRICS_ARGS+=(-H "Authorization: Bearer ${METRICS_TOKEN}")
fi
METRICS_BODY="$(curl -fsS "${METRICS_ARGS[@]}" "${BASE_URL}/api/metrics")"
if ! grep -q "naseer_workers_online" <<< "${METRICS_BODY}" || ! grep -q "naseer_jobs_total" <<< "${METRICS_BODY}"; then
  echo "[FAIL] GET /api/metrics missing expected Prometheus metric families" >&2
  exit 1
fi
echo "[PASS] GET /api/metrics -> Prometheus metrics verified"

# 4. Enforced RBAC Check (unauthenticated protected route must return 401)
UNAUTH_CODE="$(curl -sS -o /dev/null -w '%{http_code}' "${BASE_URL}/api/jobs")"
if [[ "${UNAUTH_CODE}" != "401" ]]; then
  echo "[FAIL] Unauthenticated GET /api/jobs returned HTTP ${UNAUTH_CODE} (expected 401 in enforced production mode)" >&2
  exit 1
fi
echo "[PASS] Enforced RBAC verified (unauthenticated /api/jobs -> HTTP 401)"

echo "[NASEER Verify] All production launch checks PASSED."
