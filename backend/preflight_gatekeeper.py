"""NASEER Universal CAE Studio — Phase 2 Pre-Flight Gatekeeper & Tiered Queue Router.

Deterministic pre-dispatch engineering gatekeeper that:
1. Estimates mesh cell count, solver RAM footprint (MB), and recommended MPI cores
   from domain geometry, mesh size, physics model, and time mode.
2. Routes workloads across isolated Celery queues:
   - queue_fast     : interactive/lightweight tasks (<50k cells, telemetry, CAD preview/inspect, VTK post).
   - queue_standard : standard 2D/3D engineering runs (50k-500k cells).
   - queue_heavy    : heavy 3D/multiphysics/FSI/CHT/VOF/optimization/V&V/large sweeps (>500k cells).
3. Rejects OOM-prone or oversized jobs before broker dispatch with actionable
   mesh-size recommendations (HTTP 507 / 422).
"""

from __future__ import annotations

import math
import os
from typing import Any, Dict, List, Mapping, Optional, Tuple

QUEUE_FAST = "queue_fast"
QUEUE_STANDARD = "queue_standard"
QUEUE_HEAVY = "queue_heavy"
VALID_QUEUES: Tuple[str, str, str] = (QUEUE_FAST, QUEUE_STANDARD, QUEUE_HEAVY)

INTERACTIVE_FAST_ACTIONS = frozenset(
    {
        "telemetry",
        "probe",
        "cad_preview",
        "cad_inspect",
        "cad_extract_fluid",
        "cad_prepare_multibody",
        "volumetric_post",
    }
)

ALWAYS_HEAVY_ACTIONS = frozenset(
    {
        "vv_suite",
        "optimization",
        "adjoint_optimization",
    }
)

ALWAYS_HEAVY_PHYSICS = frozenset(
    {
        "FSI_2Way",
        "CHT_MultiRegion",
        "Multiphase_VOF",
    }
)

# Realistic per-cell RAM footprint in KB (solver fields + sparse linear system + scratch)
_PHYSICS_KB_PER_CELL: Dict[str, float] = {
    "Thermal_Steady": 1.8,
    "Thermal_Transient": 2.1,
    "Thermal_Radiation": 2.4,
    "Thermal": 1.9,
    "Structural_Static": 3.2,
    "Structural_Dynamic": 3.8,
    "Structural_Buckling": 4.0,
    "FEA": 3.2,
    "Thermal_Structural": 4.2,
    "CFD_Incompressible": 2.8,
    "CFD": 2.8,
    "CFD_Compressible": 4.2,
    "Multiphase_VOF": 4.5,
    "CHT_Coupled": 4.6,
    "CHT_MultiRegion": 5.2,
    "FSI_2Way": 6.5,
    "Electromagnetic": 3.5,
    "Acoustics": 3.0,
    "Multiphysics": 5.0,
}

STATIC_TASK_QUEUE_MAP: Dict[str, str] = {
    # Fast / interactive control-plane tasks
    "universal_dispatcher.sample_telemetry": QUEUE_FAST,
    "universal_dispatcher.probe_capabilities": QUEUE_FAST,
    "universal_dispatcher.preview_cad": QUEUE_FAST,
    "universal_dispatcher.post_volume_metadata": QUEUE_FAST,
    "universal_dispatcher.post_volume_surface_binary": QUEUE_FAST,
    "universal_dispatcher.post_volume_slice_binary": QUEUE_FAST,
    "universal_dispatcher.post_volume_streamlines_binary": QUEUE_FAST,
    "universal_dispatcher.post_volume_isosurface_binary": QUEUE_FAST,
    "universal_dispatcher.cad_inspect_assembly": QUEUE_FAST,
    "universal_dispatcher.cad_extract_fluid": QUEUE_FAST,
    "universal_dispatcher.cad_prepare_multibody": QUEUE_FAST,
    # Standard compute tasks (dynamically promoted/demoted by Pre-Flight Gatekeeper)
    "universal_dispatcher.run_simulation": QUEUE_STANDARD,
    "universal_dispatcher.resume_simulation": QUEUE_STANDARD,
    "universal_dispatcher.generate_mesh": QUEUE_STANDARD,
    # Heavy HPC orchestration tasks
    "universal_dispatcher.run_mesh_study_task": QUEUE_HEAVY,
    "universal_dispatcher.run_vv_suite_task": QUEUE_HEAVY,
    "universal_dispatcher.run_optimization_study_task": QUEUE_HEAVY,
    "universal_dispatcher.run_adjoint_optimization_task": QUEUE_HEAVY,
}

