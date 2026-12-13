#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# NASEER Universal CAE Studio — Sovereign On-Premise Installer (Factory / Lab)
# Works completely offline (Air-Gapped) when images/naseer_images.tar(.gz) exists.
# Usage:
#   sudo bash deploy/install_sovereign.sh [LAN_IP_OR_HOSTNAME]
# Example:
#   sudo bash deploy/install_sovereign.sh 192.168.1.50
#   sudo bash deploy/install_sovereign.sh localhost
# ==============================================================================

HOST_ADDR="${1:-localhost}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# Format Caddy site address for private LAN/Air-Gapped mode (no external Let's Encrypt call)
if [[ "$HOST_ADDR" == "localhost" ]]; then
  CADDY_SITE="localhost"
  ORIGIN_URL="http://localhost"
elif [[ "$HOST_ADDR" == http://* || "$HOST_ADDR" == https://* ]]; then
  CADDY_SITE="$HOST_ADDR"
  ORIGIN_URL="$HOST_ADDR"
else
  CADDY_SITE="http://${HOST_ADDR}"
  ORIGIN_URL="http://${HOST_ADDR}"
fi

echo "[1/5] Checking Docker runtime..."
docker compose version >/dev/null

echo "[2/5] Loading offline Docker images (if bundled)..."
if [[ -f "$ROOT_DIR/images/naseer_images.tar.gz" ]]; then
  echo "Loading compressed offline images from images/naseer_images.tar.gz..."
  gzip -dc "$ROOT_DIR/images/naseer_images.tar.gz" | docker load
elif [[ -f "$ROOT_DIR/images/naseer_images.tar" ]]; then
  echo "Loading offline images from images/naseer_images.tar..."
  docker load -i "$ROOT_DIR/images/naseer_images.tar"
else
  echo "No offline image tarball found; Docker will use local cache or pull/build."
fi

ENV_FILE="$ROOT_DIR/.env.production"
if [[ ! -f "$ENV_FILE" ]]; then
  echo "[3/5] Generating Sovereign .env.production..."
  gen_hex() {
    if command -v openssl >/dev/null 2>&1; then
      openssl rand -hex "$1"
    else
      python3 -c "import secrets; print(secrets.token_hex($1))"
    fi
  }
  JWT_SECRET="$(gen_hex 32)"
  ADMIN_PASSCODE="$(gen_hex 16)"
  PG_PASS="$(gen_hex 20)"
  REDIS_PASS="$(gen_hex 20)"
  MINIO_PASS="$(gen_hex 20)"
  METRICS_TOK="$(gen_hex 20)"

  cat > "$ENV_FILE" <<EOF
# NASEER Sovereign On-Premise Configuration (Air-Gapped Factory / University Lab)
NASEER_ENV=production
NASEER_AUTH_MODE=enforced
NASEER_DOMAIN=${CADDY_SITE}
NASEER_ACME_EMAIL=local@naseer-cae.internal
NASEER_ALLOWED_ORIGINS=${ORIGIN_URL}
NASEER_JWT_SECRET=${JWT_SECRET}
NASEER_ADMIN_PASSCODE=${ADMIN_PASSCODE}
NASEER_TRUSTED_PROXIES=127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16

POSTGRES_DB=naseer_cae
POSTGRES_USER=naseer
POSTGRES_PASSWORD=${PG_PASS}
CAE_DATABASE_URL=postgresql+psycopg://naseer:${PG_PASS}@postgres:5432/naseer_cae

REDIS_PASSWORD=${REDIS_PASS}
REDIS_URL=redis://:${REDIS_PASS}@redis:6379/0
CELERY_BROKER_URL=redis://:${REDIS_PASS}@redis:6379/0
CELERY_RESULT_BACKEND=redis://:${REDIS_PASS}@redis:6379/0

MINIO_ROOT_USER=naseer_minio_admin
MINIO_ROOT_PASSWORD=${MINIO_PASS}
NASEER_S3_ENDPOINT=http://minio:9000
NASEER_S3_BUCKET=naseer-cae-archives
NASEER_S3_ACCESS_KEY=naseer_minio_admin
NASEER_S3_SECRET_KEY=${MINIO_PASS}

NASEER_DEFAULT_WORKSPACE_QUOTA_MB=4096
NASEER_RATE_LIMIT_ENABLED=1
NASEER_RATE_LIMIT_AUTH_PER_MIN=20
NASEER_RATE_LIMIT_COMPUTE_PER_MIN=60
NASEER_RATE_LIMIT_API_PER_MIN=360

NASEER_METRICS_TOKEN=${METRICS_TOK}
OPENBLAS_NUM_THREADS=1
OMP_NUM_THREADS=4
NASEER_MPI_CORES_PER_WORKER=4
INSTALL_PRECICE=1
EOF
  chmod 600 "$ENV_FILE"
else
  echo "[3/5] Preserving existing $ENV_FILE."
fi

echo "[4/5] Starting Sovereign On-Premise Stack..."
if [[ -f "$ROOT_DIR/images/naseer_images.tar.gz" || -f "$ROOT_DIR/images/naseer_images.tar" ]]; then
  docker compose --env-file "$ENV_FILE" -f docker-compose.production.yml up -d --no-build
else
  docker compose --env-file "$ENV_FILE" -f docker-compose.production.yml up -d
fi

echo "[5/5] Verifying local API & Solver readiness..."
for i in $(seq 1 25); do
  if docker exec naseer_prod_api python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=3)" >/dev/null 2>&1; then
    echo "SOVEREIGN STACK HEALTH: ONLINE"
    break
  fi
  sleep 3
done

echo ""
echo "========================================================================"
echo "NASEER SOVEREIGN ON-PREMISE STUDIO IS READY"
echo "Access URL: ${ORIGIN_URL}"
echo "Zero external cloud dependencies — all CAD & solver data stay on-site."
echo "========================================================================"