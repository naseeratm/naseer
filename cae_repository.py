"""Persistent CAE jobs repository.

The SQLAlchemy 2.0 backend supports SQLite locally and PostgreSQL in production.
When SQLAlchemy is unavailable in bare Python environments, falls back to parameterized
stdlib sqlite3 using the identical schema and idempotent migration logic.
"""

from __future__ import annotations

import json
import os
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

from datetime import datetime, timezone
from pathlib import Path
from typing import Any

try:
    from sqlalchemy import (
        Column,
        DateTime,
        Integer,
        String,
        Text,
        create_engine,
        inspect,
        select,
        text,
    )
    from sqlalchemy.orm import DeclarativeBase, Session

    HAS_SQLALCHEMY = True
except ImportError:  # pragma: no cover - bare Python environments without sqlalchemy
    HAS_SQLALCHEMY = False
    DeclarativeBase = object  # type: ignore[misc, assignment]
    Session = None  # type: ignore[assignment]


if HAS_SQLALCHEMY:

    class Base(DeclarativeBase):  # type: ignore[misc]
        pass

    class Job(Base):
        __tablename__ = "cae_jobs"

        id = Column(String, primary_key=True)
        workspace_id = Column(String, nullable=False, index=True, default="ws-default")
        project_id = Column(String, nullable=False, index=True, default="")
        case_id = Column(String, nullable=False, default="")
        solver = Column(String, nullable=False, default="")
        status = Column(String, nullable=False, default="QUEUED", index=True)
        progress = Column(Integer, nullable=False, default=0)
        payload_json = Column(Text, nullable=False, default="{}")
        result_json = Column(Text, nullable=True)
        error = Column(Text, nullable=True)
        logs_json = Column(Text, nullable=False, default="[]")
        artifacts_json = Column(Text, nullable=False, default="[]")
        created_at = Column(DateTime(timezone=True), nullable=False)
        updated_at = Column(DateTime(timezone=True), nullable=False)
        started_at = Column(DateTime(timezone=True), nullable=True)
        completed_at = Column(DateTime(timezone=True), nullable=True)
else:

    class Base:  # type: ignore[no-redef]
        pass

    Job = None  # type: ignore[assignment]


# Terminal states are final: a late worker heartbeat or result write must not revive a finished job.
_TERMINAL_JOB_STATES = frozenset({"COMPLETED", "FAILED", "CANCELLED"})


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _sqlite_path_from_url(resolved_url: str) -> Path:
    if resolved_url.startswith("sqlite:///"):
        return Path(resolved_url[len("sqlite:///") :]).resolve()
    return Path(resolved_url).resolve()