TIER_TIME_LIMITS_SEC: Dict[str, Tuple[int, int]] = {
    QUEUE_FAST: (120, 180),
    QUEUE_STANDARD: (900, 960),
    QUEUE_HEAVY: (3600, 3900),
}


class PreflightRejectionError(RuntimeError):
    """Raised when a job violates pre-flight resource or geometry safety thresholds."""

    def __init__(
        self,
        *,
        code: str,
        message: str,
        status_code: int = 507,
        report: Optional[Dict[str, Any]] = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.message = message
        self.status_code = int(status_code)
        self.report: Dict[str, Any] = dict(report or {})

    def to_response_body(self) -> Dict[str, Any]:
        return {
            "success": False,
            "code": self.code,
            "error": self.message,
            "preflight": self.report,
        }


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    try:
        return max(minimum, int(os.getenv(name, str(default))))
    except (TypeError, ValueError):
        return max(minimum, default)


def _env_float(name: str, default: float, minimum: float = 0.0) -> float:
    try:
        val = float(os.getenv(name, str(default)))
        return val if math.isfinite(val) and val >= minimum else default
    except (TypeError, ValueError):
        return default


def _safe_float(val: Any, default: float) -> float:
    if val is None:
        return default
    try:
        out = float(val)
        return out if math.isfinite(out) else default
    except (TypeError, ValueError):
        return default


def resolve_static_task_queue(task_name: str) -> str:
    """Return the default Celery queue for a registered task name."""
    return STATIC_TASK_QUEUE_MAP.get(task_name, QUEUE_STANDARD)


def build_celery_task_routes() -> Dict[str, Dict[str, str]]:
    """Build Celery `task_routes` dict mapping every task to its isolated queue."""
    return {task_name: {"queue": q} for task_name, q in STATIC_TASK_QUEUE_MAP.items()}


def _is_3d_workload(payload: Mapping[str, Any], physics_type: str, depth_z: float) -> bool:
    dim = payload.get("dimension") or payload.get("geometry_dimension")
    if isinstance(dim, str):
        d_low = dim.strip().lower()
        if d_low in {"2", "2d"}:
            return False
        if d_low in {"3", "3d"}:
            return True
    elif isinstance(dim, (int, float)):
        return int(dim) >= 3

    if payload.get("is_2d") is True:
        return False
    if payload.get("is_3d") is True:
        return True
    if physics_type in ALWAYS_HEAVY_PHYSICS:
        return True
    for cad_key in ("uploaded_file_path", "prepared_cad_path", "cad_file_b64", "cad_stl_b64"):
        raw = payload.get(cad_key)
        if isinstance(raw, str) and raw.strip():
            return True
    return depth_z > 0.0


def evaluate_preflight(
    payload: Optional[Mapping[str, Any]] = None,
    *,
    action: str = "simulation",
) -> Dict[str, Any]:
    """Deterministically estimate cells, memory, queue tier, and admission verdict."""
    data: Dict[str, Any] = dict(payload or {})
    act = (action or "simulation").strip().lower()

    max_cells = _env_int("NASEER_MAX_PREFLIGHT_CELLS", 2_500_000, minimum=1_000)
    max_ram_mb = _env_float("NASEER_MAX_PREFLIGHT_RAM_MB", 5120.0, minimum=128.0)
    std_max_cells = min(max_cells, _env_int("NASEER_STANDARD_MAX_CELLS", 500_000, minimum=1_000))
    std_max_ram_mb = min(max_ram_mb, _env_float("NASEER_STANDARD_MAX_RAM_MB", 3072.0, minimum=128.0))
    fast_max_cells = min(std_max_cells, _env_int("NASEER_FAST_MAX_CELLS", 50_000, minimum=1_000))
    fast_max_ram_mb = min(std_max_ram_mb, _env_float("NASEER_FAST_MAX_RAM_MB", 512.0, minimum=128.0))
    max_mpi_cores = _env_int("NASEER_MPI_CORES_PER_WORKER", 4, minimum=1)
    base_overhead_mb = _env_float("NASEER_SOLVER_BASE_RAM_MB", 128.0, minimum=32.0)

    if act in INTERACTIVE_FAST_ACTIONS:
        soft_lim, hard_lim = TIER_TIME_LIMITS_SEC[QUEUE_FAST]
        return {
            "allowed": True,
            "action": act,
            "tier": "fast",
            "queue": QUEUE_FAST,
            "physics_type": str(data.get("physics_type") or data.get("simulation_type") or "interactive"),
            "is_3d": False,
            "estimated_cells": 0,
            "estimated_ram_mb": round(base_overhead_mb, 1),
            "recommended_cores": 1,
            "time_limits_sec": {"soft": soft_lim, "hard": hard_lim},
            "limits": {"max_cells": max_cells, "max_ram_mb": max_ram_mb},
            "warnings": [],
            "recommendations": [],
            "rejection_code": None,
            "http_status": 200,
        }

    physics_type = str(data.get("physics_type") or data.get("simulation_type") or "CFD_Incompressible")
    width_x = _safe_float(data.get("width_x"), 1.0)
    height_y = _safe_float(data.get("height_y"), 0.4)
    depth_z = _safe_float(data.get("depth_z"), 0.1)
    mesh_size = _safe_float(data.get("mesh_size"), 0.1)

    if width_x <= 0.0 or height_y <= 0.0 or depth_z < 0.0:
        return {
            "allowed": False,
            "action": act,
            "tier": "rejected",
            "queue": QUEUE_STANDARD,
            "physics_type": physics_type,
            "is_3d": False,
            "estimated_cells": 0,
            "estimated_ram_mb": 0.0,
            "recommended_cores": 1,
            "limits": {"max_cells": max_cells, "max_ram_mb": max_ram_mb},
            "warnings": ["Domain dimensions must be strictly positive (width_x > 0, height_y > 0, depth_z >= 0)."],
            "recommendations": ["Specify positive physical dimensions in meters."],
            "rejection_code": "PREFLIGHT_INVALID_DOMAIN",
            "http_status": 422,
        }

    if mesh_size <= 0.0:
        return {
            "allowed": False,
            "action": act,
            "tier": "rejected",
            "queue": QUEUE_STANDARD,
            "physics_type": physics_type,
            "is_3d": False,
            "estimated_cells": 0,
            "estimated_ram_mb": 0.0,
            "recommended_cores": 1,
            "limits": {"max_cells": max_cells, "max_ram_mb": max_ram_mb},
            "warnings": ["Characteristic mesh_size must be strictly positive."],
            "recommendations": ["Set mesh_size > 0 (e.g. 0.02 - 0.1 m)."],
            "rejection_code": "PREFLIGHT_INVALID_MESH_SIZE",
            "http_status": 422,
        }

    is_3d = _is_3d_workload(data, physics_type, depth_z)

    explicit_cells = data.get("estimated_cells") or data.get("mesh_cells")
    if isinstance(explicit_cells, (int, float)) and math.isfinite(float(explicit_cells)) and float(explicit_cells) > 0:
        base_cells = int(math.ceil(float(explicit_cells)))
    elif all(isinstance(data.get(k), (int, float)) and float(data[k]) > 0 for k in ("nx", "ny")):
        nx = max(1, int(math.ceil(float(data["nx"]))))
        ny = max(1, int(math.ceil(float(data["ny"]))))
        nz = max(1, int(math.ceil(float(data["nz"])))) if is_3d and data.get("nz") else 1
        base_cells = nx * ny * nz
    else:
        nx = max(4, int(math.ceil(width_x / mesh_size)))
        ny = max(4, int(math.ceil(height_y / mesh_size)))
        if is_3d:
            eff_depth = depth_z if depth_z > 0.0 else mesh_size
            nz = max(1, int(math.ceil(eff_depth / mesh_size)))
        else:
            nz = 1
        base_cells = nx * ny * nz

    # Action-specific grid scaling (e.g. GCI fine mesh runs at finer resolution)
    action_cell_mult = 1.0
    sweep_samples = 1
    if act == "mesh_study":
        action_cell_mult = 4.0 if is_3d else 2.25
    elif act == "parametric_sweep":
        vals = data.get("values")
        if isinstance(vals, list) and vals:
            sweep_samples = len(vals)

    estimated_cells = int(math.ceil(base_cells * action_cell_mult))

    kb_per_cell = _PHYSICS_KB_PER_CELL.get(physics_type, 3.0)
    time_mode = str(data.get("time_mode") or "steady").strip().lower()
    is_transient = time_mode == "transient" or "transient" in physics_type.lower() or physics_type in {"FSI_2Way", "Multiphase_VOF"}
    transient_mult = 1.25 if is_transient else 1.0
    turbulence = str(data.get("turbulence_model") or "laminar").strip().lower()
    turb_mult = 1.15 if turbulence not in {"", "laminar", "none"} else 1.0

    estimated_ram_mb = base_overhead_mb + (estimated_cells * kb_per_cell * transient_mult * turb_mult) / 1024.0
    estimated_ram_mb = round(estimated_ram_mb, 1)

    warnings: List[str] = []
    recommendations: List[str] = []

    # Admission check
    rejection_code: Optional[str] = None
    http_status = 200
    if estimated_cells > max_cells:
        rejection_code = "PREFLIGHT_CELL_LIMIT_EXCEEDED"
        http_status = 422
    elif estimated_ram_mb > max_ram_mb:
        rejection_code = "PREFLIGHT_MEMORY_LIMIT_EXCEEDED"
        http_status = 507

    suggested_min_mesh_size: Optional[float] = None
    if rejection_code is not None:
        ram_budget_cells = int(
            max(
                1000.0,
                ((max_ram_mb - base_overhead_mb) * 1024.0) / max(0.5, kb_per_cell * transient_mult * turb_mult),
            )
        )
        safe_cell_target = max(1000, int(min(max_cells, ram_budget_cells) / max(1.0, action_cell_mult) * 0.90))
        if is_3d and depth_z > 0.0:
            vol = width_x * height_y * depth_z
            suggested_min_mesh_size = round((vol / safe_cell_target) ** (1.0 / 3.0), 5)
        else:
            area = width_x * height_y
            suggested_min_mesh_size = round((area / safe_cell_target) ** 0.5, 5)
        warnings.append(
            f"Estimated workload ({estimated_cells:,} cells, {estimated_ram_mb:,.1f} MB RAM) exceeds pre-flight safety limit "
            f"({max_cells:,} cells / {max_ram_mb:,.0f} MB RAM)."
        )
        recommendations.append(
            f"Increase mesh_size to at least {suggested_min_mesh_size} m (or switch to 2D symmetry) before re-submitting."
        )

    # Queue tier classification
    force_heavy = (
        act in ALWAYS_HEAVY_ACTIONS
        or physics_type in ALWAYS_HEAVY_PHYSICS
        or (act == "parametric_sweep" and sweep_samples >= 4)
        or (act == "mesh_study" and (is_3d or estimated_cells > fast_max_cells))
        or estimated_cells > std_max_cells
        or estimated_ram_mb > std_max_ram_mb
        or (is_3d and is_transient and estimated_cells > fast_max_cells)
    )
    if force_heavy:
        queue = QUEUE_HEAVY
        tier = "heavy"
        recommended_cores = max_mpi_cores
    elif estimated_cells <= fast_max_cells and estimated_ram_mb <= fast_max_ram_mb and act in {"simulation", "resume", "mesh_generate", "parametric_sweep"}:
        queue = QUEUE_FAST
        tier = "fast"
        recommended_cores = 1
    else:
        queue = QUEUE_STANDARD
        tier = "standard"
        recommended_cores = min(max_mpi_cores, 2 if estimated_cells <= 200_000 else max_mpi_cores)

    if rejection_code is None and queue == QUEUE_HEAVY:
        warnings.append("Routed to dedicated heavy HPC queue (queue_heavy) with single-job isolation to protect API & fast workers.")

    soft_lim, hard_lim = TIER_TIME_LIMITS_SEC[queue]
    return {
        "allowed": rejection_code is None,
        "action": act,
        "tier": "rejected" if rejection_code else tier,
        "queue": queue,
        "physics_type": physics_type,
        "is_3d": is_3d,
        "is_transient": is_transient,
        "sweep_samples": sweep_samples,
        "estimated_cells": estimated_cells,
        "estimated_ram_mb": estimated_ram_mb,
        "recommended_cores": recommended_cores,
        "suggested_min_mesh_size": suggested_min_mesh_size,
        "time_limits_sec": {"soft": soft_lim, "hard": hard_lim},
        "limits": {
            "fast_max_cells": fast_max_cells,
            "standard_max_cells": std_max_cells,
            "max_cells": max_cells,
            "max_ram_mb": max_ram_mb,
        },
        "warnings": warnings,
        "recommendations": recommendations,
        "rejection_code": rejection_code,
        "http_status": http_status,
    }


def enforce_preflight(
    payload: Optional[Mapping[str, Any]] = None,
    *,
    action: str = "simulation",
) -> Dict[str, Any]:
    """Evaluate pre-flight constraints and raise PreflightRejectionError if unsafe."""
    report = evaluate_preflight(payload, action=action)
    enforced = os.getenv("NASEER_PREFLIGHT_ENFORCE", "1").strip().lower() not in {"0", "false", "no", "off"}
    if enforced and not report["allowed"]:
        msg = " ".join(report.get("warnings") or ["Simulation exceeds pre-flight safety budget."])
        if report.get("recommendations"):
            msg = f"{msg} {' '.join(report['recommendations'])}"
        raise PreflightRejectionError(
            code=str(report.get("rejection_code") or "PREFLIGHT_REJECTED"),
            message=msg,
            status_code=int(report.get("http_status") or 422),
            report=report,
        )
    return report


class QueueBackpressureError(RuntimeError):
    """Raised when a target Celery queue reaches its configured saturation depth."""

    def __init__(self, *, queue: str, depth: int, max_depth: int, retry_after_seconds: int = 30) -> None:
        self.code = "QUEUE_SATURATED"
        self.status_code = 503
        self.queue = str(queue)
        self.depth = int(depth)
        self.max_depth = int(max_depth)
        self.retry_after_seconds = max(5, int(retry_after_seconds))
        self.message = (
            f"Target compute queue '{self.queue}' is saturated ({self.depth}/{self.max_depth} queued jobs). "
            f"Retry after {self.retry_after_seconds}s."
        )
        super().__init__(self.message)

    def to_response_body(self) -> Dict[str, Any]:
        return {
            "success": False,
            "code": self.code,
            "error": self.message,
            "queue": self.queue,
            "depth": self.depth,
            "max_depth": self.max_depth,
            "retry_after_seconds": self.retry_after_seconds,
        }


def get_queue_depth_limits() -> Dict[str, int]:
    return {
        QUEUE_FAST: _env_int("NASEER_MAX_FAST_QUEUE_DEPTH", 200, minimum=1),
        QUEUE_STANDARD: _env_int("NASEER_MAX_STANDARD_QUEUE_DEPTH", 64, minimum=1),
        QUEUE_HEAVY: _env_int("NASEER_MAX_HEAVY_QUEUE_DEPTH", 16, minimum=1),
    }


def read_redis_queue_depths(redis_client: Optional[Any]) -> Dict[str, Any]:
    limits = get_queue_depth_limits()
    depths: Dict[str, int] = {q: 0 for q in VALID_QUEUES}
    available = False
    if redis_client is not None and hasattr(redis_client, "llen"):
        try:
            for q in VALID_QUEUES:
                depths[q] = max(0, int(redis_client.llen(q) or 0))
            available = True
        except Exception:
            available = False
            depths = {q: 0 for q in VALID_QUEUES}
    saturated = {q: bool(available and depths[q] >= limits[q]) for q in VALID_QUEUES}
    return {
        "available": available,
        "depths": depths,
        "limits": limits,
        "saturated": saturated,
        "total_queued": sum(depths.values()),
    }


def enforce_queue_backpressure(queue: str, redis_client: Optional[Any], *, incoming_count: int = 1) -> Dict[str, Any]:
    limits = get_queue_depth_limits()
    max_depth = limits.get(queue, limits[QUEUE_STANDARD])
    enforced = os.getenv("NASEER_BACKPRESSURE_ENFORCE", "1").strip().lower() not in {"0", "false", "no", "off"}
    if not enforced or redis_client is None or not hasattr(redis_client, "llen"):
        return {"enforced": False, "queue": queue, "depth": 0, "max_depth": max_depth}
    try:
        depth = max(0, int(redis_client.llen(queue) or 0))
    except Exception:
        return {"enforced": False, "queue": queue, "depth": 0, "max_depth": max_depth}
    inc = max(1, int(incoming_count))
    if depth >= max_depth or (inc > 1 and depth + inc > max_depth):
        retry_after = _env_int("NASEER_BACKPRESSURE_RETRY_AFTER_SEC", 30, minimum=5)
        raise QueueBackpressureError(queue=queue, depth=depth, max_depth=max_depth, retry_after_seconds=retry_after)
    return {"enforced": True, "queue": queue, "depth": depth, "max_depth": max_depth}
