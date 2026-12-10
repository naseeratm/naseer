"""
Enterprise Multi-Tenant Project Store, Revision Lineage, Storage Quotas,
Per-Project Collaborator Roles (Viewer/Editor), and Portable .naseer.zip Bundles.

Zero-Mock / Real Execution Mandate:
- Every project, immutable revision, collaborator ACL, SHA-256 checksum, byte size, and workspace
  quota metric is persisted and calculated strictly from real database rows (SQLAlchemy 2.0 ORM on
  PostgreSQL/SQLite, or parameterized stdlib sqlite3 fallback in bare Python environments) and real
  ObjectStorageService storage.
- Strict multi-tenant & per-project ACL isolation: every read, list, save, restore, delete, share,
  and export filters by workspace_id and enforces Owner/Editor/Viewer permissions.
- Portable .naseer.zip bundles include manifest.json with SHA-256 verification and strict zip-slip,
  symlink, and zip-bomb guards on import.
"""

from __future__ import annotations

import hashlib
import io
import json
import os
import re
import sqlite3

class _ClosingSQLiteConnection(sqlite3.Connection):
    """SQLite connection that commits/rolls back AND closes the OS handle on `with` exit."""

    def __exit__(self, exc_type, exc_val, exc_tb):
        try:
            return super().__exit__(exc_type, exc_val, exc_tb)
        finally:
            self.close()


def _open_hardened_sqlite(db_path: str, *, foreign_keys: bool = False) -> sqlite3.Connection:
    conn = sqlite3.connect(str(db_path), timeout=30.0, factory=_ClosingSQLiteConnection)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA busy_timeout = 30000;")
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("PRAGMA synchronous = NORMAL;")
        if foreign_keys:
            conn.execute("PRAGMA foreign_keys = ON;")
    except sqlite3.DatabaseError:
        pass
    return conn

import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    from sqlalchemy import (
        BigInteger,
        Boolean,
        DateTime,
        ForeignKey,
        Integer,
        String,
        Text,
        UniqueConstraint,
        func,
        inspect,
        select,
        text,
    )
    from sqlalchemy.orm import Mapped, Session, mapped_column
    from cae_repository import Base

    HAS_SQLALCHEMY = True
except ImportError:  # pragma: no cover - bare Python environments without sqlalchemy
    HAS_SQLALCHEMY = False
    Base = None  # type: ignore[assignment]
    Session = None  # type: ignore[assignment]

from object_storage import ObjectStorageService


SAFE_ID_PATTERN = re.compile(r"^[A-Za-z0-9._\-]{1,120}$")
EMAIL_PATTERN = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$")
VALID_COLLABORATOR_ROLES = ("viewer", "editor")
MAX_BUNDLE_UNCOMPRESSED_BYTES = 50 * 1024 * 1024  # 50 MB zip-bomb ceiling
MAX_BUNDLE_MEMBERS = 500
MIN_WORKSPACE_QUOTA_BYTES = 1024  # 1 KB floor for testing/strict quotas
MAX_WORKSPACE_QUOTA_BYTES = 10 * 1024 * 1024 * 1024 * 1024  # 10 TB ceiling


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _default_quota_bytes() -> int:
    raw = (os.getenv("NASEER_DEFAULT_WORKSPACE_QUOTA_MB") or "2048").strip()
    try:
        mb = float(raw)
        if mb <= 0:
            mb = 2048.0
    except ValueError:
        mb = 2048.0
    return int(mb * 1024 * 1024)


def _slugify(value: str, fallback: str = "project") -> str:
    cleaned = re.sub(r"[^A-Za-z0-9._\-]+", "_", (value or "").strip()).strip("._-")
    return (cleaned[:64] or fallback).lower()


def _normalize_email(email: Optional[str]) -> str:
    return (email or "").strip().lower()


class ProjectStoreError(Exception):
    """Typed domain exception for enterprise project persistence, sharing, quota, and bundle operations."""

    def __init__(self, status_code: int, code: str, detail: str):
        super().__init__(detail)
        self.status_code = int(status_code)
        self.code = code
        self.detail = detail


if HAS_SQLALCHEMY:

    class Project(Base):  # type: ignore[misc]
        __tablename__ = "cae_projects"

        id: Mapped[str] = mapped_column(String(128), primary_key=True)
        workspace_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True, default="ws-default")
        owner_email: Mapped[str] = mapped_column(String(255), nullable=False, default="local@naseer.local")
        title: Mapped[str] = mapped_column(String(512), nullable=False)
        title_en: Mapped[str] = mapped_column(String(512), nullable=False, default="")
        field: Mapped[str] = mapped_column(String(64), nullable=False, default="CFD")
        description: Mapped[str] = mapped_column(Text, nullable=False, default="")
        current_revision_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
        revision_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
        storage_bytes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
        is_archived: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
        updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    class ProjectRevision(Base):  # type: ignore[misc]
        __tablename__ = "cae_project_revisions"

        id: Mapped[str] = mapped_column(String(128), primary_key=True)
        project_id: Mapped[str] = mapped_column(
            String(128),
            ForeignKey("cae_projects.id", ondelete="CASCADE"),
            nullable=False,
            index=True,
        )
        workspace_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True, default="ws-default")
        revision_number: Mapped[int] = mapped_column(Integer, nullable=False)
        parent_revision_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
        commit_message: Mapped[str] = mapped_column(String(512), nullable=False, default="")
        author_email: Mapped[str] = mapped_column(String(255), nullable=False, default="local@naseer.local")
        linked_task_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
        snapshot_json: Mapped[str] = mapped_column(Text, nullable=False)
        artifact_uri: Mapped[Optional[str]] = mapped_column(String(1024), nullable=True)
        size_bytes: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
        sha256: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    class ProjectCollaborator(Base):  # type: ignore[misc]
        __tablename__ = "cae_project_collaborators"
        __table_args__ = (
            UniqueConstraint("project_id", "workspace_id", "user_email", name="uq_cae_project_collab_member"),
        )

        id: Mapped[str] = mapped_column(String(128), primary_key=True)
        project_id: Mapped[str] = mapped_column(
            String(128),
            ForeignKey("cae_projects.id", ondelete="CASCADE"),
            nullable=False,
            index=True,
        )
        workspace_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True, default="ws-default")
        user_email: Mapped[str] = mapped_column(String(255), nullable=False, index=True)
        role: Mapped[str] = mapped_column(String(16), nullable=False, default="viewer")
        invited_by: Mapped[str] = mapped_column(String(255), nullable=False, default="local@naseer.local")
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
        updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    class WorkspaceQuota(Base):  # type: ignore[misc]
        __tablename__ = "cae_workspace_quotas"

        workspace_id: Mapped[str] = mapped_column(String(64), primary_key=True)
        quota_bytes: Mapped[int] = mapped_column(BigInteger, nullable=False)
        updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
else:
    Project = None  # type: ignore[assignment]
    ProjectRevision = None  # type: ignore[assignment]
    ProjectCollaborator = None  # type: ignore[assignment]
    WorkspaceQuota = None  # type: ignore[assignment]