class JobRepository:
    def __init__(self, database_url: str | None = None) -> None:
        resolved_url = (database_url or os.getenv("CAE_DATABASE_URL", "")).strip()
        if not resolved_url:
            database_file = Path(os.getenv("CAE_SQLITE_PATH", "data/cae.db")).resolve()
            database_file.parent.mkdir(parents=True, exist_ok=True)
            resolved_url = f"sqlite:///{database_file.as_posix()}"
        if resolved_url.startswith("postgres://"):
            resolved_url = resolved_url.replace("postgres://", "postgresql://", 1)

        self._use_sqlalchemy = HAS_SQLALCHEMY
        self.engine: Any = None
        self._sqlite_path: Path | None = None

        if self._use_sqlalchemy:
            kwargs: dict[str, Any] = {"future": True}
            if resolved_url.startswith("sqlite"):
                kwargs["connect_args"] = {"check_same_thread": False}
            self.engine = create_engine(resolved_url, **kwargs)
            Base.metadata.create_all(self.engine)
            self._ensure_schema_columns()
        else:
            self._sqlite_path = _sqlite_path_from_url(resolved_url)
            self._sqlite_path.parent.mkdir(parents=True, exist_ok=True)
            # Expose sqlite path as engine handle so sibling services share the exact same SQLite DB file
            self.engine = str(self._sqlite_path)
            self._init_sqlite_schema()
            self._ensure_schema_columns()

    def _sqlite_conn(self) -> sqlite3.Connection:
        assert self._sqlite_path is not None
        return _open_hardened_sqlite(str(self._sqlite_path), foreign_keys=False)

    def _init_sqlite_schema(self) -> None:
        with self._sqlite_conn() as conn:
            conn.execute(
                """
                CREATE TABLE IF NOT EXISTS cae_jobs (
                    id TEXT PRIMARY KEY,
                    workspace_id TEXT NOT NULL DEFAULT 'ws-default',
                    project_id TEXT NOT NULL DEFAULT '',
                    case_id TEXT NOT NULL DEFAULT '',
                    solver TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL DEFAULT 'QUEUED',
                    progress INTEGER NOT NULL DEFAULT 0,
                    payload_json TEXT NOT NULL DEFAULT '{}',
                    result_json TEXT,
                    error TEXT,
                    logs_json TEXT NOT NULL DEFAULT '[]',
                    artifacts_json TEXT NOT NULL DEFAULT '[]',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL,
                    started_at TEXT,
                    completed_at TEXT
                )
                """
            )
            conn.commit()

    def _ensure_schema_columns(self) -> None:
        """Idempotently add missing multi-tenant columns to pre-existing cae_jobs tables without dropping data."""
        if self._use_sqlalchemy:
            inspector = inspect(self.engine)
            if not inspector.has_table("cae_jobs"):
                return
            existing_cols = {col["name"] for col in inspector.get_columns("cae_jobs")}
            if "workspace_id" not in existing_cols:
                with self.engine.begin() as conn:
                    conn.execute(
                        text("ALTER TABLE cae_jobs ADD COLUMN workspace_id VARCHAR(64) NOT NULL DEFAULT 'ws-default'")
                    )
                    try:
                        conn.execute(
                            text("CREATE INDEX IF NOT EXISTS ix_cae_jobs_workspace_id ON cae_jobs (workspace_id)")
                        )
                    except Exception:
                        pass
            return

        with self._sqlite_conn() as conn:
            cols = {row["name"] for row in conn.execute("PRAGMA table_info(cae_jobs)").fetchall()}
            if not cols:
                return
            if "workspace_id" not in cols:
                conn.execute("ALTER TABLE cae_jobs ADD COLUMN workspace_id TEXT NOT NULL DEFAULT 'ws-default'")
            conn.execute("CREATE INDEX IF NOT EXISTS ix_cae_jobs_workspace_id ON cae_jobs (workspace_id)")
            conn.commit()

    @staticmethod
    def _loads(value: str | None, default: Any) -> Any:
        if not value:
            return default
        try:
            return json.loads(value)
        except (TypeError, json.JSONDecodeError):
            return default

    def create(self, task_id: str, data: dict[str, Any]) -> dict[str, Any]:
        now = utcnow()
        workspace_id = str(data.get("workspace_id") or "ws-default").strip() or "ws-default"
        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                job = Job(
                    id=task_id,
                    workspace_id=workspace_id,
                    project_id=str(data.get("project_id", "")),
                    case_id=str(data.get("case_id", "")),
                    solver=str(data.get("solver", "")),
                    status=str(data.get("status") or "QUEUED").upper(),
                    progress=int(data.get("progress") or 0),
                    payload_json=json.dumps(data, ensure_ascii=False, default=str),
                    result_json=(
                        json.dumps(data["result"], ensure_ascii=False, default=str)
                        if data.get("result") is not None
                        else None
                    ),
                    logs_json=json.dumps([f"[{now.isoformat()}] Job queued"], ensure_ascii=False),
                    created_at=now,
                    updated_at=now,
                )
                session.merge(job)
                session.commit()
            return self.get(task_id, workspace_id=workspace_id) or {}

        with self._sqlite_conn() as conn:
            conn.execute(
                """
                INSERT OR REPLACE INTO cae_jobs (
                    id, workspace_id, project_id, case_id, solver, status, progress,
                    payload_json, result_json, error, logs_json, artifacts_json,
                    created_at, updated_at, started_at, completed_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, '[]', ?, ?, NULL, NULL)
                """,
                (
                    task_id,
                    workspace_id,
                    str(data.get("project_id", "")),
                    str(data.get("case_id", "")),
                    str(data.get("solver", "")),
                    str(data.get("status") or "QUEUED").upper(),
                    int(data.get("progress") or 0),
                    json.dumps(data, ensure_ascii=False, default=str),
                    (
                        json.dumps(data["result"], ensure_ascii=False, default=str)
                        if data.get("result") is not None
                        else None
                    ),
                    json.dumps([f"[{now.isoformat()}] Job queued"], ensure_ascii=False),
                    now.isoformat(),
                    now.isoformat(),
                ),
            )
            conn.commit()
        return self.get(task_id, workspace_id=workspace_id) or {}

    def update(
        self,
        task_id: str,
        *,
        status: str,
        progress: int | None = None,
        logs: list[Any] | None = None,
        artifacts: list[Any] | None = None,
        result: Any = None,
        error: str | None = None,
    ) -> dict[str, Any] | None:
        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                job = session.get(Job, task_id, with_for_update=True)
                if job is None:
                    return None
                new_status = status.upper()
                if job.status in _TERMINAL_JOB_STATES and new_status != job.status:
                    return self._serialize(job)
                now = utcnow()
                job.status = new_status
                job.updated_at = now
                if progress is not None:
                    job.progress = max(0, min(100, progress))
                if logs is not None:
                    job.logs_json = json.dumps(logs, ensure_ascii=False, default=str)
                if artifacts is not None:
                    job.artifacts_json = json.dumps(artifacts, ensure_ascii=False, default=str)
                if result is not None:
                    job.result_json = json.dumps(result, ensure_ascii=False, default=str)
                if error is not None:
                    job.error = error
                if status.upper() == "RUNNING" and job.started_at is None:
                    job.started_at = now
                if status.upper() in {"COMPLETED", "FAILED", "CANCELLED"} and job.completed_at is None:
                    job.completed_at = now
                session.commit()
            return self.get(task_id)

        with self._sqlite_conn() as conn:
            row = conn.execute("SELECT * FROM cae_jobs WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                return None
            now_iso = utcnow().isoformat()
            new_status = status.upper()
            if row["status"] in _TERMINAL_JOB_STATES and new_status != row["status"]:
                return self.get(task_id)
            new_progress = max(0, min(100, progress)) if progress is not None else int(row["progress"])
            new_logs = json.dumps(logs, ensure_ascii=False, default=str) if logs is not None else row["logs_json"]
            new_artifacts = (
                json.dumps(artifacts, ensure_ascii=False, default=str) if artifacts is not None else row["artifacts_json"]
            )
            new_result = (
                json.dumps(result, ensure_ascii=False, default=str) if result is not None else row["result_json"]
            )
            new_error = error if error is not None else row["error"]
            started_at = row["started_at"] or (now_iso if new_status == "RUNNING" else None)
            completed_at = row["completed_at"] or (
                now_iso if new_status in {"COMPLETED", "FAILED", "CANCELLED"} else None
            )
            conn.execute(
                """
                UPDATE cae_jobs
                SET status = ?, progress = ?, logs_json = ?, artifacts_json = ?,
                    result_json = ?, error = ?, updated_at = ?, started_at = ?, completed_at = ?
                WHERE id = ? AND (status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED') OR status = ?)
                """,
                (
                    new_status,
                    new_progress,
                    new_logs,
                    new_artifacts,
                    new_result,
                    new_error,
                    now_iso,
                    started_at,
                    completed_at,
                    task_id,
                    new_status,
                ),
            )
            conn.commit()
        return self.get(task_id)

    def get(self, task_id: str, workspace_id: str | None = None) -> dict[str, Any] | None:
        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                job = session.get(Job, task_id)
                if job is None:
                    return None
                if workspace_id is not None:
                    job_ws = (job.workspace_id or "ws-default").strip() or "ws-default"
                    if job_ws != workspace_id:
                        return None
                return self._serialize(job)

        with self._sqlite_conn() as conn:
            row = conn.execute("SELECT * FROM cae_jobs WHERE id = ?", (task_id,)).fetchone()
            if row is None:
                return None
            job_ws = str(row["workspace_id"] or "ws-default").strip() or "ws-default"
            if workspace_id is not None and job_ws != workspace_id:
                return None
            return self._serialize_row(row)

    def list(
        self,
        project_id: str | None = None,
        workspace_id: str | None = None,
    ) -> list[dict[str, Any]]:
        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                statement = select(Job).order_by(Job.created_at.desc())
                if workspace_id is not None:
                    statement = statement.where(Job.workspace_id == workspace_id)
                if project_id:
                    statement = statement.where(Job.project_id == project_id)
                return [self._serialize(job) for job in session.scalars(statement)]

        clauses: list[str] = []
        params: list[Any] = []
        if workspace_id is not None:
            clauses.append("workspace_id = ?")
            params.append(workspace_id)
        if project_id:
            clauses.append("project_id = ?")
            params.append(project_id)
        where_sql = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        with self._sqlite_conn() as conn:
            rows = conn.execute(
                f"SELECT * FROM cae_jobs {where_sql} ORDER BY created_at DESC",
                params,
            ).fetchall()
            return [self._serialize_row(r) for r in rows]

    def reap_stale_jobs(
        self,
        *,
        older_than_seconds: int = 1800,
        workspace_id: str | None = None,
        dry_run: bool = False,
        reason: str = "Reaped stale non-terminal job (exceeded inactivity threshold).",
    ) -> dict[str, Any]:
        max_age = max(60, int(older_than_seconds))
        cutoff = utcnow().timestamp() - max_age
        reaped_ids: list[str] = []

        def _is_stale(ts: Any) -> bool:
            if ts is None:
                return False
            dt: datetime | None = None
            if isinstance(ts, str):
                s = ts.strip()
                if not s:
                    return False
                try:
                    dt = datetime.fromisoformat(s.replace("Z", "+00:00"))
                except ValueError:
                    return False
            elif isinstance(ts, datetime):
                dt = ts
            elif hasattr(ts, "timestamp"):
                return float(ts.timestamp()) <= cutoff
            if dt is None:
                return False
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.timestamp() <= cutoff

        if self._use_sqlalchemy:
            with Session(self.engine) as session:
                stmt = select(Job).where(Job.status.notin_(tuple(_TERMINAL_JOB_STATES)))
                if workspace_id:
                    stmt = stmt.where(Job.workspace_id == workspace_id)
                candidates = list(session.scalars(stmt))
                now = utcnow()
                for job in candidates:
                    ts = job.updated_at or job.created_at
                    if _is_stale(ts):
                        reaped_ids.append(job.id)
                        if not dry_run:
                            job.status = "FAILED"
                            job.error = reason
                            job.updated_at = now
                            job.completed_at = job.completed_at or now
                if not dry_run and reaped_ids:
                    session.commit()
            return {
                "dry_run": dry_run,
                "older_than_seconds": max_age,
                "reaped_count": len(reaped_ids),
                "task_ids": reaped_ids,
            }

        sql = "SELECT id, updated_at, created_at, workspace_id FROM cae_jobs WHERE status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')"
        params: list[Any] = []
        if workspace_id:
            sql += " AND workspace_id = ?"
            params.append(workspace_id)
        with self._sqlite_conn() as conn:
            rows = conn.execute(sql, params).fetchall()
            now_iso = utcnow().isoformat()
            for r in rows:
                if _is_stale(r["updated_at"] or r["created_at"]):
                    reaped_ids.append(str(r["id"]))
                    if not dry_run:
                        conn.execute(
                            """
                            UPDATE cae_jobs
                            SET status = 'FAILED', error = ?, updated_at = ?, completed_at = COALESCE(completed_at, ?)
                            WHERE id = ? AND status NOT IN ('COMPLETED', 'FAILED', 'CANCELLED')
                            """,
                            (reason, now_iso, now_iso, r["id"]),
                        )
            if not dry_run and reaped_ids:
                conn.commit()
        return {
            "dry_run": dry_run,
            "older_than_seconds": max_age,
            "reaped_count": len(reaped_ids),
            "task_ids": reaped_ids,
        }

    def _serialize(self, job: Any) -> dict[str, Any]:
        return {
            "task_id": job.id,
            "workspace_id": job.workspace_id or "ws-default",
            "project_id": job.project_id,
            "case_id": job.case_id,
            "solver": job.solver,
            "status": job.status,
            "progress": job.progress,
            "payload": self._loads(job.payload_json, {}),
            "result": self._loads(job.result_json, None),
            "error": job.error,
            "logs": self._loads(job.logs_json, []),
            "artifacts": self._loads(job.artifacts_json, []),
            "created_at": job.created_at.isoformat() if job.created_at else None,
            "updated_at": job.updated_at.isoformat() if job.updated_at else None,
            "started_at": job.started_at.isoformat() if job.started_at else None,
            "completed_at": job.completed_at.isoformat() if job.completed_at else None,
        }

    def _serialize_row(self, row: sqlite3.Row) -> dict[str, Any]:
        return {
            "task_id": row["id"],
            "workspace_id": row["workspace_id"] or "ws-default",
            "project_id": row["project_id"],
            "case_id": row["case_id"],
            "solver": row["solver"],
            "status": row["status"],
            "progress": row["progress"],
            "payload": self._loads(row["payload_json"], {}),
            "result": self._loads(row["result_json"], None),
            "error": row["error"],
            "logs": self._loads(row["logs_json"], []),
            "artifacts": self._loads(row["artifacts_json"], []),
            "created_at": row["created_at"],
            "updated_at": row["updated_at"],
            "started_at": row["started_at"],
            "completed_at": row["completed_at"],
        }
