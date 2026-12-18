"""
Enterprise Object Storage Service (S3 / MinIO / Local Archive) for NASEER CAE Studio.

Zero-Mock / Real Execution:
- When NASEER_S3_BUCKET is configured, connects to real AWS S3 or self-hosted MinIO via boto3.
- When NASEER_S3_BUCKET is unset, stores verifiable SHA-256 ZIP archives on the local archive volume.
- Strict path confinement ensures only directories inside approved CAE job roots can be archived.
- Secret keys are read strictly from server environment variables and NEVER returned in status payloads.
"""

from __future__ import annotations

import hashlib
import os
import re
import tempfile
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


SAFE_TASK_ID_PATTERN = re.compile(r"^[A-Za-z0-9._\-]{1,128}$")
SAFE_WORKSPACE_ID_PATTERN = re.compile(r"^[A-Za-z0-9._\-]{1,64}$")
SAFE_KEY_SEGMENT_PATTERN = re.compile(r"^[A-Za-z0-9._\-]{1,160}$")


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


class ObjectStorageError(Exception):
    def __init__(self, status_code: int, detail: str):
        super().__init__(detail)
        self.status_code = status_code
        self.detail = detail


class ObjectStorageService:
    def __init__(self, local_archive_dir: Optional[str] = None):
        default_archive = os.getenv("NASEER_LOCAL_ARCHIVE_DIR") or str(
            Path(os.getenv("CAE_WORK_DIR", "/tmp/naseer_cae_jobs")) / "_archives"
        )
        self.local_archive_dir = Path(local_archive_dir or default_archive).resolve()
        self.local_archive_dir.mkdir(parents=True, exist_ok=True)

    @staticmethod
    def _s3_config() -> Dict[str, str]:
        return {
            "bucket": (os.getenv("NASEER_S3_BUCKET") or "").strip(),
            "endpoint": (os.getenv("NASEER_S3_ENDPOINT") or "").strip(),
            "region": (os.getenv("NASEER_S3_REGION") or "us-east-1").strip(),
            "access_key": (os.getenv("NASEER_S3_ACCESS_KEY") or "").strip(),
            "secret_key": (os.getenv("NASEER_S3_SECRET_KEY") or "").strip(),
        }

    def _create_boto_client(self):
        cfg = self._s3_config()
        try:
            import boto3
            from botocore.config import Config
        except ImportError as exc:
            raise ObjectStorageError(
                503,
                "boto3 is not installed in this Python runtime. Install boto3>=1.34.0 to enable S3/MinIO archiving.",
            ) from exc

        kwargs: Dict[str, Any] = {
            "service_name": "s3",
            "region_name": cfg["region"] or "us-east-1",
            "config": Config(connect_timeout=4, read_timeout=15, retries={"max_attempts": 2}),
        }
        if cfg["endpoint"]:
            kwargs["endpoint_url"] = cfg["endpoint"]
        if cfg["access_key"] and cfg["secret_key"]:
            kwargs["aws_access_key_id"] = cfg["access_key"]
            kwargs["aws_secret_access_key"] = cfg["secret_key"]
        return boto3.client(**kwargs)

    def status(self) -> Dict[str, Any]:
        cfg = self._s3_config()
        bucket = cfg["bucket"]
        try:
            import boto3  # noqa: F401
            boto3_installed = True
        except ImportError:
            boto3_installed = False

        if not bucket:
            return {
                "backend": "local",
                "configured": True,
                "reachable": self.local_archive_dir.exists(),
                "bucket": None,
                "endpoint": None,
                "region": None,
                "local_archive_dir": str(self.local_archive_dir),
                "boto3_installed": boto3_installed,
                "message": "Local archive volume active. Configure NASEER_S3_BUCKET to stream case packs to S3/MinIO.",
            }

        reachable = False
        message = "S3/MinIO bucket configured."
        if not boto3_installed:
            message = "NASEER_S3_BUCKET is set, but boto3 is not installed in this environment."
        else:
            try:
                client = self._create_boto_client()
                client.head_bucket(Bucket=bucket)
                reachable = True
                message = f"Connected to real S3/MinIO bucket '{bucket}'."
            except Exception as exc:
                message = f"S3/MinIO bucket probe failed: {exc}"

        return {
            "backend": "s3",
            "configured": True,
            "reachable": reachable,
            "bucket": bucket,
            "endpoint": cfg["endpoint"] or "https://s3.amazonaws.com",
            "region": cfg["region"],
            "local_archive_dir": str(self.local_archive_dir),
            "boto3_installed": boto3_installed,
            "message": message,
        }

    @staticmethod
    def _validate_case_dir(case_dir: Path, allowed_roots: List[Path]) -> Path:
        resolved = case_dir.resolve()
        if not resolved.exists() or not resolved.is_dir():
            raise ObjectStorageError(404, "Simulation case directory does not exist on disk.")
        confined = False
        for root in allowed_roots:
            try:
                if resolved.is_relative_to(root.resolve()):
                    confined = True
                    break
            except Exception:
                continue
        if not confined:
            raise ObjectStorageError(403, "Case directory is outside the approved CAE storage root.")
        return resolved

    def _zip_directory(self, source_dir: Path, destination_zip: Path) -> int:
        file_count = 0
        with zipfile.ZipFile(destination_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for item in sorted(source_dir.rglob("*")):
                if item.is_file() and not item.is_symlink():
                    rel = item.relative_to(source_dir)
                    zf.write(item, arcname=str(rel))
                    file_count += 1
        return file_count

    def archive_case_directory(
        self,
        *,
        task_id: str,
        case_dir: str,
        allowed_roots: List[Path],
    ) -> Dict[str, Any]:
        if not SAFE_TASK_ID_PATTERN.match(task_id or ""):
            raise ObjectStorageError(422, "Invalid task_id for archive packaging.")

        resolved_dir = self._validate_case_dir(Path(case_dir), allowed_roots)
        cfg = self._s3_config()
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        archive_name = f"{task_id}_{timestamp}.zip"

        if cfg["bucket"]:
            client = self._create_boto_client()
            with tempfile.TemporaryDirectory(prefix="naseer_archive_") as tmp_dir:
                tmp_zip = Path(tmp_dir) / archive_name
                file_count = self._zip_directory(resolved_dir, tmp_zip)
                sha256 = _sha256_file(tmp_zip)
                size_bytes = tmp_zip.stat().st_size
                object_key = f"cases/{archive_name}"
                try:
                    client.upload_file(
                        str(tmp_zip),
                        cfg["bucket"],
                        object_key,
                        ExtraArgs={
                            "ContentType": "application/zip",
                            "Metadata": {
                                "task-id": task_id,
                                "sha256": sha256,
                                "file-count": str(file_count),
                            },
                        },
                    )
                except Exception as exc:
                    raise ObjectStorageError(502, f"S3/MinIO upload failed: {exc}") from exc

            return {
                "backend": "s3",
                "task_id": task_id,
                "archive_name": archive_name,
                "uri": f"s3://{cfg['bucket']}/{object_key}",
                "size_bytes": size_bytes,
                "file_count": file_count,
                "sha256": sha256,
                "created_at": datetime.now(timezone.utc).isoformat(),
            }

        dest_zip = (self.local_archive_dir / archive_name).resolve()
        if not dest_zip.is_relative_to(self.local_archive_dir):
            raise ObjectStorageError(403, "Invalid archive destination path.")
        file_count = self._zip_directory(resolved_dir, dest_zip)
        sha256 = _sha256_file(dest_zip)
        size_bytes = dest_zip.stat().st_size
        return {
            "backend": "local",
            "task_id": task_id,
            "archive_name": archive_name,
            "uri": str(dest_zip),
            "size_bytes": size_bytes,
            "file_count": file_count,
            "sha256": sha256,
            "created_at": datetime.now(timezone.utc).isoformat(),
        }

    def list_archives(self, limit: int = 50) -> List[Dict[str, Any]]:
        safe_limit = max(1, min(int(limit), 200))
        cfg = self._s3_config()
        if cfg["bucket"]:
            try:
                client = self._create_boto_client()
                resp = client.list_objects_v2(Bucket=cfg["bucket"], Prefix="cases/", MaxKeys=safe_limit)
                items = []
                for obj in sorted(
                    resp.get("Contents", []),
                    key=lambda x: x.get("LastModified", datetime.min.replace(tzinfo=timezone.utc)),
                    reverse=True,
                ):
                    key = obj["Key"]
                    items.append(
                        {
                            "backend": "s3",
                            "archive_name": Path(key).name,
                            "uri": f"s3://{cfg['bucket']}/{key}",
                            "size_bytes": int(obj.get("Size", 0)),
                            "created_at": obj["LastModified"].isoformat() if obj.get("LastModified") else None,
                        }
                    )
                return items[:safe_limit]
            except Exception:
                return []

        items: List[Dict[str, Any]] = []
        if self.local_archive_dir.exists():
            zips = sorted(
                self.local_archive_dir.glob("*.zip"),
                key=lambda p: p.stat().st_mtime,
                reverse=True,
            )
            for path in zips[:safe_limit]:
                stat = path.stat()
                items.append(
                    {
                        "backend": "local",
                        "archive_name": path.name,
                        "uri": str(path),
                        "size_bytes": stat.st_size,
                        "created_at": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
                    }
                )
        return items

    def prune_old_archives(
        self,
        *,
        max_age_days: int = 30,
        dry_run: bool = False,
        allowed_prefixes: Optional[List[str]] = None,
        workspace_id: Optional[str] = None,
    ) -> Dict[str, Any]:
        """Prune archived case ZIPs older than ``max_age_days`` from S3/MinIO or local archive dir."""
        safe_days = max(1, int(max_age_days))
        cutoff_ts = datetime.now(timezone.utc).timestamp() - (safe_days * 86400)
        ws_marker = f"/{workspace_id.strip()}/" if workspace_id and workspace_id.strip() else None

        def _matches_scope(uri: str, archive_name: str) -> bool:
            if allowed_prefixes is None and ws_marker is None:
                return True
            if ws_marker and ws_marker in uri:
                return True
            if allowed_prefixes and any(archive_name.startswith(p) for p in allowed_prefixes):
                return True
            return False

        cfg = self._s3_config()
        if cfg["bucket"]:
            try:
                client = self._create_boto_client()
                paginator = client.get_paginator("list_objects_v2")
                to_delete: List[Dict[str, Any]] = []
                for page in paginator.paginate(Bucket=cfg["bucket"], Prefix="cases/"):
                    for obj in page.get("Contents", []):
                        key = str(obj.get("Key") or "")
                        lm = obj.get("LastModified")
                        if not key or lm is None:
                            continue
                        lm_dt = lm if lm.tzinfo is not None else lm.replace(tzinfo=timezone.utc)
                        if lm_dt.timestamp() > cutoff_ts:
                            continue
                        archive_name = Path(key).name
                        uri = f"s3://{cfg['bucket']}/{key}"
                        if not _matches_scope(uri, archive_name):
                            continue
                        to_delete.append({"key": key, "archive_name": archive_name, "size_bytes": int(obj.get("Size", 0))})
                if not dry_run and to_delete:
                    for i in range(0, len(to_delete), 1000):
                        chunk = [{"Key": item["key"]} for item in to_delete[i : i + 1000]]
                        client.delete_objects(Bucket=cfg["bucket"], Delete={"Objects": chunk})
                return {
                    "backend": "s3",
                    "dry_run": dry_run,
                    "max_age_days": safe_days,
                    "pruned_count": len(to_delete),
                    "freed_bytes": sum(item["size_bytes"] for item in to_delete),
                    "pruned_archives": [item["archive_name"] for item in to_delete],
                }
            except Exception as exc:
                raise ObjectStorageError(502, f"S3/MinIO archive prune failed: {exc}") from exc

        pruned_names: List[str] = []
        freed_bytes = 0
        if self.local_archive_dir.exists():
            for path in sorted(self.local_archive_dir.glob("*.zip")):
                if not path.is_file():
                    continue
                stat = path.stat()
                if stat.st_mtime > cutoff_ts:
                    continue
                if not _matches_scope(str(path), path.name):
                    continue
                pruned_names.append(path.name)
                freed_bytes += int(stat.st_size)
                if not dry_run:
                    path.unlink()
        return {
            "backend": "local",
            "dry_run": dry_run,
            "max_age_days": safe_days,
            "pruned_count": len(pruned_names),
            "freed_bytes": freed_bytes,
            "pruned_archives": pruned_names,
        }

    def _resolve_workspace_key(self, workspace_id: str, relative_key: str) -> Tuple[str, str, Path]:
        """Validate workspace_id and relative_key, enforcing strict workspaces/{workspace_id}/... confinement."""
        ws = (workspace_id or "").strip()
        if not ws or not SAFE_WORKSPACE_ID_PATTERN.match(ws) or ws in {".", ".."}:
            raise ObjectStorageError(403, "Invalid workspace_id for tenant-isolated object storage.")

        raw_key = (relative_key or "").strip()
        if not raw_key or "\x00" in raw_key or "\\" in raw_key or raw_key.startswith("/"):
            raise ObjectStorageError(403, "Invalid or unsafe relative storage key.")

        segments = raw_key.split("/")
        if segments[0].lower() == "workspaces":
            raise ObjectStorageError(403, "Cross-workspace storage prefix is not permitted.")

        clean_segments: List[str] = []
        for seg in segments:
            if not seg or seg in {".", ".."} or not SAFE_KEY_SEGMENT_PATTERN.match(seg):
                raise ObjectStorageError(403, "Path traversal or unsafe segment in workspace storage key.")
            clean_segments.append(seg)

        rel_posix = "/".join(clean_segments)
        object_key = f"workspaces/{ws}/{rel_posix}"
        ws_root = (self.local_archive_dir / "workspaces" / ws).resolve()
        if not ws_root.is_relative_to(self.local_archive_dir):
            raise ObjectStorageError(403, "Workspace storage root escapes archive directory.")

        local_target = (ws_root / Path(*clean_segments)).resolve()
        if not local_target.is_relative_to(ws_root):
            raise ObjectStorageError(403, "Resolved storage path escapes tenant workspace root.")

        return ws, object_key, local_target

    def put_workspace_bytes(
        self,
        workspace_id: str,
        relative_key: str,
        raw_bytes: bytes,
        content_type: str = "application/octet-stream",
    ) -> Dict[str, Any]:
        """Persist raw bytes strictly inside workspaces/{workspace_id}/{relative_key} (S3/MinIO or local volume)."""
        if not isinstance(raw_bytes, (bytes, bytearray)):
            raise ObjectStorageError(400, "raw_bytes payload must be bytes.")
        data = bytes(raw_bytes)
        ws, object_key, local_target = self._resolve_workspace_key(workspace_id, relative_key)
        sha256 = hashlib.sha256(data).hexdigest()
        size_bytes = len(data)
        cfg = self._s3_config()

        if cfg["bucket"]:
            client = self._create_boto_client()
            try:
                client.put_object(
                    Bucket=cfg["bucket"],
                    Key=object_key,
                    Body=data,
                    ContentType=content_type or "application/octet-stream",
                    Metadata={"workspace-id": ws, "sha256": sha256},
                )
            except Exception as exc:
                raise ObjectStorageError(502, f"S3/MinIO workspace object write failed: {exc}") from exc
            return {
                "backend": "s3",
                "uri": f"s3://{cfg['bucket']}/{object_key}",
                "key": object_key,
                "size_bytes": size_bytes,
                "sha256": sha256,
            }

        local_target.parent.mkdir(parents=True, exist_ok=True)
        local_target.write_bytes(data)
        return {
            "backend": "local",
            "uri": str(local_target),
            "key": object_key,
            "size_bytes": size_bytes,
            "sha256": sha256,
        }

    def get_workspace_bytes(self, workspace_id: str, relative_key: str) -> bytes:
        """Read bytes strictly from workspaces/{workspace_id}/{relative_key} (S3/MinIO or local volume)."""
        _ws, object_key, local_target = self._resolve_workspace_key(workspace_id, relative_key)
        cfg = self._s3_config()

        if cfg["bucket"]:
            client = self._create_boto_client()
            try:
                resp = client.get_object(Bucket=cfg["bucket"], Key=object_key)
                body = resp.get("Body")
                return body.read() if body is not None else b""
            except Exception as exc:
                err_code = getattr(exc, "response", {}).get("Error", {}).get("Code", "")
                if err_code in {"NoSuchKey", "404", "NotFound"}:
                    raise ObjectStorageError(404, f"Workspace object '{relative_key}' not found.") from exc
                raise ObjectStorageError(502, f"S3/MinIO workspace object read failed: {exc}") from exc

        if not local_target.is_file() or local_target.is_symlink():
            raise ObjectStorageError(404, f"Workspace object '{relative_key}' not found.")
        return local_target.read_bytes()

    def delete_workspace_prefix(self, workspace_id: str, relative_prefix: str) -> int:
        """Delete objects under workspaces/{workspace_id}/{relative_prefix}/ safely within tenant boundaries."""
        clean_prefix = (relative_prefix or "").strip().strip("/")
        ws, object_key, local_target = self._resolve_workspace_key(workspace_id, f"{clean_prefix}/_anchor")
        prefix_key = object_key.rsplit("/", 1)[0] + "/"
        local_dir = local_target.parent
        ws_root = (self.local_archive_dir / "workspaces" / ws).resolve()
        cfg = self._s3_config()

        deleted = 0
        if cfg["bucket"]:
            try:
                client = self._create_boto_client()
                resp = client.list_objects_v2(Bucket=cfg["bucket"], Prefix=prefix_key)
                keys = [{"Key": obj["Key"]} for obj in resp.get("Contents", []) if obj.get("Key")]
                if keys:
                    client.delete_objects(Bucket=cfg["bucket"], Delete={"Objects": keys})
                    deleted += len(keys)
            except Exception:
                pass

        if local_dir.exists() and local_dir.is_dir() and local_dir.is_relative_to(ws_root):
            for item in sorted(local_dir.rglob("*"), reverse=True):
                try:
                    if item.is_file() or item.is_symlink():
                        item.unlink(missing_ok=True)
                        deleted += 1
                    elif item.is_dir():
                        item.rmdir()
                except OSError:
                    pass
            try:
                local_dir.rmdir()
            except OSError:
                pass
        return deleted

    def get_workspace_uploads_bytes(self, workspace_id: str) -> int:
        """Compute real bytes stored under workspace upload directories (archive tree + job uploads tree)."""
        ws = (workspace_id or "").strip()
        if not ws or not SAFE_WORKSPACE_ID_PATTERN.match(ws) or ws in {".", ".."}:
            return 0
        candidate_dirs: List[Path] = []
        archive_uploads = (self.local_archive_dir / "workspaces" / ws / "uploads").resolve()
        if archive_uploads.is_relative_to(self.local_archive_dir) and archive_uploads.is_dir():
            candidate_dirs.append(archive_uploads)
        job_root = Path(os.getenv("NASEER_JOB_DIR", "/app/jobs" if Path("/app/jobs").exists() else "jobs")).resolve()
        job_uploads = (job_root / "uploads" / ws).resolve()
        if job_uploads.is_relative_to(job_root) and job_uploads.is_dir() and job_uploads not in candidate_dirs:
            candidate_dirs.append(job_uploads)
        total = 0
        for udir in candidate_dirs:
            for item in udir.rglob("*"):
                try:
                    if item.is_file() and not item.is_symlink():
                        total += item.stat().st_size
                except OSError:
                    continue
        return total
