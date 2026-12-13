#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# NASEER Universal CAE Studio — Production Backup & Restore Utility
# Usage:
#   bash deploy/backup_restore.sh backup [BACKUP_DIR] [RETENTION_DAYS]
#   bash deploy/backup_restore.sh restore <POSTGRES_SQL_GZ> [MINIO_TAR_GZ]
# ==============================================================================

CMD="${1:-}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT_DIR/.env.production"

if [[ -f "$ENV_FILE" ]]; then
  set -a
  # shellcheck disable=SC1090
  source "$ENV_FILE"
  set +a
fi

PG_DB="${POSTGRES_DB:-naseer_cae}"
PG_USER="${POSTGRES_USER:-naseer}"

case "$CMD" in
  backup)
    BACKUP_DIR="${2:-$ROOT_DIR/backups}"
    RETENTION_DAYS="${3:-14}"
    STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
    mkdir -p "$BACKUP_DIR"

    PG_OUT="$BACKUP_DIR/postgres_${PG_DB}_${STAMP}.sql.gz"
    MINIO_OUT="$BACKUP_DIR/minio_data_${STAMP}.tar.gz"
    MANIFEST="$BACKUP_DIR/backup_${STAMP}.sha256"

    echo "[1/3] Dumping PostgreSQL database ($PG_DB)..."
    docker exec naseer_prod_postgres pg_dump -U "$PG_USER" -d "$PG_DB" --clean --if-exists | gzip -9 > "$PG_OUT"

    echo "[2/3] Archiving MinIO object storage volume..."
    MINIO_VOL="$(docker inspect naseer_prod_minio --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}')"
    if [[ -n "$MINIO_VOL" ]]; then
      docker run --rm -v "${MINIO_VOL}:/data:ro" -v "${BACKUP_DIR}:/backup" alpine:3.20 \
        tar czf "/backup/$(basename "$MINIO_OUT")" -C /data .
    else
      echo "WARN: Could not detect MinIO volume; skipping object storage archive."
      MINIO_OUT=""
    fi

    echo "[3/3] Generating SHA-256 integrity manifest & pruning old backups (>${RETENTION_DAYS}d)..."
    if [[ -n "$MINIO_OUT" ]]; then
      sha256sum "$PG_OUT" "$MINIO_OUT" > "$MANIFEST"
    else
      sha256sum "$PG_OUT" > "$MANIFEST"
    fi
    find "$BACKUP_DIR" -type f \( -name "postgres_*.sql.gz" -o -name "minio_data_*.tar.gz" -o -name "backup_*.sha256" \) -mtime +"$RETENTION_DAYS" -delete || true

    echo "BACKUP COMPLETE:"
    cat "$MANIFEST"
    ;;

  restore)
    PG_FILE="${2:-}"
    MINIO_FILE="${3:-}"
    if [[ -z "$PG_FILE" || ! -f "$PG_FILE" ]]; then
      echo "Usage: bash deploy/backup_restore.sh restore <POSTGRES_SQL_GZ> [MINIO_TAR_GZ]"
      exit 1
    fi

    echo "[1/2] Restoring PostgreSQL database ($PG_DB) from $PG_FILE..."
    gzip -dc "$PG_FILE" | docker exec -i naseer_prod_postgres psql -U "$PG_USER" -d "$PG_DB"

    if [[ -n "$MINIO_FILE" && -f "$MINIO_FILE" ]]; then
      echo "[2/2] Restoring MinIO object storage from $MINIO_FILE..."
      MINIO_VOL="$(docker inspect naseer_prod_minio --format '{{range .Mounts}}{{if eq .Destination "/data"}}{{.Name}}{{end}}{{end}}')"
      MINIO_DIR="$(cd "$(dirname "$MINIO_FILE")" && pwd)"
      MINIO_BASE="$(basename "$MINIO_FILE")"
      docker run --rm -v "${MINIO_VOL}:/data" -v "${MINIO_DIR}:/backup:ro" alpine:3.20 \
        sh -c "rm -rf /data/* && tar xzf /backup/${MINIO_BASE} -C /data"
      docker restart naseer_prod_minio
    else
      echo "[2/2] No MinIO archive provided; skipped object storage restore."
    fi

    echo "RESTORE COMPLETE."
    ;;

  *)
    echo "Usage:"
    echo "  bash deploy/backup_restore.sh backup [BACKUP_DIR] [RETENTION_DAYS]"
    echo "  bash deploy/backup_restore.sh restore <POSTGRES_SQL_GZ> [MINIO_TAR_GZ]"
    exit 1
    ;;
esac