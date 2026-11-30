#!/usr/bin/env bash
# ==============================================================================
# NASEER Universal CAE Studio — Verified Production Restore Script (Directive 12)
# Strictly verifies SHA-256 integrity (MANIFEST.sha256) BEFORE touching
# PostgreSQL or object storage. Aborts immediately on any checksum mismatch.
#
# Usage:
#   bash scripts/restore-production.sh /path/to/backups/20261130T120000Z
# ==============================================================================
set -euo pipefail

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <snapshot_directory>" >&2
  exit 2
fi

SNAPSHOT_DIR="$1"
COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.production.yml}"
ENV_FILE="${ENV_FILE:-.env.production}"

if [[ ! -d "${SNAPSHOT_DIR}" ]]; then
  echo "[NASEER Restore] ERROR: Snapshot directory does not exist: ${SNAPSHOT_DIR}" >&2
  exit 1
fi

if [[ ! -f "${SNAPSHOT_DIR}/MANIFEST.sha256" ]]; then
  echo "[NASEER Restore] ERROR: Missing MANIFEST.sha256 in ${SNAPSHOT_DIR}. Aborting restore." >&2
  exit 1
fi

echo "[NASEER Restore] Verifying cryptographic checksums (sha256sum -c MANIFEST.sha256)..."
if ! (cd "${SNAPSHOT_DIR}" && sha256sum -c MANIFEST.sha256); then
  echo "[NASEER Restore] CRITICAL: Checksum verification FAILED. Aborting immediately without modifying production data." >&2
  exit 1
fi
echo "[NASEER Restore] Checksum verification PASSED."

if [[ -f "${ENV_FILE}" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "${ENV_FILE}"
  set +a
fi

POSTGRES_DB="${POSTGRES_DB:-naseer_cae}"
POSTGRES_USER="${POSTGRES_USER:-naseer}"

if [[ -f "${SNAPSHOT_DIR}/postgres.dump" ]]; then
  echo "[NASEER Restore] Restoring PostgreSQL database '${POSTGRES_DB}'..."
  docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" exec -T postgres \
    pg_restore --clean --if-exists --no-owner -U "${POSTGRES_USER}" -d "${POSTGRES_DB}" \
    < "${SNAPSHOT_DIR}/postgres.dump"
fi

if [[ -f "${SNAPSHOT_DIR}/minio_data.tar.gz" ]]; then
  echo "[NASEER Restore] Restoring MinIO object storage volume..."
  docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" exec -T minio \
    tar -xzf - -C /data \
    < "${SNAPSHOT_DIR}/minio_data.tar.gz"
fi

if [[ -f "${SNAPSHOT_DIR}/shared_jobs.tar.gz" ]]; then
  echo "[NASEER Restore] Restoring shared workspace job archives..."
  docker compose -f "${COMPOSE_FILE}" --env-file "${ENV_FILE}" exec -T api \
    tar -xzf - -C /shared_jobs \
    < "${SNAPSHOT_DIR}/shared_jobs.tar.gz"
fi

echo "[NASEER Restore] Production restore completed successfully from ${SNAPSHOT_DIR}."
