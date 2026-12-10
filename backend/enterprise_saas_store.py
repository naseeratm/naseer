"""
Enterprise Multi-Tenant SaaS Metering, Workspace Config & Custom Materials Store.

STRICT ZERO-MOCK MANDATE:
- Every Core-Hour entry is computed strictly from real parallel_cores * wall_clock_sec / 3600.0
  and persisted in SQLAlchemy / SQLite (`cae_compute_ledger`).
- Every workspace plan limit (`cae_workspace_plans`) and custom engineering material
  (`cae_custom_materials`, including tabular temperature curves f(T) and nonlinear
  stress-strain plasticity curves) is strictly isolated by `workspace_id`.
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

import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

try:
    from sqlalchemy import DateTime, Float, Integer, String, Text, func, select
    from sqlalchemy.orm import Mapped, Session, mapped_column, sessionmaker

    from cae_repository import Base

    HAS_SQLALCHEMY = True
except Exception:
    HAS_SQLALCHEMY = False
    Base = None  # type: ignore[assignment]


VALID_PLAN_TIERS = ("starter", "pro", "enterprise")
DEFAULT_PLAN_LIMITS: Dict[str, float] = {
    "starter": 100.0,
    "pro": 1000.0,
    "enterprise": 10000.0,
}


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _utcnow_iso() -> str:
    return _utcnow().isoformat()


def _month_prefix_utc() -> str:
    return _utcnow().strftime("%Y-%m")


class SaaSStoreError(Exception):
    def __init__(self, status_code: int, code: str, message: str):
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message


if HAS_SQLALCHEMY and Base is not None:

    class ComputeLedgerEntry(Base):  # type: ignore[misc]
        __tablename__ = "cae_compute_ledger"

        id: Mapped[str] = mapped_column(String(64), primary_key=True)
        workspace_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True, default="ws-default")
        task_id: Mapped[str] = mapped_column(String(128), nullable=False, unique=True, index=True)
        project_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True)
        actor_email: Mapped[str] = mapped_column(String(255), nullable=False, default="local@naseer.local")
        solver_type: Mapped[str] = mapped_column(String(64), nullable=False, default="CFD")
        parallel_cores: Mapped[int] = mapped_column(Integer, nullable=False, default=1)
        wall_clock_sec: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
        core_hours: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
        status: Mapped[str] = mapped_column(String(32), nullable=False, default="COMPLETED")
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    class WorkspacePlan(Base):  # type: ignore[misc]
        __tablename__ = "cae_workspace_plans"

        workspace_id: Mapped[str] = mapped_column(String(64), primary_key=True)
        plan_tier: Mapped[str] = mapped_column(String(32), nullable=False, default="pro")
        monthly_core_hours_limit: Mapped[float] = mapped_column(Float, nullable=False, default=1000.0)
        cloud_config_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
        updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    class CustomMaterial(Base):  # type: ignore[misc]
        __tablename__ = "cae_custom_materials"

        id: Mapped[str] = mapped_column(String(64), primary_key=True)
        workspace_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True, default="ws-default")
        owner_email: Mapped[str] = mapped_column(String(255), nullable=False, default="local@naseer.local")
        name: Mapped[str] = mapped_column(String(255), nullable=False)
        category: Mapped[str] = mapped_column(String(64), nullable=False, default="Custom Alloy / Fluid")
        phase_or_type: Mapped[str] = mapped_column(String(32), nullable=False, default="Solid")
        density: Mapped[str] = mapped_column(String(64), nullable=False, default="")
        viscosity: Mapped[str] = mapped_column(String(64), nullable=False, default="")
        thermal_conductivity: Mapped[str] = mapped_column(String(64), nullable=False, default="")
        specific_heat: Mapped[str] = mapped_column(String(64), nullable=False, default="")
        elastic_modulus: Mapped[str] = mapped_column(String(64), nullable=False, default="")
        poisson_ratio: Mapped[str] = mapped_column(String(64), nullable=False, default="")
        yield_strength: Mapped[str] = mapped_column(String(64), nullable=False, default="")
        temperature_curve_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
        stress_strain_curve_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
        notes: Mapped[str] = mapped_column(Text, nullable=False, default="")
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
        updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
else:
    ComputeLedgerEntry = None  # type: ignore[assignment]
    WorkspacePlan = None  # type: ignore[assignment]
    CustomMaterial = None  # type: ignore[assignment]


class EnterpriseSaaSStore:
    """Tenant-isolated compute Core-Hours ledger, workspace plan/HPC config, and custom materials store."""

    def __init__(self, engine: Any = None, *, sqlite_path: Optional[str] = None):
        self._use_sqlalchemy = HAS_SQLALCHEMY and engine is not None and not isinstance(engine, (str, Path))
        self.engine = engine
        self._sqlite_path: Optional[Path] = None

        if self._use_sqlalchemy:
            Base.metadata.create_all(self.engine)  # type: ignore[union-attr]
            self.SessionLocal = sessionmaker(bind=self.engine, expire_on_commit=False, future=True)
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

    def _sqlite_conn(self) -> sqlite3.Connection:
        assert self._sqlite_path is not None
        return _open_hardened_sqlite(str(self._sqlite_path), foreign_keys=False)

    def _init_sqlite_schema(self) -> None:
        with self._sqlite_conn() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS cae_compute_ledger (
                    id TEXT PRIMARY KEY,
                    workspace_id TEXT NOT NULL DEFAULT 'ws-default',
                    task_id TEXT NOT NULL UNIQUE,
                    project_id TEXT,
                    actor_email TEXT NOT NULL DEFAULT 'local@naseer.local',
                    solver_type TEXT NOT NULL DEFAULT 'CFD',
                    parallel_cores INTEGER NOT NULL DEFAULT 1,
                    wall_clock_sec REAL NOT NULL DEFAULT 0.0,
                    core_hours REAL NOT NULL DEFAULT 0.0,
                    status TEXT NOT NULL DEFAULT 'COMPLETED',
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS ix_cae_compute_ledger_ws ON cae_compute_ledger (workspace_id);

                CREATE TABLE IF NOT EXISTS cae_workspace_plans (
                    workspace_id TEXT PRIMARY KEY,
                    plan_tier TEXT NOT NULL DEFAULT 'pro',
                    monthly_core_hours_limit REAL NOT NULL DEFAULT 1000.0,
                    cloud_config_json TEXT,
                    updated_at TEXT NOT NULL
                );

                CREATE TABLE IF NOT EXISTS cae_custom_materials (
                    id TEXT PRIMARY KEY,
                    workspace_id TEXT NOT NULL DEFAULT 'ws-default',
                    owner_email TEXT NOT NULL DEFAULT 'local@naseer.local',
                    name TEXT NOT NULL,
                    category TEXT NOT NULL DEFAULT 'Custom Alloy / Fluid',
                    phase_or_type TEXT NOT NULL DEFAULT 'Solid',
                    density TEXT NOT NULL DEFAULT '',
                    viscosity TEXT NOT NULL DEFAULT '',
                    thermal_conductivity TEXT NOT NULL DEFAULT '',
                    specific_heat TEXT NOT NULL DEFAULT '',
                    elastic_modulus TEXT NOT NULL DEFAULT '',
                    poisson_ratio TEXT NOT NULL DEFAULT '',
                    yield_strength TEXT NOT NULL DEFAULT '',
                    temperature_curve_json TEXT,
                    stress_strain_curve_json TEXT,
                    notes TEXT NOT NULL DEFAULT '',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS ix_cae_custom_materials_ws ON cae_custom_materials (workspace_id);
                """
            )
            conn.commit()

    @staticmethod
    def _clean_workspace(workspace_id: Optional[str]) -> str:
        ws = (workspace_id or "").strip()
        return ws or "ws-default"

    @staticmethod
    def _default_monthly_limit() -> float:
        raw = os.getenv("NASEER_DEFAULT_MONTHLY_CORE_HOURS", "").strip()
        try:
            val = float(raw)
            if val > 0:
                return val
        except ValueError:
            pass
        return DEFAULT_PLAN_LIMITS["pro"]

    # ------------------------------------------------------------------
    # 1. Core-Hours Compute Metering & Workspace Plans
    # ------------------------------------------------------------------
    def record_compute_usage(
        self,
        *,
        workspace_id: str,
        task_id: str,
        project_id: Optional[str],
        actor_email: str,
        solver_type: str,
        parallel_cores: int,
        wall_clock_sec: float,
        status: str = "COMPLETED",
    ) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        clean_task = (task_id or "").strip()
        if not clean_task:
            raise SaaSStoreError(422, "INVALID_TASK_ID", "task_id is required to meter compute usage.")
        cores = max(1, int(parallel_cores or 1))
        sec = max(0.0, float(wall_clock_sec or 0.0))
        core_hours = round((cores * sec) / 3600.0, 6)
        now_dt = _utcnow()
        now_iso = now_dt.isoformat()

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                existing = session.scalar(
                    select(ComputeLedgerEntry).where(ComputeLedgerEntry.task_id == clean_task)
                )
                if existing is not None:
                    return self._serialize_ledger(existing)
                row = ComputeLedgerEntry(
                    id=f"chg_{uuid.uuid4().hex[:12]}",
                    workspace_id=ws,
                    task_id=clean_task,
                    project_id=project_id,
                    actor_email=(actor_email or "local@naseer.local").strip().lower(),
                    solver_type=(solver_type or "CFD")[:64],
                    parallel_cores=cores,
                    wall_clock_sec=round(sec, 3),
                    core_hours=core_hours,
                    status=(status or "COMPLETED").upper()[:32],
                    created_at=now_dt,
                )
                session.add(row)
                session.commit()
                return self._serialize_ledger(row)

        with self._sqlite_conn() as conn:
            existing = conn.execute(
                "SELECT * FROM cae_compute_ledger WHERE task_id = ?", (clean_task,)
            ).fetchone()
            if existing is not None:
                return dict(existing)
            entry_id = f"chg_{uuid.uuid4().hex[:12]}"
            conn.execute(
                """
                INSERT INTO cae_compute_ledger
                    (id, workspace_id, task_id, project_id, actor_email, solver_type,
                     parallel_cores, wall_clock_sec, core_hours, status, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    entry_id,
                    ws,
                    clean_task,
                    project_id,
                    (actor_email or "local@naseer.local").strip().lower(),
                    (solver_type or "CFD")[:64],
                    cores,
                    round(sec, 3),
                    core_hours,
                    (status or "COMPLETED").upper()[:32],
                    now_iso,
                ),
            )
            conn.commit()
            row = conn.execute("SELECT * FROM cae_compute_ledger WHERE id = ?", (entry_id,)).fetchone()
            return dict(row)

    @staticmethod
    def _serialize_ledger(row: Any) -> Dict[str, Any]:
        created = row.created_at.isoformat() if isinstance(row.created_at, datetime) else str(row.created_at)
        return {
            "id": row.id,
            "workspace_id": row.workspace_id,
            "task_id": row.task_id,
            "project_id": row.project_id,
            "actor_email": row.actor_email,
            "solver_type": row.solver_type,
            "parallel_cores": int(row.parallel_cores),
            "wall_clock_sec": float(row.wall_clock_sec),
            "core_hours": float(row.core_hours),
            "status": row.status,
            "created_at": created,
        }

    def get_compute_metering(self, workspace_id: str, *, recent_limit: int = 25) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        month_prefix = _month_prefix_utc()
        plan_tier = "pro"
        monthly_limit = self._default_monthly_limit()
        total_all_time = 0.0
        month_used = 0.0
        jobs_metered = 0
        recent: List[Dict[str, Any]] = []

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                plan = session.get(WorkspacePlan, ws)
                if plan is not None:
                    plan_tier = plan.plan_tier
                    monthly_limit = float(plan.monthly_core_hours_limit)
                rows = list(
                    session.scalars(
                        select(ComputeLedgerEntry)
                        .where(ComputeLedgerEntry.workspace_id == ws)
                        .order_by(ComputeLedgerEntry.created_at.desc())
                    )
                )
                jobs_metered = len(rows)
                for idx, r in enumerate(rows):
                    ch = float(r.core_hours or 0.0)
                    total_all_time += ch
                    ts = r.created_at.isoformat() if isinstance(r.created_at, datetime) else str(r.created_at)
                    if ts.startswith(month_prefix):
                        month_used += ch
                    if idx < recent_limit:
                        recent.append(self._serialize_ledger(r))
        else:
            with self._sqlite_conn() as conn:
                plan_row = conn.execute(
                    "SELECT plan_tier, monthly_core_hours_limit FROM cae_workspace_plans WHERE workspace_id = ?",
                    (ws,),
                ).fetchone()
                if plan_row is not None:
                    plan_tier = str(plan_row["plan_tier"])
                    monthly_limit = float(plan_row["monthly_core_hours_limit"])
                rows = conn.execute(
                    "SELECT * FROM cae_compute_ledger WHERE workspace_id = ? ORDER BY created_at DESC",
                    (ws,),
                ).fetchall()
                jobs_metered = len(rows)
                for idx, r in enumerate(rows):
                    ch = float(r["core_hours"] or 0.0)
                    total_all_time += ch
                    if str(r["created_at"] or "").startswith(month_prefix):
                        month_used += ch
                    if idx < recent_limit:
                        recent.append(dict(r))

        month_used = round(month_used, 6)
        total_all_time = round(total_all_time, 6)
        remaining = round(max(0.0, monthly_limit - month_used), 6)
        percent_used = round(min(100.0, (month_used / monthly_limit) * 100.0), 2) if monthly_limit > 0 else 100.0

        return {
            "workspace_id": ws,
            "billing_period": month_prefix,
            "plan_tier": plan_tier,
            "monthly_core_hours_limit": round(monthly_limit, 3),
            "core_hours_used_month": month_used,
            "core_hours_total": total_all_time,
            "remaining_core_hours": remaining,
            "percent_used": percent_used,
            "quota_exceeded": month_used >= monthly_limit and monthly_limit > 0,
            "jobs_metered": jobs_metered,
            "recent_entries": recent,
        }

    def check_compute_allowance(self, workspace_id: str) -> Dict[str, Any]:
        summary = self.get_compute_metering(workspace_id, recent_limit=1)
        if summary["quota_exceeded"]:
            raise SaaSStoreError(
                402,
                "COMPUTE_QUOTA_EXCEEDED",
                f"Workspace '{summary['workspace_id']}' exhausted its monthly Core-Hours quota "
                f"({summary['core_hours_used_month']:.3f} / {summary['monthly_core_hours_limit']:.1f} Core-Hours). "
                "Upgrade workspace plan or increase the Core-Hours limit in Enterprise Admin.",
            )
        return summary

    def set_workspace_plan(
        self,
        workspace_id: str,
        *,
        plan_tier: str,
        monthly_core_hours_limit: Optional[float] = None,
    ) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        tier = (plan_tier or "").strip().lower()
        if tier not in VALID_PLAN_TIERS:
            raise SaaSStoreError(422, "INVALID_PLAN_TIER", f"plan_tier must be one of: {', '.join(VALID_PLAN_TIERS)}.")
        limit = (
            float(monthly_core_hours_limit)
            if monthly_core_hours_limit is not None
            else DEFAULT_PLAN_LIMITS[tier]
        )
        if limit <= 0:
            raise SaaSStoreError(422, "INVALID_CORE_HOURS_LIMIT", "monthly_core_hours_limit must be > 0.")

        now_dt = _utcnow()
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                row = session.get(WorkspacePlan, ws)
                if row is None:
                    row = WorkspacePlan(
                        workspace_id=ws,
                        plan_tier=tier,
                        monthly_core_hours_limit=limit,
                        updated_at=now_dt,
                    )
                    session.add(row)
                else:
                    row.plan_tier = tier
                    row.monthly_core_hours_limit = limit
                    row.updated_at = now_dt
                session.commit()
        else:
            with self._sqlite_conn() as conn:
                conn.execute(
                    """
                    INSERT INTO cae_workspace_plans (workspace_id, plan_tier, monthly_core_hours_limit, updated_at)
                    VALUES (?, ?, ?, ?)
                    ON CONFLICT(workspace_id) DO UPDATE SET
                        plan_tier = excluded.plan_tier,
                        monthly_core_hours_limit = excluded.monthly_core_hours_limit,
                        updated_at = excluded.updated_at
                    """,
                    (ws, tier, limit, now_dt.isoformat()),
                )
                conn.commit()
        return self.get_compute_metering(ws)

    # ------------------------------------------------------------------
    # 2. Server-Persisted Workspace HPC / Cloud Configuration
    # ------------------------------------------------------------------
    def get_workspace_cloud_config(self, workspace_id: str) -> Optional[Dict[str, Any]]:
        ws = self._clean_workspace(workspace_id)
        raw_json: Optional[str] = None
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                row = session.get(WorkspacePlan, ws)
                raw_json = row.cloud_config_json if row is not None else None
        else:
            with self._sqlite_conn() as conn:
                row = conn.execute(
                    "SELECT cloud_config_json FROM cae_workspace_plans WHERE workspace_id = ?",
                    (ws,),
                ).fetchone()
                raw_json = row["cloud_config_json"] if row is not None else None
        if not raw_json:
            return None
        try:
            parsed = json.loads(raw_json)
            return parsed if isinstance(parsed, dict) else None
        except json.JSONDecodeError:
            return None

    def save_workspace_cloud_config(self, workspace_id: str, config: Dict[str, Any]) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        serialized = json.dumps(config, ensure_ascii=False)
        now_dt = _utcnow()
        default_limit = self._default_monthly_limit()
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                row = session.get(WorkspacePlan, ws)
                if row is None:
                    row = WorkspacePlan(
                        workspace_id=ws,
                        plan_tier="pro",
                        monthly_core_hours_limit=default_limit,
                        cloud_config_json=serialized,
                        updated_at=now_dt,
                    )
                    session.add(row)
                else:
                    row.cloud_config_json = serialized
                    row.updated_at = now_dt
                session.commit()
        else:
            with self._sqlite_conn() as conn:
                conn.execute(
                    """
                    INSERT INTO cae_workspace_plans (workspace_id, plan_tier, monthly_core_hours_limit, cloud_config_json, updated_at)
                    VALUES (?, 'pro', ?, ?, ?)
                    ON CONFLICT(workspace_id) DO UPDATE SET
                        cloud_config_json = excluded.cloud_config_json,
                        updated_at = excluded.updated_at
                    """,
                    (ws, default_limit, serialized, now_dt.isoformat()),
                )
                conn.commit()
        return config

    # ------------------------------------------------------------------
    # 3. Tenant-Isolated Custom Engineering Materials (with f(T) & σ-ε)
    # ------------------------------------------------------------------
    @staticmethod
    def _parse_json_list(raw: Optional[str]) -> List[Dict[str, Any]]:
        if not raw:
            return []
        try:
            val = json.loads(raw)
            return val if isinstance(val, list) else []
        except json.JSONDecodeError:
            return []

    def _serialize_material(self, row: Any, *, is_dict: bool = False) -> Dict[str, Any]:
        get = (lambda k: row[k]) if is_dict else (lambda k: getattr(row, k))
        created = get("created_at")
        updated = get("updated_at")
        return {
            "id": get("id"),
            "workspace_id": get("workspace_id"),
            "owner_email": get("owner_email"),
            "name": get("name"),
            "category": get("category"),
            "phaseOrType": get("phase_or_type"),
            "density": get("density"),
            "viscosity": get("viscosity"),
            "thermalConductivity": get("thermal_conductivity"),
            "specificHeat": get("specific_heat"),
            "elasticModulus": get("elastic_modulus"),
            "poissonRatio": get("poisson_ratio"),
            "yieldStrength": get("yield_strength"),
            "temperatureCurve": self._parse_json_list(get("temperature_curve_json")),
            "stressStrainCurve": self._parse_json_list(get("stress_strain_curve_json")),
            "notes": get("notes") or "",
            "isCustom": True,
            "createdAt": created.isoformat() if isinstance(created, datetime) else str(created),
            "updatedAt": updated.isoformat() if isinstance(updated, datetime) else str(updated),
        }

    def list_materials(self, workspace_id: str) -> List[Dict[str, Any]]:
        ws = self._clean_workspace(workspace_id)
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rows = list(
                    session.scalars(
                        select(CustomMaterial)
                        .where(CustomMaterial.workspace_id == ws)
                        .order_by(CustomMaterial.updated_at.desc())
                    )
                )
                return [self._serialize_material(r) for r in rows]
        with self._sqlite_conn() as conn:
            rows = conn.execute(
                "SELECT * FROM cae_custom_materials WHERE workspace_id = ? ORDER BY updated_at DESC",
                (ws,),
            ).fetchall()
            return [self._serialize_material(r, is_dict=True) for r in rows]

    def save_material(
        self,
        workspace_id: str,
        actor_email: str,
        payload: Dict[str, Any],
    ) -> Dict[str, Any]:
        ws = self._clean_workspace(workspace_id)
        name = str(payload.get("name") or "").strip()
        if not name:
            raise SaaSStoreError(422, "INVALID_MATERIAL", "Material name is required.")

        mat_id = str(payload.get("id") or "").strip() or f"mat_{uuid.uuid4().hex[:10]}"
        category = str(payload.get("category") or "Company Custom").strip()[:64]
        phase = str(payload.get("phaseOrType") or payload.get("phase_or_type") or "Solid").strip()[:32]
        density = str(payload.get("density") or "").strip()[:64]
        viscosity = str(payload.get("viscosity") or "").strip()[:64]
        k_val = str(payload.get("thermalConductivity") or payload.get("thermal_conductivity") or "").strip()[:64]
        cp_val = str(payload.get("specificHeat") or payload.get("specific_heat") or "").strip()[:64]
        e_val = str(payload.get("elasticModulus") or payload.get("elastic_modulus") or "").strip()[:64]
        nu_val = str(payload.get("poissonRatio") or payload.get("poisson_ratio") or "").strip()[:64]
        sy_val = str(payload.get("yieldStrength") or payload.get("yield_strength") or "").strip()[:64]
        notes = str(payload.get("notes") or "").strip()[:2000]

        temp_curve = payload.get("temperatureCurve") or payload.get("temperature_curve") or []
        ss_curve = payload.get("stressStrainCurve") or payload.get("stress_strain_curve") or []
        temp_json = json.dumps(temp_curve, ensure_ascii=False) if isinstance(temp_curve, list) else "[]"
        ss_json = json.dumps(ss_curve, ensure_ascii=False) if isinstance(ss_curve, list) else "[]"

        now_dt = _utcnow()
        owner = (actor_email or "local@naseer.local").strip().lower()

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                existing = session.get(CustomMaterial, mat_id)
                if existing is not None and existing.workspace_id != ws:
                    raise SaaSStoreError(404, "MATERIAL_NOT_FOUND", "Material not found in this workspace.")
                if existing is None:
                    row = CustomMaterial(
                        id=mat_id,
                        workspace_id=ws,
                        owner_email=owner,
                        name=name[:255],
                        category=category,
                        phase_or_type=phase,
                        density=density,
                        viscosity=viscosity,
                        thermal_conductivity=k_val,
                        specific_heat=cp_val,
                        elastic_modulus=e_val,
                        poisson_ratio=nu_val,
                        yield_strength=sy_val,
                        temperature_curve_json=temp_json,
                        stress_strain_curve_json=ss_json,
                        notes=notes,
                        created_at=now_dt,
                        updated_at=now_dt,
                    )
                    session.add(row)
                else:
                    row = existing
                    row.name = name[:255]
                    row.category = category
                    row.phase_or_type = phase
                    row.density = density
                    row.viscosity = viscosity
                    row.thermal_conductivity = k_val
                    row.specific_heat = cp_val
                    row.elastic_modulus = e_val
                    row.poisson_ratio = nu_val
                    row.yield_strength = sy_val
                    row.temperature_curve_json = temp_json
                    row.stress_strain_curve_json = ss_json
                    row.notes = notes
                    row.updated_at = now_dt
                session.commit()
                return self._serialize_material(row)

        with self._sqlite_conn() as conn:
            existing = conn.execute(
                "SELECT workspace_id FROM cae_custom_materials WHERE id = ?", (mat_id,)
            ).fetchone()
            if existing is not None and existing["workspace_id"] != ws:
                raise SaaSStoreError(404, "MATERIAL_NOT_FOUND", "Material not found in this workspace.")
            now_iso = now_dt.isoformat()
            if existing is None:
                conn.execute(
                    """
                    INSERT INTO cae_custom_materials
                        (id, workspace_id, owner_email, name, category, phase_or_type,
                         density, viscosity, thermal_conductivity, specific_heat,
                         elastic_modulus, poisson_ratio, yield_strength,
                         temperature_curve_json, stress_strain_curve_json, notes,
                         created_at, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        mat_id, ws, owner, name[:255], category, phase,
                        density, viscosity, k_val, cp_val, e_val, nu_val, sy_val,
                        temp_json, ss_json, notes, now_iso, now_iso,
                    ),
                )
            else:
                conn.execute(
                    """
                    UPDATE cae_custom_materials
                    SET name = ?, category = ?, phase_or_type = ?, density = ?, viscosity = ?,
                        thermal_conductivity = ?, specific_heat = ?, elastic_modulus = ?,
                        poisson_ratio = ?, yield_strength = ?, temperature_curve_json = ?,
                        stress_strain_curve_json = ?, notes = ?, updated_at = ?
                    WHERE id = ? AND workspace_id = ?
                    """,
                    (
                        name[:255], category, phase, density, viscosity,
                        k_val, cp_val, e_val, nu_val, sy_val, temp_json, ss_json,
                        notes, now_iso, mat_id, ws,
                    ),
                )
            conn.commit()
            row = conn.execute("SELECT * FROM cae_custom_materials WHERE id = ?", (mat_id,)).fetchone()
            return self._serialize_material(row, is_dict=True)

    def delete_material(self, workspace_id: str, material_id: str) -> None:
        ws = self._clean_workspace(workspace_id)
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                row = session.scalar(
                    select(CustomMaterial).where(
                        CustomMaterial.id == material_id,
                        CustomMaterial.workspace_id == ws,
                    )
                )
                if row is None:
                    raise SaaSStoreError(404, "MATERIAL_NOT_FOUND", "Material not found in this workspace.")
                session.delete(row)
                session.commit()
                return
        with self._sqlite_conn() as conn:
            cur = conn.execute(
                "DELETE FROM cae_custom_materials WHERE id = ? AND workspace_id = ?",
                (material_id, ws),
            )
            conn.commit()
            if cur.rowcount == 0:
                raise SaaSStoreError(404, "MATERIAL_NOT_FOUND", "Material not found in this workspace.")
