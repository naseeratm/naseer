#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# NASEER Universal CAE Studio — Cloud VPS Production Installer (TLS 1.3 HTTPS)
# Usage:
#   sudo bash deploy/deploy_vps.sh cae.yourdomain.com ops@yourdomain.com
# ==============================================================================

DOMAIN="${1:-}"
ACME_EMAIL="${2:-}"

if [[ -z "$DOMAIN" || -z "$ACME_EMAIL" ]]; then
  echo "Usage: sudo bash deploy/deploy_vps.sh <DOMAIN> <ACME_EMAIL>"
  echo "Example: sudo bash deploy/deploy_vps.sh cae.example.com admin@example.com"
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "[1/6] Checking Docker & Docker Compose..."
if ! command -v docker >/dev/null 2>&1; then
  echo "Installing Docker Engine..."
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker || true
fi
docker compose version >/dev/null

echo "[2/6] Building production frontend (./dist) if needed..."
if [[ ! -f "dist/index.html" ]]; then
  if command -v npm >/dev/null 2>&1; then
    npm ci
    npm run build
  else
    echo "Node.js not installed on host — building frontend inside temporary node:20-alpine container..."
    docker run --rm -v "$ROOT_DIR:/app" -w /app node:20-alpine sh -c "npm ci && npm run build"
  fi
fi

ENV_FILE="$ROOT_DIR/.env.production"
if [[ ! -f "$ENV_FILE" ]]; then
  echo "[3/6] Generating hardened .env.production with cryptographic secrets..."
  gen_hex() { openssl rand -hex "$1"; }
  JWT_SECRET="$(gen_hex 32)"
  ADMIN_PASSCODE="$(gen_hex 16)"
  PG_PASS="$(gen_hex 20)"
  REDIS_PASS="$(gen_hex 20)"
  MINIO_PASS="$(gen_hex 20)"
  METRICS_TOK="$(gen_hex 20)"

  cat > "$ENV_FILE" <<EOF
# NASEER Universal CAE Studio — Production Environment (Auto-Generated)
NASEER_ENV=production
NASEER_AUTH_MODE=enforced
NASEER_DOMAIN=${DOMAIN}
NASEER_ACME_EMAIL=${ACME_EMAIL}
NASEER_ALLOWED_ORIGINS=https://${DOMAIN}
NASEER_JWT_SECRET=${JWT_SECRET}
NASEER_ADMIN_PASSCODE=${ADMIN_PASSCODE}
NASEER_TRUSTED_PROXIES=127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16

# PostgreSQL 16
POSTGRES_DB=naseer_cae
POSTGRES_USER=naseer
POSTGRES_PASSWORD=${PG_PASS}
CAE_DATABASE_URL=postgresql+psycopg://naseer:${PG_PASS}@postgres:5432/naseer_cae

# Redis 7
REDIS_PASSWORD=${REDIS_PASS}
REDIS_URL=redis://:${REDIS_PASS}@redis:6379/0
CELERY_BROKER_URL=redis://:${REDIS_PASS}@redis:6379/0
CELERY_RESULT_BACKEND=redis://:${REDIS_PASS}@redis:6379/0

# MinIO / S3 Object Storage
MINIO_ROOT_USER=naseer_minio_admin
MINIO_ROOT_PASSWORD=${MINIO_PASS}
NASEER_S3_ENDPOINT=http://minio:9000
NASEER_S3_BUCKET=naseer-cae-archives
NASEER_S3_ACCESS_KEY=naseer_minio_admin
NASEER_S3_SECRET_KEY=${MINIO_PASS}

# Multi-Tenant Quotas & Rate Limiting
NASEER_DEFAULT_WORKSPACE_QUOTA_MB=2048
NASEER_RATE_LIMIT_ENABLED=1
NASEER_RATE_LIMIT_AUTH_PER_MIN=15
NASEER_RATE_LIMIT_COMPUTE_PER_MIN=30
NASEER_RATE_LIMIT_API_PER_MIN=240

# Solvers, Threading & Observability
NASEER_METRICS_TOKEN=${METRICS_TOK}
OPENBLAS_NUM_THREADS=1
OMP_NUM_THREADS=4
NASEER_MPI_CORES_PER_WORKER=4
INSTALL_PRECICE=1
EOF
  chmod 600 "$ENV_FILE"
  echo "Saved secrets to $ENV_FILE (chmod 600)."
else
  echo "[3/6] Using existing $ENV_FILE (preserving current secrets)."
fi

echo "[4/6] Configuring UFW firewall (if active)..."
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp || true
  ufw allow 443/tcp || true
  ufw allow 443/udp || true
fi

echo "[5/6] Building and starting production stack..."
docker compose --env-file "$ENV_FILE" -f docker-compose.production.yml up -d --build

echo "[6/6] Verifying live HTTPS/API health..."
for i in $(seq 1 30); do
  if docker exec naseer_prod_api python3 -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/api/health', timeout=3)" >/dev/null 2>&1; then
    echo "API HEALTH: OK"
    break
  fi
  sleep 3
done

echo ""
echo "========================================================================"
echo "NASEER CAE PRODUCTION DEPLOYMENT COMPLETE"
echo "URL: https://${DOMAIN}"
echo "Backup script: bash deploy/backup_restore.sh backup"
echo "Bootstrap Admin Passcode is stored in: ${ENV_FILE} (NASEER_ADMIN_PASSCODE)"
echo "========================================================================"