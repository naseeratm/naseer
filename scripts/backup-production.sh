#!/usr/bin/env bash
# ==============================================================================
# NASEER Universal CAE Studio — Automated Production Backup Script (Directive 12)
# Backs up PostgreSQL (custom binary dump), MinIO/shared workspace archives,
# generates SHA-256 manifest checksums, prunes expired snapshots, and optionally
# mirrors off-site to S3.
# ==============================================================================
set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.production.yml}"
ENV_FILE="${ENV_FILE:-.env.production}"
BACKUP_ROOT="${BACKUP_ROOT:-./backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
BACKUP_S3_URI="${BACKUP_S3_URI:-}"

if [[ -f "${ENV_FILE}" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "${ENV_FILE}"
  set +a
fi

POSTGRES_DB="${POSTGRES_DB:-naseer_cae}"
POSTGRES_USER="${POSTGRES_USER:-naseer}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
SNAPSHOT_DIR="${BACKUP_ROOT}/${TIMESTAMP}"

mkdir -p "${SNAPSHOT_DIR}"

echo "[NASEER Backup] Starting snapshot ${TIMESTAMP} -> ${SNAPSHOT_DIR}"

# 1. PostgreSQL consistent binary dump (-Fc)
echo "[NASEER Backup] Dumping PostgreSQL database '${POSTGRES_DB}'..."
docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" exec -T postgres \
  pg_dump -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" -Fc \
  > "${SNAPSHOT_DIR}/postgres.dump"

# 2. MinIO object storage archive (tar.gz)
echo "[NASEER Backup] Archiving MinIO object storage volume..."
docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" exec -T minio \
  tar -czf - -C /data . \
  > "${SNAPSHOT_DIR}/minio_data.tar.gz"

# 3. Shared workspace / solver case metadata archive (optional if volume present)
if docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" ps -q api >/dev/null 2>&1; then
  echo "[NASEER Backup] Archiving shared workspace artifacts..."
  docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" exec -T api \
    tar -czf - -C /shared_jobs . \
    > "${SNAPSHOT_DIR}/shared_jobs.tar.gz"
fi

# 4. Generate cryptographic SHA-256 integrity manifest
echo "[NASEER Backup] Generating MANIFEST.sha256 checksums..."
(
  cd "${SNAPSHOT_DIR}"
  sha256sum -- *.dump *.tar.gz > MANIFEST.sha256
)

# Verify generated manifest immediately
(
  cd "${SNAPSHOT_DIR}"
  sha256sum -c MANIFEST.sha256
)

# 5. Optional off-site S3 sync
if [[ -n "${BACKUP_S3_URI}" ]]; then
  if command -v aws >/dev/null 2>&1; then
    echo "[NASEER Backup] Syncing snapshot to off-site S3: ${BACKUP_S3_URI}/${TIMESTAMP}/"
    aws s3 sync "${SNAPSHOT_DIR}" "${BACKUP_S3_URI%/}/${TIMESTAMP}/" --only-show-errors
  else
    echo "[NASEER Backup] WARNING: BACKUP_S3_URI set but 'aws' CLI not installed; skipping off-site sync." >&2
  fi
fi

# 6. Prune local snapshots older than RETENTION_DAYS
if [[ "${RETENTION_DAYS}" =~ ^[0-9]+$ ]] && [[ "${RETENTION_DAYS}" -gt 0 ]]; then
  echo "[NASEER Backup] Pruning backups older than ${RETENTION_DAYS} days in ${BACKUP_ROOT}..."
  find "${BACKUP_ROOT}" -mindepth 1 -maxdepth 1 -type d -mtime +"${RETENTION_DAYS}" -exec rm -rf {} +
fi

echo "[NASEER Backup] Completed cleanly: ${SNAPSHOT_DIR}"