class ProjectStoreService:
    """Multi-tenant SQLAlchemy/SQLite + ObjectStorage project persistence, sharing, lineage, quota, and bundle engine."""

    def __init__(
        self,
        engine: Any = None,
        object_storage: Optional[ObjectStorageService] = None,
        *,
        sqlite_path: Optional[str] = None,
    ):
        self.object_storage = object_storage
        self._use_sqlalchemy = HAS_SQLALCHEMY and engine is not None and not isinstance(engine, (str, Path))
        self.engine = engine
        self._sqlite_path: Optional[Path] = None

        if self._use_sqlalchemy:
            Base.metadata.create_all(self.engine)  # type: ignore[union-attr]
            self._ensure_schema_columns()
        else:
            raw_path = (
                sqlite_path
                or (str(engine) if isinstance(engine, (str, Path)) else None)
                or os.getenv("CAE_SQLITE_PATH", "data/cae.db")
            )
            if raw_path.startswith("sqlite:///"):
                raw_path = raw_path[len("sqlite:///") :]
            self._sqlite_path = Path(raw_path).resolve()
            self._sqlite_path.parent.mkdir(parents=True, exist_ok=True)
            self._init_sqlite_schema()
            self._ensure_schema_columns()

    def _sqlite_conn(self) -> sqlite3.Connection:
        assert self._sqlite_path is not None
        return _open_hardened_sqlite(str(self._sqlite_path), foreign_keys=True)

    def _init_sqlite_schema(self) -> None:
        with self._sqlite_conn() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS cae_projects (
                    id TEXT PRIMARY KEY,
                    workspace_id TEXT NOT NULL DEFAULT 'ws-default',
                    owner_email TEXT NOT NULL DEFAULT 'local@naseer.local',
                    title TEXT NOT NULL,
                    title_en TEXT NOT NULL DEFAULT '',
                    field TEXT NOT NULL DEFAULT 'CFD',
                    description TEXT NOT NULL DEFAULT '',
                    current_revision_id TEXT,
                    revision_count INTEGER NOT NULL DEFAULT 0,
                    storage_bytes INTEGER NOT NULL DEFAULT 0,
                    is_archived INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS ix_cae_projects_workspace_id ON cae_projects (workspace_id);

                CREATE TABLE IF NOT EXISTS cae_project_revisions (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES cae_projects(id) ON DELETE CASCADE,
                    workspace_id TEXT NOT NULL DEFAULT 'ws-default',
                    revision_number INTEGER NOT NULL,
                    parent_revision_id TEXT,
                    commit_message TEXT NOT NULL DEFAULT '',
                    author_email TEXT NOT NULL DEFAULT 'local@naseer.local',
                    linked_task_id TEXT,
                    snapshot_json TEXT NOT NULL,
                    artifact_uri TEXT,
                    size_bytes INTEGER NOT NULL DEFAULT 0,
                    sha256 TEXT NOT NULL,
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS ix_cae_project_revisions_project_id ON cae_project_revisions (project_id);
                CREATE INDEX IF NOT EXISTS ix_cae_project_revisions_workspace_id ON cae_project_revisions (workspace_id);

                CREATE TABLE IF NOT EXISTS cae_project_collaborators (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES cae_projects(id) ON DELETE CASCADE,
                    workspace_id TEXT NOT NULL DEFAULT 'ws-default',
                    user_email TEXT NOT NULL,
                    role TEXT NOT NULL DEFAULT 'viewer',
                    invited_by TEXT NOT NULL DEFAULT 'local@naseer.local',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    UNIQUE(project_id, workspace_id, user_email)
                );
                CREATE INDEX IF NOT EXISTS ix_cae_project_collab_project_id ON cae_project_collaborators (project_id);
                CREATE INDEX IF NOT EXISTS ix_cae_project_collab_email ON cae_project_collaborators (user_email);

                CREATE TABLE IF NOT EXISTS cae_workspace_quotas (
                    workspace_id TEXT PRIMARY KEY,
                    quota_bytes INTEGER NOT NULL,
                    updated_at TEXT NOT NULL
                );
                """
            )
            conn.commit()

    def _ensure_schema_columns(self) -> None:
        if self._use_sqlalchemy:
            inspector = inspect(self.engine)
            if inspector.has_table("cae_projects"):
                cols = {c["name"] for c in inspector.get_columns("cae_projects")}
                if "is_archived" not in cols:
                    with self.engine.begin() as conn:
                        conn.execute(text("ALTER TABLE cae_projects ADD COLUMN is_archived BOOLEAN NOT NULL DEFAULT 0"))
                if "storage_bytes" not in cols:
                    with self.engine.begin() as conn:
                        conn.execute(text("ALTER TABLE cae_projects ADD COLUMN storage_bytes INTEGER NOT NULL DEFAULT 0"))
                if "revision_count" not in cols:
                    with self.engine.begin() as conn:
                        conn.execute(text("ALTER TABLE cae_projects ADD COLUMN revision_count INTEGER NOT NULL DEFAULT 0"))
            return

        with self._sqlite_conn() as conn:
            cols = {r["name"] for r in conn.execute("PRAGMA table_info(cae_projects)").fetchall()}
            if cols:
                if "is_archived" not in cols:
                    conn.execute("ALTER TABLE cae_projects ADD COLUMN is_archived INTEGER NOT NULL DEFAULT 0")
                if "storage_bytes" not in cols:
                    conn.execute("ALTER TABLE cae_projects ADD COLUMN storage_bytes INTEGER NOT NULL DEFAULT 0")
                if "revision_count" not in cols:
                    conn.execute("ALTER TABLE cae_projects ADD COLUMN revision_count INTEGER NOT NULL DEFAULT 0")
                conn.commit()

    @staticmethod
    def _clean_workspace(workspace_id: str) -> str:
        ws = (workspace_id or "").strip()
        if not ws or not re.match(r"^[A-Za-z0-9._\-]{1,64}$", ws):
            raise ProjectStoreError(403, "INVALID_WORKSPACE", "Invalid or missing workspace identifier.")
        return ws

    @staticmethod
    def _is_owner_or_admin(owner_email: str, actor_email: Optional[str], actor_role: Optional[str]) -> bool:
        if actor_email is None:
            return True
        if (actor_role or "").strip().lower() == "admin":
            return True
        return _normalize_email(owner_email) == _normalize_email(actor_email)

    def _resolve_access_sa(
        self,
        session: Any,
        *,
        project: Any,
        workspace_id: str,
        actor_email: Optional[str],
        actor_role: Optional[str],
    ) -> Optional[str]:
        if self._is_owner_or_admin(project.owner_email, actor_email, actor_role):
            return "owner"
        norm = _normalize_email(actor_email)
        if not norm:
            return None
        collab = session.scalar(
            select(ProjectCollaborator).where(
                ProjectCollaborator.project_id == project.id,
                ProjectCollaborator.workspace_id == workspace_id,
                ProjectCollaborator.user_email == norm,
            )
        )
        if collab is None:
            return None
        role = (collab.role or "viewer").strip().lower()
        return role if role in VALID_COLLABORATOR_ROLES else "viewer"

    def _resolve_access_sqlite(
        self,
        conn: sqlite3.Connection,
        *,
        project: sqlite3.Row,
        workspace_id: str,
        actor_email: Optional[str],
        actor_role: Optional[str],
    ) -> Optional[str]:
        if self._is_owner_or_admin(project["owner_email"], actor_email, actor_role):
            return "owner"
        norm = _normalize_email(actor_email)
        if not norm:
            return None
        row = conn.execute(
            "SELECT role FROM cae_project_collaborators WHERE project_id = ? AND workspace_id = ? AND user_email = ?",
            (project["id"], workspace_id, norm),
        ).fetchone()
        if row is None:
            return None
        role = str(row["role"] or "viewer").strip().lower()
        return role if role in VALID_COLLABORATOR_ROLES else "viewer"

    @staticmethod
    def _serialize_collaborator_dict(
        *,
        collab_id: str,
        project_id: str,
        workspace_id: str,
        user_email: str,
        role: str,
        invited_by: str,
        created_at: Any,
        updated_at: Any,
    ) -> Dict[str, Any]:
        return {
            "id": collab_id,
            "project_id": project_id,
            "workspace_id": workspace_id,
            "user_email": user_email,
            "role": role,
            "invited_by": invited_by,
            "created_at": created_at.isoformat() if isinstance(created_at, datetime) else created_at,
            "updated_at": updated_at.isoformat() if isinstance(updated_at, datetime) else updated_at,
        }

    @classmethod
    def _serialize_collaborator(cls, collab: Any) -> Dict[str, Any]:
        if isinstance(collab, sqlite3.Row) or isinstance(collab, dict):
            return cls._serialize_collaborator_dict(
                collab_id=collab["id"],
                project_id=collab["project_id"],
                workspace_id=collab["workspace_id"],
                user_email=collab["user_email"],
                role=collab["role"],
                invited_by=collab["invited_by"],
                created_at=collab["created_at"],
                updated_at=collab["updated_at"],
            )
        return cls._serialize_collaborator_dict(
            collab_id=collab.id,
            project_id=collab.project_id,
            workspace_id=collab.workspace_id,
            user_email=collab.user_email,
            role=collab.role,
            invited_by=collab.invited_by,
            created_at=collab.created_at,
            updated_at=collab.updated_at,
        )

    @staticmethod
    def _serialize_revision_dict(
        *,
        rev_id: str,
        project_id: str,
        workspace_id: str,
        revision_number: int,
        parent_revision_id: Optional[str],
        commit_message: str,
        author_email: str,
        linked_task_id: Optional[str],
        artifact_uri: Optional[str],
        size_bytes: int,
        sha256: str,
        created_at: Any,
    ) -> Dict[str, Any]:
        return {
            "id": rev_id,
            "project_id": project_id,
            "workspace_id": workspace_id,
            "revision_number": int(revision_number),
            "parent_revision_id": parent_revision_id,
            "commit_message": commit_message or "",
            "author_email": author_email,
            "linked_task_id": linked_task_id,
            "artifact_uri": artifact_uri,
            "size_bytes": int(size_bytes),
            "sha256": sha256,
            "created_at": created_at.isoformat() if isinstance(created_at, datetime) else created_at,
        }

    @classmethod
    def _serialize_revision(cls, rev: Any) -> Dict[str, Any]:
        if isinstance(rev, sqlite3.Row) or isinstance(rev, dict):
            return cls._serialize_revision_dict(
                rev_id=rev["id"],
                project_id=rev["project_id"],
                workspace_id=rev["workspace_id"],
                revision_number=rev["revision_number"],
                parent_revision_id=rev["parent_revision_id"],
                commit_message=rev["commit_message"],
                author_email=rev["author_email"],
                linked_task_id=rev["linked_task_id"],
                artifact_uri=rev["artifact_uri"],
                size_bytes=rev["size_bytes"],
                sha256=rev["sha256"],
                created_at=rev["created_at"],
            )
        return cls._serialize_revision_dict(
            rev_id=rev.id,
            project_id=rev.project_id,
            workspace_id=rev.workspace_id,
            revision_number=rev.revision_number,
            parent_revision_id=rev.parent_revision_id,
            commit_message=rev.commit_message,
            author_email=rev.author_email,
            linked_task_id=rev.linked_task_id,
            artifact_uri=rev.artifact_uri,
            size_bytes=rev.size_bytes,
            sha256=rev.sha256,
            created_at=rev.created_at,
        )

    @staticmethod
    def _hydrate_snapshot_fields(
        *,
        project_id: str,
        owner_email: str,
        title: str,
        title_en: str,
        field: str,
        revision_count: int,
        storage_bytes: int,
        updated_at: Any,
        rev_snapshot_json: Optional[str],
        rev_number: Optional[int],
        access_role: str = "owner",
        collaborator_count: int = 0,
    ) -> Dict[str, Any]:
        payload: Dict[str, Any] = {}
        if rev_snapshot_json:
            try:
                loaded = json.loads(rev_snapshot_json)
                if isinstance(loaded, dict):
                    payload = loaded
            except json.JSONDecodeError:
                payload = {}
        payload["id"] = project_id
        payload.setdefault("title", title)
        payload.setdefault("titleEn", title_en)
        payload.setdefault("field", field)
        payload["isCustom"] = True
        payload["serverRevisionNumber"] = int(rev_number if rev_number is not None else revision_count)
        payload["serverUpdatedAt"] = updated_at.isoformat() if isinstance(updated_at, datetime) else updated_at
        payload["serverStorageBytes"] = int(storage_bytes)
        payload["serverRevisionCount"] = int(revision_count)
        payload["serverOwnerEmail"] = owner_email
        payload["serverAccessRole"] = access_role
        payload["serverCollaboratorCount"] = int(collaborator_count)
        return payload

    @classmethod
    def _hydrate_snapshot(
        cls,
        project: Any,
        rev: Any,
        *,
        access_role: str = "owner",
        collaborator_count: int = 0,
    ) -> Dict[str, Any]:
        if isinstance(project, sqlite3.Row) or isinstance(project, dict):
            return cls._hydrate_snapshot_fields(
                project_id=project["id"],
                owner_email=project["owner_email"],
                title=project["title"],
                title_en=project["title_en"],
                field=project["field"],
                revision_count=int(project["revision_count"]),
                storage_bytes=int(project["storage_bytes"]),
                updated_at=project["updated_at"],
                rev_snapshot_json=rev["snapshot_json"] if rev is not None else None,
                rev_number=int(rev["revision_number"]) if rev is not None else None,
                access_role=access_role,
                collaborator_count=collaborator_count,
            )
        return cls._hydrate_snapshot_fields(
            project_id=project.id,
            owner_email=project.owner_email,
            title=project.title,
            title_en=project.title_en,
            field=project.field,
            revision_count=int(project.revision_count),
            storage_bytes=int(project.storage_bytes),
            updated_at=project.updated_at,
            rev_snapshot_json=rev.snapshot_json if rev is not None else None,
            rev_number=int(rev.revision_number) if rev is not None else None,
            access_role=access_role,
            collaborator_count=collaborator_count,
        )

    def get_workspace_quota_status(self, workspace_id: str) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                quota_row = session.get(WorkspaceQuota, ws)
                quota_bytes = int(quota_row.quota_bytes) if quota_row else _default_quota_bytes()
                rev_bytes = int(
                    session.scalar(
                        select(func.coalesce(func.sum(ProjectRevision.size_bytes), 0)).where(
                            ProjectRevision.workspace_id == ws
                        )
                    )
                    or 0
                )
                project_count = int(
                    session.scalar(
                        select(func.count(Project.id)).where(
                            Project.workspace_id == ws,
                            Project.is_archived == False,  # noqa: E712
                        )
                    )
                    or 0
                )
                revision_count = int(
                    session.scalar(
                        select(func.count(ProjectRevision.id)).where(ProjectRevision.workspace_id == ws)
                    )
                    or 0
                )
        else:
            with self._sqlite_conn() as conn:
                q_row = conn.execute(
                    "SELECT quota_bytes FROM cae_workspace_quotas WHERE workspace_id = ?",
                    (ws,),
                ).fetchone()
                quota_bytes = int(q_row["quota_bytes"]) if q_row is not None else _default_quota_bytes()
                rev_bytes = int(
                    conn.execute(
                        "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM cae_project_revisions WHERE workspace_id = ?",
                        (ws,),
                    ).fetchone()["total"]
                )
                project_count = int(
                    conn.execute(
                        "SELECT COUNT(id) AS cnt FROM cae_projects WHERE workspace_id = ? AND is_archived = 0",
                        (ws,),
                    ).fetchone()["cnt"]
                )
                revision_count = int(
                    conn.execute(
                        "SELECT COUNT(id) AS cnt FROM cae_project_revisions WHERE workspace_id = ?",
                        (ws,),
                    ).fetchone()["cnt"]
                )

        upload_bytes = self.object_storage.get_workspace_uploads_bytes(ws) if self.object_storage else 0
        used_bytes = rev_bytes + upload_bytes
        remaining_bytes = max(0, quota_bytes - used_bytes)
        usage_percent = round((used_bytes / quota_bytes) * 100.0, 2) if quota_bytes > 0 else 100.0

        return {
            "workspace_id": ws,
            "quota_bytes": quota_bytes,
            "used_bytes": used_bytes,
            "remaining_bytes": remaining_bytes,
            "usage_percent": usage_percent,
            "project_count": project_count,
            "revision_count": revision_count,
        }

    def set_workspace_quota(self, workspace_id: str, quota_bytes: int) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        target = int(quota_bytes)
        if target < MIN_WORKSPACE_QUOTA_BYTES or target > MAX_WORKSPACE_QUOTA_BYTES:
            raise ProjectStoreError(
                422,
                "INVALID_QUOTA",
                f"Workspace quota must be between {MIN_WORKSPACE_QUOTA_BYTES} bytes and {MAX_WORKSPACE_QUOTA_BYTES} bytes.",
            )
        now = _utcnow()
        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                row = session.get(WorkspaceQuota, ws)
                if row is None:
                    row = WorkspaceQuota(workspace_id=ws, quota_bytes=target, updated_at=now)
                    session.add(row)
                else:
                    row.quota_bytes = target
                    row.updated_at = now
                session.commit()
        else:
            with self._sqlite_conn() as conn:
                conn.execute(
                    """
                    INSERT INTO cae_workspace_quotas (workspace_id, quota_bytes, updated_at)
                    VALUES (?, ?, ?)
                    ON CONFLICT(workspace_id) DO UPDATE SET quota_bytes = excluded.quota_bytes, updated_at = excluded.updated_at
                    """,
                    (ws, target, now.isoformat()),
                )
                conn.commit()
        return self.get_workspace_quota_status(ws)

    def list_projects(
        self,
        workspace_id: str,
        *,
        actor_email: Optional[str] = None,
        actor_role: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        ws = self._clean_workspace(workspace_id)
        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                projects = list(
                    session.scalars(
                        select(Project)
                        .where(Project.workspace_id == ws, Project.is_archived == False)  # noqa: E712
                        .order_by(Project.updated_at.desc())
                    )
                )
                results: List[Dict[str, Any]] = []
                for proj in projects:
                    access_role = self._resolve_access_sa(
                        session,
                        project=proj,
                        workspace_id=ws,
                        actor_email=actor_email,
                        actor_role=actor_role,
                    )
                    if access_role is None:
                        continue
                    cur_rev = (
                        session.get(ProjectRevision, proj.current_revision_id)
                        if proj.current_revision_id
                        else None
                    )
                    if cur_rev is not None and cur_rev.workspace_id != ws:
                        cur_rev = None
                    collab_count = int(
                        session.scalar(
                            select(func.count(ProjectCollaborator.id)).where(
                                ProjectCollaborator.project_id == proj.id,
                                ProjectCollaborator.workspace_id == ws,
                            )
                        )
                        or 0
                    )
                    results.append(
                        self._hydrate_snapshot(
                            proj,
                            cur_rev,
                            access_role=access_role,
                            collaborator_count=collab_count,
                        )
                    )
                return results

        with self._sqlite_conn() as conn:
            projs = conn.execute(
                "SELECT * FROM cae_projects WHERE workspace_id = ? AND is_archived = 0 ORDER BY updated_at DESC",
                (ws,),
            ).fetchall()
            results = []
            for proj in projs:
                access_role = self._resolve_access_sqlite(
                    conn,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                if access_role is None:
                    continue
                cur_rev = None
                if proj["current_revision_id"]:
                    cur_rev = conn.execute(
                        "SELECT * FROM cae_project_revisions WHERE id = ? AND workspace_id = ?",
                        (proj["current_revision_id"], ws),
                    ).fetchone()
                collab_count = int(
                    conn.execute(
                        "SELECT COUNT(id) AS cnt FROM cae_project_collaborators WHERE project_id = ? AND workspace_id = ?",
                        (proj["id"], ws),
                    ).fetchone()["cnt"]
                )
                results.append(
                    self._hydrate_snapshot(
                        proj,
                        cur_rev,
                        access_role=access_role,
                        collaborator_count=collab_count,
                    )
                )
            return results

    def get_project(
        self,
        workspace_id: str,
        project_id: str,
        *,
        actor_email: Optional[str] = None,
        actor_role: Optional[str] = None,
    ) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        pid = (project_id or "").strip()
        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                proj = session.scalar(
                    select(Project).where(
                        Project.id == pid,
                        Project.workspace_id == ws,
                        Project.is_archived == False,  # noqa: E712
                    )
                )
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")

                access_role = self._resolve_access_sa(
                    session,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                if access_role is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")

                cur_rev = (
                    session.get(ProjectRevision, proj.current_revision_id)
                    if proj.current_revision_id
                    else None
                )
                revs = list(
                    session.scalars(
                        select(ProjectRevision)
                        .where(ProjectRevision.project_id == proj.id, ProjectRevision.workspace_id == ws)
                        .order_by(ProjectRevision.revision_number.desc())
                    )
                )
                collabs = list(
                    session.scalars(
                        select(ProjectCollaborator)
                        .where(ProjectCollaborator.project_id == proj.id, ProjectCollaborator.workspace_id == ws)
                        .order_by(ProjectCollaborator.created_at.asc())
                    )
                )
                return {
                    "project": self._hydrate_snapshot(
                        proj,
                        cur_rev,
                        access_role=access_role,
                        collaborator_count=len(collabs),
                    ),
                    "revisions": [self._serialize_revision(r) for r in revs],
                    "collaborators": [self._serialize_collaborator(c) for c in collabs],
                    "access_role": access_role,
                    "lineage": {
                        "project_id": proj.id,
                        "workspace_id": proj.workspace_id,
                        "current_revision_id": proj.current_revision_id,
                        "revision_count": int(proj.revision_count),
                        "storage_bytes": int(proj.storage_bytes),
                        "updated_at": proj.updated_at.isoformat() if proj.updated_at else None,
                    },
                }

        with self._sqlite_conn() as conn:
            proj = conn.execute(
                "SELECT * FROM cae_projects WHERE id = ? AND workspace_id = ? AND is_archived = 0",
                (pid, ws),
            ).fetchone()
            if proj is None:
                raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
            access_role = self._resolve_access_sqlite(
                conn,
                project=proj,
                workspace_id=ws,
                actor_email=actor_email,
                actor_role=actor_role,
            )
            if access_role is None:
                raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
            cur_rev = None
            if proj["current_revision_id"]:
                cur_rev = conn.execute(
                    "SELECT * FROM cae_project_revisions WHERE id = ? AND workspace_id = ?",
                    (proj["current_revision_id"], ws),
                ).fetchone()
            revs = conn.execute(
                "SELECT * FROM cae_project_revisions WHERE project_id = ? AND workspace_id = ? ORDER BY revision_number DESC",
                (pid, ws),
            ).fetchall()
            collabs = conn.execute(
                "SELECT * FROM cae_project_collaborators WHERE project_id = ? AND workspace_id = ? ORDER BY created_at ASC",
                (pid, ws),
            ).fetchall()
            return {
                "project": self._hydrate_snapshot(
                    proj,
                    cur_rev,
                    access_role=access_role,
                    collaborator_count=len(collabs),
                ),
                "revisions": [self._serialize_revision(r) for r in revs],
                "collaborators": [self._serialize_collaborator(c) for c in collabs],
                "access_role": access_role,
                "lineage": {
                    "project_id": proj["id"],
                    "workspace_id": proj["workspace_id"],
                    "current_revision_id": proj["current_revision_id"],
                    "revision_count": int(proj["revision_count"]),
                    "storage_bytes": int(proj["storage_bytes"]),
                    "updated_at": proj["updated_at"],
                },
            }

    def save_project(
        self,
        workspace_id: str,
        actor_email: str,
        project_payload: Dict[str, Any],
        *,
        commit_message: str = "",
        parent_revision_id: Optional[str] = None,
        linked_task_id: Optional[str] = None,
        actor_role: Optional[str] = None,
    ) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        if not isinstance(project_payload, dict):
            raise ProjectStoreError(422, "INVALID_PROJECT_PAYLOAD", "Project payload must be a JSON object.")

        title = str(
            project_payload.get("title") or project_payload.get("titleEn") or project_payload.get("name") or ""
        ).strip()
        if not title:
            raise ProjectStoreError(422, "MISSING_PROJECT_TITLE", "Project must include a non-empty title.")

        title_en = str(project_payload.get("titleEn") or "").strip()
        field = str(project_payload.get("field") or "CFD").strip()[:64] or "CFD"
        description = str(
            project_payload.get("abstractAr")
            or project_payload.get("abstractEn")
            or project_payload.get("description")
            or ""
        ).strip()
        email = _normalize_email(actor_email) or "local@naseer.local"

        raw_id = str(project_payload.get("id") or "").strip()
        candidate_id = raw_id if (raw_id and SAFE_ID_PATTERN.match(raw_id)) else f"proj_{uuid.uuid4().hex[:12]}"
        now = _utcnow()

        ephemeral_keys = (
            "serverRevisionNumber",
            "serverUpdatedAt",
            "serverStorageBytes",
            "serverRevisionCount",
            "serverOwnerEmail",
            "serverAccessRole",
            "serverCollaboratorCount",
        )

        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                existing = session.get(Project, candidate_id)
                effective_role = "owner"
                if existing is not None:
                    if existing.workspace_id != ws:
                        candidate_id = f"{_slugify(candidate_id, 'proj')}_{uuid.uuid4().hex[:8]}"
                        existing = None
                    else:
                        access_role = self._resolve_access_sa(
                            session,
                            project=existing,
                            workspace_id=ws,
                            actor_email=email,
                            actor_role=actor_role,
                        )
                        if access_role == "viewer":
                            raise ProjectStoreError(
                                403,
                                "PROJECT_WRITE_FORBIDDEN",
                                "You have read-only (Viewer) access to this project and cannot save revisions.",
                            )
                        if access_role is None:
                            # Uninvited user cannot overwrite another user's private project; mint a personal copy ID.
                            candidate_id = f"{_slugify(candidate_id, 'proj')}_{uuid.uuid4().hex[:8]}"
                            existing = None
                        else:
                            effective_role = access_role

                clean_payload = dict(project_payload)
                clean_payload["id"] = candidate_id
                clean_payload["title"] = clean_payload.get("title") or title
                clean_payload["isCustom"] = True
                for ephemeral_key in ephemeral_keys:
                    clean_payload.pop(ephemeral_key, None)

                canonical_json = json.dumps(clean_payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                raw_bytes = canonical_json.encode("utf-8")
                size_bytes = len(raw_bytes)
                digest = hashlib.sha256(raw_bytes).hexdigest()

                quota_status = self.get_workspace_quota_status(ws)
                if quota_status["used_bytes"] + size_bytes > quota_status["quota_bytes"]:
                    raise ProjectStoreError(
                        413,
                        "QUOTA_EXCEEDED",
                        (
                            f"Workspace storage quota exceeded: used {quota_status['used_bytes']} B + "
                            f"new revision {size_bytes} B > quota {quota_status['quota_bytes']} B."
                        ),
                    )

                if existing is None:
                    revision_number = 1
                    resolved_parent = None
                    proj = Project(
                        id=candidate_id,
                        workspace_id=ws,
                        owner_email=email[:255],
                        title=title[:512],
                        title_en=title_en[:512],
                        field=field,
                        description=description,
                        current_revision_id=None,
                        revision_count=0,
                        storage_bytes=0,
                        is_archived=False,
                        created_at=now,
                        updated_at=now,
                    )
                    session.add(proj)
                    session.flush()
                else:
                    revision_number = int(existing.revision_count) + 1
                    resolved_parent = parent_revision_id or existing.current_revision_id
                    proj = existing
                    proj.title = title[:512]
                    proj.title_en = title_en[:512]
                    proj.field = field
                    proj.description = description
                    proj.is_archived = False
                    proj.updated_at = now

                rev_id = f"rev_{uuid.uuid4().hex[:16]}"
                artifact_uri: Optional[str] = None
                if self.object_storage is not None:
                    stored = self.object_storage.put_workspace_bytes(
                        ws,
                        f"projects/{candidate_id}/rev_{revision_number:04d}.json",
                        raw_bytes,
                        content_type="application/json",
                    )
                    artifact_uri = str(stored.get("uri") or "")

                rev = ProjectRevision(
                    id=rev_id,
                    project_id=candidate_id,
                    workspace_id=ws,
                    revision_number=revision_number,
                    parent_revision_id=resolved_parent,
                    commit_message=(commit_message or f"Saved revision #{revision_number}").strip()[:512],
                    author_email=email[:255],
                    linked_task_id=(linked_task_id or "").strip()[:128] or None,
                    snapshot_json=canonical_json,
                    artifact_uri=artifact_uri,
                    size_bytes=size_bytes,
                    sha256=digest,
                    created_at=now,
                )
                session.add(rev)
                session.flush()

                total_proj_bytes = int(
                    session.scalar(
                        select(func.coalesce(func.sum(ProjectRevision.size_bytes), 0)).where(
                            ProjectRevision.project_id == candidate_id,
                            ProjectRevision.workspace_id == ws,
                        )
                    )
                    or size_bytes
                )
                collab_count = int(
                    session.scalar(
                        select(func.count(ProjectCollaborator.id)).where(
                            ProjectCollaborator.project_id == candidate_id,
                            ProjectCollaborator.workspace_id == ws,
                        )
                    )
                    or 0
                )
                proj.current_revision_id = rev_id
                proj.revision_count = revision_number
                proj.storage_bytes = total_proj_bytes
                proj.updated_at = now
                session.commit()

                hydrated = self._hydrate_snapshot(
                    proj,
                    rev,
                    access_role=effective_role,
                    collaborator_count=collab_count,
                )
                rev_meta = self._serialize_revision(rev)
        else:
            now_iso = now.isoformat()
            with self._sqlite_conn() as conn:
                existing = conn.execute("SELECT * FROM cae_projects WHERE id = ?", (candidate_id,)).fetchone()
                effective_role = "owner"
                if existing is not None:
                    if existing["workspace_id"] != ws:
                        candidate_id = f"{_slugify(candidate_id, 'proj')}_{uuid.uuid4().hex[:8]}"
                        existing = None
                    else:
                        access_role = self._resolve_access_sqlite(
                            conn,
                            project=existing,
                            workspace_id=ws,
                            actor_email=email,
                            actor_role=actor_role,
                        )
                        if access_role == "viewer":
                            raise ProjectStoreError(
                                403,
                                "PROJECT_WRITE_FORBIDDEN",
                                "You have read-only (Viewer) access to this project and cannot save revisions.",
                            )
                        if access_role is None:
                            candidate_id = f"{_slugify(candidate_id, 'proj')}_{uuid.uuid4().hex[:8]}"
                            existing = None
                        else:
                            effective_role = access_role

                clean_payload = dict(project_payload)
                clean_payload["id"] = candidate_id
                clean_payload["title"] = clean_payload.get("title") or title
                clean_payload["isCustom"] = True
                for ephemeral_key in ephemeral_keys:
                    clean_payload.pop(ephemeral_key, None)

                canonical_json = json.dumps(clean_payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
                raw_bytes = canonical_json.encode("utf-8")
                size_bytes = len(raw_bytes)
                digest = hashlib.sha256(raw_bytes).hexdigest()

                quota_status = self.get_workspace_quota_status(ws)
                if quota_status["used_bytes"] + size_bytes > quota_status["quota_bytes"]:
                    raise ProjectStoreError(
                        413,
                        "QUOTA_EXCEEDED",
                        (
                            f"Workspace storage quota exceeded: used {quota_status['used_bytes']} B + "
                            f"new revision {size_bytes} B > quota {quota_status['quota_bytes']} B."
                        ),
                    )

                if existing is None:
                    revision_number = 1
                    resolved_parent = None
                    conn.execute(
                        """
                        INSERT INTO cae_projects (
                            id, workspace_id, owner_email, title, title_en, field, description,
                            current_revision_id, revision_count, storage_bytes, is_archived, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, 0, ?, ?)
                        """,
                        (candidate_id, ws, email[:255], title[:512], title_en[:512], field, description, now_iso, now_iso),
                    )
                else:
                    revision_number = int(existing["revision_count"]) + 1
                    resolved_parent = parent_revision_id or existing["current_revision_id"]
                    conn.execute(
                        """
                        UPDATE cae_projects
                        SET title = ?, title_en = ?, field = ?, description = ?, is_archived = 0, updated_at = ?
                        WHERE id = ? AND workspace_id = ?
                        """,
                        (title[:512], title_en[:512], field, description, now_iso, candidate_id, ws),
                    )

                rev_id = f"rev_{uuid.uuid4().hex[:16]}"
                artifact_uri = None
                if self.object_storage is not None:
                    stored = self.object_storage.put_workspace_bytes(
                        ws,
                        f"projects/{candidate_id}/rev_{revision_number:04d}.json",
                        raw_bytes,
                        content_type="application/json",
                    )
                    artifact_uri = str(stored.get("uri") or "")

                commit_msg = (commit_message or f"Saved revision #{revision_number}").strip()[:512]
                task_ref = (linked_task_id or "").strip()[:128] or None
                conn.execute(
                    """
                    INSERT INTO cae_project_revisions (
                        id, project_id, workspace_id, revision_number, parent_revision_id,
                        commit_message, author_email, linked_task_id, snapshot_json,
                        artifact_uri, size_bytes, sha256, created_at
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        rev_id,
                        candidate_id,
                        ws,
                        revision_number,
                        resolved_parent,
                        commit_msg,
                        email[:255],
                        task_ref,
                        canonical_json,
                        artifact_uri,
                        size_bytes,
                        digest,
                        now_iso,
                    ),
                )
                total_proj_bytes = int(
                    conn.execute(
                        "SELECT COALESCE(SUM(size_bytes), 0) AS total FROM cae_project_revisions WHERE project_id = ? AND workspace_id = ?",
                        (candidate_id, ws),
                    ).fetchone()["total"]
                )
                collab_count = int(
                    conn.execute(
                        "SELECT COUNT(id) AS cnt FROM cae_project_collaborators WHERE project_id = ? AND workspace_id = ?",
                        (candidate_id, ws),
                    ).fetchone()["cnt"]
                )
                conn.execute(
                    """
                    UPDATE cae_projects
                    SET current_revision_id = ?, revision_count = ?, storage_bytes = ?, updated_at = ?
                    WHERE id = ? AND workspace_id = ?
                    """,
                    (rev_id, revision_number, total_proj_bytes, now_iso, candidate_id, ws),
                )
                conn.commit()
                proj_row = conn.execute(
                    "SELECT * FROM cae_projects WHERE id = ? AND workspace_id = ?",
                    (candidate_id, ws),
                ).fetchone()
                rev_row = conn.execute(
                    "SELECT * FROM cae_project_revisions WHERE id = ? AND workspace_id = ?",
                    (rev_id, ws),
                ).fetchone()
                hydrated = self._hydrate_snapshot(
                    proj_row,
                    rev_row,
                    access_role=effective_role,
                    collaborator_count=collab_count,
                )
                rev_meta = self._serialize_revision(rev_row)

        return {
            "project": hydrated,
            "revision": rev_meta,
            "quota": self.get_workspace_quota_status(ws),
        }

    def list_revisions(
        self,
        workspace_id: str,
        project_id: str,
        *,
        actor_email: Optional[str] = None,
        actor_role: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        ws = self._clean_workspace(workspace_id)
        pid = (project_id or "").strip()
        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                proj = session.scalar(
                    select(Project).where(
                        Project.id == pid,
                        Project.workspace_id == ws,
                        Project.is_archived == False,  # noqa: E712
                    )
                )
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                if (
                    self._resolve_access_sa(
                        session,
                        project=proj,
                        workspace_id=ws,
                        actor_email=actor_email,
                        actor_role=actor_role,
                    )
                    is None
                ):
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")

                revs = list(
                    session.scalars(
                        select(ProjectRevision)
                        .where(ProjectRevision.project_id == pid, ProjectRevision.workspace_id == ws)
                        .order_by(ProjectRevision.revision_number.desc())
                    )
                )
                return [self._serialize_revision(r) for r in revs]

        with self._sqlite_conn() as conn:
            proj = conn.execute(
                "SELECT * FROM cae_projects WHERE id = ? AND workspace_id = ? AND is_archived = 0",
                (pid, ws),
            ).fetchone()
            if proj is None:
                raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
            if (
                self._resolve_access_sqlite(
                    conn,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                is None
            ):
                raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
            revs = conn.execute(
                "SELECT * FROM cae_project_revisions WHERE project_id = ? AND workspace_id = ? ORDER BY revision_number DESC",
                (pid, ws),
            ).fetchall()
            return [self._serialize_revision(r) for r in revs]

    def restore_revision(
        self,
        workspace_id: str,
        actor_email: str,
        project_id: str,
        revision_id: str,
        *,
        actor_role: Optional[str] = None,
    ) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        pid = (project_id or "").strip()
        rid = (revision_id or "").strip()

        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                proj = session.scalar(
                    select(Project).where(
                        Project.id == pid,
                        Project.workspace_id == ws,
                        Project.is_archived == False,  # noqa: E712
                    )
                )
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                access_role = self._resolve_access_sa(
                    session,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                if access_role is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                if access_role == "viewer":
                    raise ProjectStoreError(
                        403,
                        "PROJECT_WRITE_FORBIDDEN",
                        "Viewers have read-only access and cannot restore revisions.",
                    )

                target_rev = session.scalar(
                    select(ProjectRevision).where(
                        ProjectRevision.id == rid,
                        ProjectRevision.project_id == pid,
                        ProjectRevision.workspace_id == ws,
                    )
                )
                if target_rev is None:
                    raise ProjectStoreError(404, "REVISION_NOT_FOUND", f"Revision '{rid}' not found for project '{pid}'.")
                raw_snapshot = target_rev.snapshot_json
                target_rev_number = int(target_rev.revision_number)
                linked_task_id = target_rev.linked_task_id
        else:
            with self._sqlite_conn() as conn:
                proj = conn.execute(
                    "SELECT * FROM cae_projects WHERE id = ? AND workspace_id = ? AND is_archived = 0",
                    (pid, ws),
                ).fetchone()
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                access_role = self._resolve_access_sqlite(
                    conn,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                if access_role is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                if access_role == "viewer":
                    raise ProjectStoreError(
                        403,
                        "PROJECT_WRITE_FORBIDDEN",
                        "Viewers have read-only access and cannot restore revisions.",
                    )
                target_rev = conn.execute(
                    "SELECT * FROM cae_project_revisions WHERE id = ? AND project_id = ? AND workspace_id = ?",
                    (rid, pid, ws),
                ).fetchone()
                if target_rev is None:
                    raise ProjectStoreError(404, "REVISION_NOT_FOUND", f"Revision '{rid}' not found for project '{pid}'.")
                raw_snapshot = target_rev["snapshot_json"]
                target_rev_number = int(target_rev["revision_number"])
                linked_task_id = target_rev["linked_task_id"]

        try:
            snapshot = json.loads(raw_snapshot)
        except json.JSONDecodeError as exc:
            raise ProjectStoreError(500, "CORRUPT_REVISION", "Stored revision snapshot is unreadable.") from exc

        return self.save_project(
            ws,
            actor_email,
            snapshot,
            commit_message=f"Restored from rev #{target_rev_number}",
            parent_revision_id=rid,
            linked_task_id=linked_task_id,
            actor_role=actor_role,
        )

    def delete_project(
        self,
        workspace_id: str,
        project_id: str,
        *,
        actor_email: Optional[str] = None,
        actor_role: Optional[str] = None,
    ) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        pid = (project_id or "").strip()

        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                proj = session.scalar(
                    select(Project).where(Project.id == pid, Project.workspace_id == ws)
                )
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                access_role = self._resolve_access_sa(
                    session,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                if access_role is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                if access_role != "owner":
                    raise ProjectStoreError(
                        403,
                        "PROJECT_OWNER_REQUIRED",
                        "Only the project owner or a workspace administrator can delete a project.",
                    )

                revs = list(
                    session.scalars(
                        select(ProjectRevision).where(
                            ProjectRevision.project_id == pid,
                            ProjectRevision.workspace_id == ws,
                        )
                    )
                )
                for rev in revs:
                    session.delete(rev)
                collabs = list(
                    session.scalars(
                        select(ProjectCollaborator).where(
                            ProjectCollaborator.project_id == pid,
                            ProjectCollaborator.workspace_id == ws,
                        )
                    )
                )
                for c in collabs:
                    session.delete(c)
                session.delete(proj)
                session.commit()
        else:
            with self._sqlite_conn() as conn:
                proj = conn.execute(
                    "SELECT * FROM cae_projects WHERE id = ? AND workspace_id = ?",
                    (pid, ws),
                ).fetchone()
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                access_role = self._resolve_access_sqlite(
                    conn,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                if access_role is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                if access_role != "owner":
                    raise ProjectStoreError(
                        403,
                        "PROJECT_OWNER_REQUIRED",
                        "Only the project owner or a workspace administrator can delete a project.",
                    )
                conn.execute(
                    "DELETE FROM cae_project_collaborators WHERE project_id = ? AND workspace_id = ?",
                    (pid, ws),
                )
                conn.execute(
                    "DELETE FROM cae_project_revisions WHERE project_id = ? AND workspace_id = ?",
                    (pid, ws),
                )
                conn.execute(
                    "DELETE FROM cae_projects WHERE id = ? AND workspace_id = ?",
                    (pid, ws),
                )
                conn.commit()

        if self.object_storage is not None:
            try:
                self.object_storage.delete_workspace_prefix(ws, f"projects/{pid}")
            except Exception:
                pass

        return {
            "deleted": True,
            "project_id": pid,
            "quota": self.get_workspace_quota_status(ws),
        }

    # ------------------------------------------------------------------
    # Per-Project Collaborators (Viewer / Editor ACL Management)
    # ------------------------------------------------------------------
    def list_collaborators(
        self,
        workspace_id: str,
        project_id: str,
        *,
        actor_email: Optional[str] = None,
        actor_role: Optional[str] = None,
    ) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        pid = (project_id or "").strip()

        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                proj = session.scalar(
                    select(Project).where(
                        Project.id == pid,
                        Project.workspace_id == ws,
                        Project.is_archived == False,  # noqa: E712
                    )
                )
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                access_role = self._resolve_access_sa(
                    session,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                if access_role is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                rows = list(
                    session.scalars(
                        select(ProjectCollaborator)
                        .where(ProjectCollaborator.project_id == pid, ProjectCollaborator.workspace_id == ws)
                        .order_by(ProjectCollaborator.created_at.asc())
                    )
                )
                return {
                    "project_id": proj.id,
                    "owner_email": proj.owner_email,
                    "caller_role": access_role,
                    "can_manage": access_role == "owner",
                    "collaborators": [self._serialize_collaborator(r) for r in rows],
                }

        with self._sqlite_conn() as conn:
            proj = conn.execute(
                "SELECT * FROM cae_projects WHERE id = ? AND workspace_id = ? AND is_archived = 0",
                (pid, ws),
            ).fetchone()
            if proj is None:
                raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
            access_role = self._resolve_access_sqlite(
                conn,
                project=proj,
                workspace_id=ws,
                actor_email=actor_email,
                actor_role=actor_role,
            )
            if access_role is None:
                raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
            rows = conn.execute(
                "SELECT * FROM cae_project_collaborators WHERE project_id = ? AND workspace_id = ? ORDER BY created_at ASC",
                (pid, ws),
            ).fetchall()
            return {
                "project_id": proj["id"],
                "owner_email": proj["owner_email"],
                "caller_role": access_role,
                "can_manage": access_role == "owner",
                "collaborators": [self._serialize_collaborator(r) for r in rows],
            }

    def upsert_collaborator(
        self,
        workspace_id: str,
        project_id: str,
        target_email: str,
        role: str,
        *,
        actor_email: str,
        actor_role: Optional[str] = None,
    ) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        pid = (project_id or "").strip()
        clean_target = _normalize_email(target_email)
        clean_role = (role or "").strip().lower()

        if not EMAIL_PATTERN.match(clean_target):
            raise ProjectStoreError(422, "INVALID_COLLABORATOR_EMAIL", "A valid collaborator email address is required.")
        if clean_role not in VALID_COLLABORATOR_ROLES:
            raise ProjectStoreError(
                422,
                "INVALID_COLLABORATOR_ROLE",
                f"Collaborator role must be one of: {', '.join(VALID_COLLABORATOR_ROLES)}.",
            )

        now = _utcnow()
        inviter = _normalize_email(actor_email) or "local@naseer.local"

        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                proj = session.scalar(
                    select(Project).where(
                        Project.id == pid,
                        Project.workspace_id == ws,
                        Project.is_archived == False,  # noqa: E712
                    )
                )
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                access_role = self._resolve_access_sa(
                    session,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                if access_role is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                if access_role != "owner":
                    raise ProjectStoreError(
                        403,
                        "COLLABORATOR_FORBIDDEN",
                        "Only the project owner or workspace administrator can manage collaborators.",
                    )
                if clean_target == _normalize_email(proj.owner_email):
                    raise ProjectStoreError(
                        422,
                        "CANNOT_INVITE_OWNER",
                        "The project owner already has full access to this project.",
                    )

                existing = session.scalar(
                    select(ProjectCollaborator).where(
                        ProjectCollaborator.project_id == pid,
                        ProjectCollaborator.workspace_id == ws,
                        ProjectCollaborator.user_email == clean_target,
                    )
                )
                if existing is None:
                    collab = ProjectCollaborator(
                        id=f"col_{uuid.uuid4().hex[:16]}",
                        project_id=pid,
                        workspace_id=ws,
                        user_email=clean_target,
                        role=clean_role,
                        invited_by=inviter[:255],
                        created_at=now,
                        updated_at=now,
                    )
                    session.add(collab)
                else:
                    existing.role = clean_role
                    existing.invited_by = inviter[:255]
                    existing.updated_at = now
                    collab = existing
                session.commit()
                collab_dict = self._serialize_collaborator(collab)
        else:
            now_iso = now.isoformat()
            with self._sqlite_conn() as conn:
                proj = conn.execute(
                    "SELECT * FROM cae_projects WHERE id = ? AND workspace_id = ? AND is_archived = 0",
                    (pid, ws),
                ).fetchone()
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                access_role = self._resolve_access_sqlite(
                    conn,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                if access_role is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                if access_role != "owner":
                    raise ProjectStoreError(
                        403,
                        "COLLABORATOR_FORBIDDEN",
                        "Only the project owner or workspace administrator can manage collaborators.",
                    )
                if clean_target == _normalize_email(proj["owner_email"]):
                    raise ProjectStoreError(
                        422,
                        "CANNOT_INVITE_OWNER",
                        "The project owner already has full access to this project.",
                    )

                existing = conn.execute(
                    "SELECT * FROM cae_project_collaborators WHERE project_id = ? AND workspace_id = ? AND user_email = ?",
                    (pid, ws, clean_target),
                ).fetchone()
                if existing is None:
                    collab_id = f"col_{uuid.uuid4().hex[:16]}"
                    conn.execute(
                        """
                        INSERT INTO cae_project_collaborators (
                            id, project_id, workspace_id, user_email, role, invited_by, created_at, updated_at
                        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """,
                        (collab_id, pid, ws, clean_target, clean_role, inviter[:255], now_iso, now_iso),
                    )
                else:
                    collab_id = existing["id"]
                    conn.execute(
                        """
                        UPDATE cae_project_collaborators
                        SET role = ?, invited_by = ?, updated_at = ?
                        WHERE id = ? AND workspace_id = ?
                        """,
                        (clean_role, inviter[:255], now_iso, collab_id, ws),
                    )
                conn.commit()
                row = conn.execute(
                    "SELECT * FROM cae_project_collaborators WHERE id = ?",
                    (collab_id,),
                ).fetchone()
                collab_dict = self._serialize_collaborator(row)

        listing = self.list_collaborators(ws, pid, actor_email=actor_email, actor_role=actor_role)
        return {
            "collaborator": collab_dict,
            **listing,
        }

    def remove_collaborator(
        self,
        workspace_id: str,
        project_id: str,
        target_email: str,
        *,
        actor_email: str,
        actor_role: Optional[str] = None,
    ) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        pid = (project_id or "").strip()
        clean_target = _normalize_email(target_email)

        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                proj = session.scalar(
                    select(Project).where(
                        Project.id == pid,
                        Project.workspace_id == ws,
                        Project.is_archived == False,  # noqa: E712
                    )
                )
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                access_role = self._resolve_access_sa(
                    session,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                if access_role is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                if access_role != "owner":
                    raise ProjectStoreError(
                        403,
                        "COLLABORATOR_FORBIDDEN",
                        "Only the project owner or workspace administrator can remove collaborators.",
                    )
                existing = session.scalar(
                    select(ProjectCollaborator).where(
                        ProjectCollaborator.project_id == pid,
                        ProjectCollaborator.workspace_id == ws,
                        ProjectCollaborator.user_email == clean_target,
                    )
                )
                if existing is None:
                    raise ProjectStoreError(
                        404,
                        "COLLABORATOR_NOT_FOUND",
                        f"Collaborator '{clean_target}' is not assigned to this project.",
                    )
                session.delete(existing)
                session.commit()
        else:
            with self._sqlite_conn() as conn:
                proj = conn.execute(
                    "SELECT * FROM cae_projects WHERE id = ? AND workspace_id = ? AND is_archived = 0",
                    (pid, ws),
                ).fetchone()
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                access_role = self._resolve_access_sqlite(
                    conn,
                    project=proj,
                    workspace_id=ws,
                    actor_email=actor_email,
                    actor_role=actor_role,
                )
                if access_role is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                if access_role != "owner":
                    raise ProjectStoreError(
                        403,
                        "COLLABORATOR_FORBIDDEN",
                        "Only the project owner or workspace administrator can remove collaborators.",
                    )
                cur = conn.execute(
                    "DELETE FROM cae_project_collaborators WHERE project_id = ? AND workspace_id = ? AND user_email = ?",
                    (pid, ws, clean_target),
                )
                conn.commit()
                if cur.rowcount == 0:
                    raise ProjectStoreError(
                        404,
                        "COLLABORATOR_NOT_FOUND",
                        f"Collaborator '{clean_target}' is not assigned to this project.",
                    )

        listing = self.list_collaborators(ws, pid, actor_email=actor_email, actor_role=actor_role)
        return {
            "removed": True,
            "removed_email": clean_target,
            **listing,
        }

    def export_project_bundle_zip(
        self,
        workspace_id: str,
        project_id: str,
        *,
        actor_email: Optional[str] = None,
        actor_role: Optional[str] = None,
    ) -> Tuple[bytes, str]:
        ws = self._clean_workspace(workspace_id)
        pid = (project_id or "").strip()

        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                proj = session.scalar(
                    select(Project).where(
                        Project.id == pid,
                        Project.workspace_id == ws,
                        Project.is_archived == False,  # noqa: E712
                    )
                )
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                if (
                    self._resolve_access_sa(
                        session,
                        project=proj,
                        workspace_id=ws,
                        actor_email=actor_email,
                        actor_role=actor_role,
                    )
                    is None
                ):
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")

                revs = list(
                    session.scalars(
                        select(ProjectRevision)
                        .where(ProjectRevision.project_id == pid, ProjectRevision.workspace_id == ws)
                        .order_by(ProjectRevision.revision_number.asc())
                    )
                )
                cur_rev = (
                    session.get(ProjectRevision, proj.current_revision_id)
                    if proj.current_revision_id
                    else (revs[-1] if revs else None)
                )
                latest_payload = self._hydrate_snapshot(proj, cur_rev)
                proj_meta = {
                    "id": proj.id,
                    "workspace_id": proj.workspace_id,
                    "title": proj.title,
                    "title_en": proj.title_en,
                    "field": proj.field,
                }
                rev_pairs = [(self._serialize_revision(r), r.snapshot_json) for r in revs]
        else:
            with self._sqlite_conn() as conn:
                proj = conn.execute(
                    "SELECT * FROM cae_projects WHERE id = ? AND workspace_id = ? AND is_archived = 0",
                    (pid, ws),
                ).fetchone()
                if proj is None:
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                if (
                    self._resolve_access_sqlite(
                        conn,
                        project=proj,
                        workspace_id=ws,
                        actor_email=actor_email,
                        actor_role=actor_role,
                    )
                    is None
                ):
                    raise ProjectStoreError(404, "PROJECT_NOT_FOUND", f"Project '{pid}' not found in this workspace.")
                revs = conn.execute(
                    "SELECT * FROM cae_project_revisions WHERE project_id = ? AND workspace_id = ? ORDER BY revision_number ASC",
                    (pid, ws),
                ).fetchall()
                cur_rev = None
                if proj["current_revision_id"]:
                    cur_rev = conn.execute(
                        "SELECT * FROM cae_project_revisions WHERE id = ? AND workspace_id = ?",
                        (proj["current_revision_id"], ws),
                    ).fetchone()
                if cur_rev is None and revs:
                    cur_rev = revs[-1]
                latest_payload = self._hydrate_snapshot(proj, cur_rev)
                proj_meta = {
                    "id": proj["id"],
                    "workspace_id": proj["workspace_id"],
                    "title": proj["title"],
                    "title_en": proj["title_en"],
                    "field": proj["field"],
                }
                rev_pairs = [(self._serialize_revision(r), r["snapshot_json"]) for r in revs]

        project_json_bytes = json.dumps(latest_payload, ensure_ascii=False, indent=2).encode("utf-8")
        file_entries: Dict[str, bytes] = {"project.json": project_json_bytes}
        revision_index: List[Dict[str, Any]] = []
        for rev_meta, snap_json in rev_pairs:
            arc_name = f"revisions/rev_{int(rev_meta['revision_number']):03d}.json"
            rev_bytes = snap_json.encode("utf-8")
            file_entries[arc_name] = rev_bytes
            revision_index.append({**rev_meta, "bundle_path": arc_name})

        manifest = {
            "format": "NASEER_PROJECT_BUNDLE_V1",
            "project_id": proj_meta["id"],
            "workspace_id": proj_meta["workspace_id"],
            "title": proj_meta["title"],
            "title_en": proj_meta["title_en"],
            "field": proj_meta["field"],
            "revision_count": len(rev_pairs),
            "exported_at_utc": _utcnow().isoformat(),
            "files": {
                name: {
                    "size_bytes": len(content),
                    "sha256": hashlib.sha256(content).hexdigest(),
                }
                for name, content in file_entries.items()
            },
            "revisions": revision_index,
        }
        manifest_bytes = json.dumps(manifest, ensure_ascii=False, indent=2).encode("utf-8")

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            zf.writestr("manifest.json", manifest_bytes)
            for arc_name, content in file_entries.items():
                zf.writestr(arc_name, content)

        slug = _slugify(proj_meta["title_en"] or proj_meta["title"] or proj_meta["id"], "naseer_project")
        return buf.getvalue(), f"{slug}.naseer.zip"

    @staticmethod
    def _validate_zip_member_name(name: str, external_attr: int) -> None:
        if not name or "\x00" in name:
            raise ProjectStoreError(400, "INVALID_BUNDLE_PATH", "Bundle contains an empty or null-byte filename.")
        if name.startswith("/") or name.startswith("\\") or "\\" in name:
            raise ProjectStoreError(400, "INVALID_BUNDLE_PATH", f"Bundle contains disallowed path '{name}'.")
        if re.match(r"^[A-Za-z]:", name):
            raise ProjectStoreError(400, "INVALID_BUNDLE_PATH", f"Bundle contains drive-prefixed path '{name}'.")
        parts = [p for p in name.split("/") if p]
        if any(part in {".", ".."} for part in parts):
            raise ProjectStoreError(400, "INVALID_BUNDLE_PATH", f"Path traversal detected in bundle entry '{name}'.")
        unix_mode = (external_attr >> 16) & 0o170000
        if unix_mode == 0o120000:
            raise ProjectStoreError(400, "INVALID_BUNDLE_SYMLINK", f"Symlink entries are forbidden in bundle ('{name}').")

    def import_project_bundle_zip(
        self,
        workspace_id: str,
        actor_email: str,
        raw_zip_bytes: bytes,
        filename: str = "bundle.naseer.zip",
        *,
        actor_role: Optional[str] = None,
    ) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        if not raw_zip_bytes or len(raw_zip_bytes) > MAX_BUNDLE_UNCOMPRESSED_BYTES:
            raise ProjectStoreError(
                413 if len(raw_zip_bytes) > MAX_BUNDLE_UNCOMPRESSED_BYTES else 400,
                "INVALID_BUNDLE_SIZE",
                f"Bundle size must be between 1 byte and {MAX_BUNDLE_UNCOMPRESSED_BYTES // (1024 * 1024)} MB.",
            )

        try:
            zf = zipfile.ZipFile(io.BytesIO(raw_zip_bytes), "r")
        except zipfile.BadZipFile as exc:
            raise ProjectStoreError(400, "INVALID_BUNDLE", "Uploaded file is not a valid .naseer.zip archive.") from exc

        extracted: Dict[str, bytes] = {}
        total_uncompressed = 0
        with zf:
            infos = zf.infolist()
            if len(infos) == 0 or len(infos) > MAX_BUNDLE_MEMBERS:
                raise ProjectStoreError(
                    400,
                    "INVALID_BUNDLE",
                    f"Bundle must contain between 1 and {MAX_BUNDLE_MEMBERS} entries.",
                )

            for info in infos:
                self._validate_zip_member_name(info.filename, info.external_attr)
                if info.is_dir():
                    continue
                if info.file_size > MAX_BUNDLE_UNCOMPRESSED_BYTES:
                    raise ProjectStoreError(
                        413,
                        "BUNDLE_TOO_LARGE",
                        "Bundle uncompressed entry exceeds the 50 MB safety limit.",
                    )
                with zf.open(info, "r") as member_fh:
                    chunks: List[bytes] = []
                    while True:
                        chunk = member_fh.read(65536)
                        if not chunk:
                            break
                        total_uncompressed += len(chunk)
                        if total_uncompressed > MAX_BUNDLE_UNCOMPRESSED_BYTES:
                            raise ProjectStoreError(
                                413,
                                "BUNDLE_TOO_LARGE",
                                "Bundle total uncompressed content exceeds the 50 MB safety limit.",
                            )
                        chunks.append(chunk)
                    extracted[info.filename] = b"".join(chunks)

        if "project.json" not in extracted:
            raise ProjectStoreError(422, "INVALID_BUNDLE", "Bundle is missing required 'project.json'.")

        manifest_verified = False
        manifest: Optional[Dict[str, Any]] = None
        if "manifest.json" in extracted:
            try:
                loaded_manifest = json.loads(extracted["manifest.json"].decode("utf-8"))
                manifest = loaded_manifest if isinstance(loaded_manifest, dict) else None
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise ProjectStoreError(422, "INVALID_MANIFEST", "manifest.json is malformed.") from exc

            files_map = manifest.get("files") if isinstance(manifest, dict) else None
            if isinstance(files_map, dict):
                for rel_name, meta in files_map.items():
                    if not isinstance(meta, dict):
                        continue
                    expected_sha = str(meta.get("sha256") or "").strip().lower()
                    if not expected_sha:
                        continue
                    if rel_name not in extracted:
                        raise ProjectStoreError(
                            422,
                            "BUNDLE_CHECKSUM_MISMATCH",
                            f"Manifest references missing file '{rel_name}'.",
                        )
                    actual_sha = hashlib.sha256(extracted[rel_name]).hexdigest().lower()
                    if actual_sha != expected_sha:
                        raise ProjectStoreError(
                            422,
                            "BUNDLE_CHECKSUM_MISMATCH",
                            f"SHA-256 integrity mismatch for '{rel_name}'.",
                        )
                manifest_verified = True

        try:
            project_payload = json.loads(extracted["project.json"].decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError) as exc:
            raise ProjectStoreError(422, "INVALID_PROJECT_JSON", "project.json is not valid UTF-8 JSON.") from exc

        if not isinstance(project_payload, dict) or not str(
            project_payload.get("title") or project_payload.get("titleEn") or project_payload.get("name") or ""
        ).strip():
            raise ProjectStoreError(
                422, "INVALID_PROJECT_JSON", "project.json must contain a valid project object with a title."
            )

        base_slug = _slugify(
            str(project_payload.get("titleEn") or project_payload.get("title") or project_payload.get("name") or "imported"),
            "imported",
        )
        new_project_id = f"{base_slug}_{uuid.uuid4().hex[:8]}"
        safe_fn = os.path.basename(filename or "bundle.naseer.zip")[:128]

        rev_keys = sorted(
            k for k in extracted.keys() if re.match(r"^revisions/rev_\d+\.json$", k)
        )
        manifest_revs_by_path: Dict[str, Dict[str, Any]] = {}
        if isinstance(manifest, dict) and isinstance(manifest.get("revisions"), list):
            for entry in manifest["revisions"]:
                if isinstance(entry, dict) and isinstance(entry.get("bundle_path"), str):
                    manifest_revs_by_path[entry["bundle_path"]] = entry

        saved: Optional[Dict[str, Any]] = None
        imported_revisions = 0
        if rev_keys:
            for rk in rev_keys:
                try:
                    rev_payload = json.loads(extracted[rk].decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                    raise ProjectStoreError(422, "INVALID_PROJECT_JSON", f"Revision '{rk}' is invalid JSON.") from exc
                if not isinstance(rev_payload, dict):
                    continue
                rev_payload["id"] = new_project_id
                meta = manifest_revs_by_path.get(rk, {})
                msg = str(meta.get("commit_message") or f"Imported from bundle '{safe_fn}'")
                saved = self.save_project(
                    ws,
                    actor_email,
                    rev_payload,
                    commit_message=msg,
                    actor_role=actor_role,
                )
                imported_revisions += 1

        if saved is None:
            project_payload["id"] = new_project_id
            saved = self.save_project(
                ws,
                actor_email,
                project_payload,
                commit_message=f"Imported from bundle '{safe_fn}'",
                actor_role=actor_role,
            )
            imported_revisions = 1

        return {
            **saved,
            "manifest_verified": manifest_verified,
            "imported_filename": safe_fn,
            "imported_revisions": imported_revisions,
        }
