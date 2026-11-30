"""Closed-Loop Numerical Solver Diagnostic & Auto-Remediation Engine (Directive 12).

Zero-Mock Engineering Policy:
- Parses strictly real solver artifacts (`solver.log`, `checkMesh.log`, `courant_history`,
  `mesh_quality`, `residuals`, `convergence_history`, `y_plus`, and `error` fields).
- NEVER fabricates errors, warnings, or synthetic fixes on healthy converged runs.
- Strictly confines all on-disk log reads inside the job's verified case directory.
"""

from __future__ import annotations

import math
import re
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union


class DiagnosticsError(Exception):
    """Typed diagnostic error carrying HTTP status code and machine-readable code."""

    def __init__(self, status_code: int, code: str, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code
        self.code = code
        self.detail = detail


# Strict allowlist of safe numerical/solver parameters that diagnostics or custom_patch may propose.
# Explicitly excludes filesystem paths, workspace IDs, uploaded CAD blobs, and auth/identity fields.
SAFE_PATCH_FIELDS: Dict[str, type] = {
    "mesh_size": float,
    "time_step": float,
    "end_time": float,
    "time_mode": str,
    "adaptive_time_stepping": bool,
    "max_co": float,
    "max_alpha_co": float,
    "max_delta_t": float,
    "solver_relaxation_preset": str,
    "relaxation_p": float,
    "relaxation_u": float,
    "relaxation_t": float,
    "discretization_scheme": str,
    "non_orthogonal_correctors": int,
    "turbulence_model": str,
    "inflation_layers": int,
    "first_layer_height": float,
    "growth_rate": float,
    "solver_iterations": int,
    "residual_target": float,
    "nonlinear": bool,
    "element_order": int,
    "allow_poor_mesh": bool,
}

_COURANT_LINE_RE = re.compile(
    r"Courant\s+Number\s+mean:\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\s+max:\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)",
    re.IGNORECASE,
)
_NON_ORTHO_RE = re.compile(
    r"(?:Mesh\s+non-orthogonality\s+Max|max_non_orthogonality)\s*[:=]\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)",
    re.IGNORECASE,
)
_SKEWNESS_RE = re.compile(
    r"(?:Max\s+skewness|max_skewness)\s*[:=]\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)",
    re.IGNORECASE,
)
_YPLUS_RE = re.compile(
    r"y\+\s*(?:\([^)]*\))?\s*[:=].*?(?:max\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)).*?(?:average\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?))?",
    re.IGNORECASE,
)
_CONTINUITY_ERR_RE = re.compile(
    r"time\s+step\s+continuity\s+errors\s*:.*?(?:cumulative\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|nan|inf|-inf))",
    re.IGNORECASE,
)
_RESIDUAL_LINE_RE = re.compile(
    r"Solving\s+for\s+([A-Za-z0-9_]+),\s+Initial\s+residual\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|nan|inf),\s+Final\s+residual\s*=\s*([+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|nan|inf)",
    re.IGNORECASE,
)


def _safe_float(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool):
        return None
    try:
        parsed = float(val)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(parsed):
        return None
    return parsed


def _safe_int(val: Any) -> Optional[int]:
    if val is None or isinstance(val, bool):
        return None
    try:
        parsed = int(round(float(val)))
    except (TypeError, ValueError):
        return None
    return parsed


def _read_confined_log_tail(
    case_dir: Optional[Union[str, Path]],
    filename: str,
    *,
    allowed_roots: Optional[Sequence[Path]] = None,
    max_bytes: int = 2_000_000,
) -> List[str]:
    """Read a solver log file strictly confined inside case_dir (and allowed_roots if given)."""
    if not case_dir:
        return []
    if "/" in filename or "\\" in filename or ".." in filename:
        raise DiagnosticsError(400, "INVALID_LOG_FILENAME", "Invalid log filename requested.")
    try:
        base = Path(case_dir).resolve()
    except Exception:
        return []
    if not base.is_dir():
        return []
    if allowed_roots:
        resolved_roots = [Path(r).resolve() for r in allowed_roots if r]
        if not any(base == root or base.is_relative_to(root) for root in resolved_roots):
            raise DiagnosticsError(
                403,
                "INVALID_CASE_PATH",
                "Case directory lies outside allowed job storage roots.",
            )

    target = (base / filename).resolve()
    if not target.is_relative_to(base) or not target.is_file():
        return []

    try:
        size = target.stat().st_size
        with target.open("rb") as fh:
            if size > max_bytes:
                fh.seek(max(0, size - max_bytes))
            raw = fh.read(max_bytes)
        text = raw.decode("utf-8", errors="replace")
        return text.splitlines()
    except OSError:
        return []


def _extract_nested_dict(job_record: Dict[str, Any]) -> Tuple[Dict[str, Any], Dict[str, Any], Dict[str, Any]]:
    payload = job_record.get("payload") or job_record.get("input") or {}
    if not isinstance(payload, dict):
        payload = {}
    result = job_record.get("result") or {}
    if not isinstance(result, dict):
        result = {}
    nested = result.get("data") if isinstance(result.get("data"), dict) else {}
    solver_results = nested.get("solver_results") if isinstance(nested.get("solver_results"), dict) else {}
    merged_result: Dict[str, Any] = {}
    merged_result.update(nested)
    merged_result.update(solver_results)
    merged_result.update(result)
    return payload, result, merged_result


def _collect_all_log_lines(
    job_record: Dict[str, Any],
    case_dir: Optional[Union[str, Path]],
    allowed_roots: Optional[Sequence[Path]],
) -> Tuple[List[str], List[str]]:
    """Return (solver_lines, checkmesh_lines) from job record + confined case files."""
    solver_lines: List[str] = []
    checkmesh_lines: List[str] = []

    raw_error = job_record.get("error")
    if isinstance(raw_error, str) and raw_error.strip():
        solver_lines.extend(raw_error.splitlines())

    raw_logs = job_record.get("logs")
    if isinstance(raw_logs, list):
        for entry in raw_logs:
            if isinstance(entry, str) and entry.strip():
                solver_lines.append(entry)

    result = job_record.get("result")
    if isinstance(result, dict):
        for key in ("logs", "solver_logs", "stderr", "stdout"):
            val = result.get(key)
            if isinstance(val, list):
                solver_lines.extend(str(x) for x in val if str(x).strip())
            elif isinstance(val, str) and val.strip():
                solver_lines.extend(val.splitlines())
        if isinstance(result.get("error"), str) and result["error"].strip():
            solver_lines.extend(result["error"].splitlines())

    if case_dir is not None:
        disk_solver = _read_confined_log_tail(case_dir, "solver.log", allowed_roots=allowed_roots)
        disk_checkmesh = _read_confined_log_tail(case_dir, "checkMesh.log", allowed_roots=allowed_roots)
        solver_lines.extend(disk_solver)
        checkmesh_lines.extend(disk_checkmesh)

    return solver_lines, checkmesh_lines


def _extract_final_residuals(merged_result: Dict[str, Any], solver_lines: List[str]) -> Tuple[Dict[str, List[float]], List[str]]:
    """Extract real residual histories (from structured result or solver.log lines)."""
    histories: Dict[str, List[float]] = {}
    nan_lines: List[str] = []

    for key in ("residuals", "live_residuals", "convergence_history"):
        raw = merged_result.get(key)
        if isinstance(raw, dict):
            for field_name, series in raw.items():
                if isinstance(series, list):
                    vals: List[float] = []
                    for pt in series:
                        if isinstance(pt, dict):
                            v = _safe_float(pt.get("value") if "value" in pt else pt.get("residual"))
                        else:
                            v = _safe_float(pt)
                        if v is not None:
                            vals.append(v)
                    if vals:
                        histories[str(field_name)] = vals
                else:
                    v = _safe_float(series)
                    if v is not None:
                        histories[str(field_name)] = [v]

    for line in solver_lines:
        m = _RESIDUAL_LINE_RE.search(line)
        if m:
            fld = m.group(1)
            raw_init = m.group(2).lower()
            raw_final = m.group(3).lower()
            if raw_init in {"nan", "inf", "-inf"} or raw_final in {"nan", "inf", "-inf"}:
                nan_lines.append(line.strip())
                continue
            val = _safe_float(raw_final)
            if val is not None:
                histories.setdefault(fld, []).append(val)

    return histories, nan_lines


def sanitize_parameter_patch(raw_patch: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Validate and coerce an untrusted parameter patch against SAFE_PATCH_FIELDS."""
    if not raw_patch:
        return {}
    if not isinstance(raw_patch, dict):
        raise DiagnosticsError(422, "INVALID_PATCH", "custom_patch must be a JSON object.")

    clean: Dict[str, Any] = {}
    for key, value in raw_patch.items():
        if key not in SAFE_PATCH_FIELDS:
            raise DiagnosticsError(
                422,
                "DISALLOWED_PATCH_FIELD",
                f"Parameter '{key}' is not allowed in diagnostic auto-fix patches.",
            )
        expected_type = SAFE_PATCH_FIELDS[key]
        if expected_type is bool:
            if not isinstance(value, bool):
                raise DiagnosticsError(422, "INVALID_PATCH_VALUE", f"Parameter '{key}' must be a boolean.")
            clean[key] = value
        elif expected_type is int:
            coerced = _safe_int(value)
            if coerced is None or coerced < 0 or coerced > 100000:
                raise DiagnosticsError(422, "INVALID_PATCH_VALUE", f"Parameter '{key}' must be a valid integer.")
            clean[key] = coerced
        elif expected_type is float:
            coerced_f = _safe_float(value)
            if coerced_f is None or coerced_f <= 0.0:
                raise DiagnosticsError(
                    422,
                    "INVALID_PATCH_VALUE",
                    f"Parameter '{key}' must be a finite positive number.",
                )
            if key in {"relaxation_p", "relaxation_u", "relaxation_t"} and coerced_f > 1.0:
                raise DiagnosticsError(
                    422,
                    "INVALID_PATCH_VALUE",
                    f"Relaxation factor '{key}' must be in (0, 1].",
                )
            if key == "max_co" and coerced_f > 10.0:
                raise DiagnosticsError(422, "INVALID_PATCH_VALUE", "max_co must be <= 10.0.")
            clean[key] = coerced_f
        elif expected_type is str:
            if not isinstance(value, str) or not value.strip() or len(value) > 64:
                raise DiagnosticsError(422, "INVALID_PATCH_VALUE", f"Parameter '{key}' must be a valid string.")
            clean[key] = value.strip()
    return clean


def _merge_patches(issues: List[Dict[str, Any]]) -> Dict[str, Any]:
    """Consolidate parameter patches safely (choosing the most conservative numeric bounds)."""
    merged: Dict[str, Any] = {}
    minimize_keys = {"mesh_size", "time_step", "max_co", "relaxation_p", "relaxation_u", "relaxation_t", "first_layer_height"}
    maximize_keys = {"non_orthogonal_correctors", "inflation_layers", "solver_iterations"}

    for issue in issues:
        patch = issue.get("parameter_patch")
        if not isinstance(patch, dict):
            continue
        for key, val in patch.items():
            if key not in SAFE_PATCH_FIELDS:
                continue
            if key not in merged:
                merged[key] = val
            elif key in minimize_keys and isinstance(val, (int, float)) and isinstance(merged[key], (int, float)):
                merged[key] = min(merged[key], val)
            elif key in maximize_keys and isinstance(val, (int, float)) and isinstance(merged[key], (int, float)):
                merged[key] = max(merged[key], val)
            else:
                merged[key] = val
    return merged


def diagnose_job(
    job_record: Dict[str, Any],
    case_dir: Optional[Union[str, Path]] = None,
    *,
    allowed_roots: Optional[Sequence[Path]] = None,
) -> Dict[str, Any]:
    """Analyze real solver logs and telemetry to produce evidence-backed diagnostics and safe patches.

    Zero-Mock Guarantee:
    - Healthy converged jobs with acceptable mesh quality return `overall_status="HEALTHY"` and `issues=[]`.
    - Every finding carries verbatim `evidence_lines` directly extracted from real logs or telemetry.
    """
    payload, _raw_result, merged_result = _extract_nested_dict(job_record)
    solver_lines, checkmesh_lines = _collect_all_log_lines(job_record, case_dir, allowed_roots)
    all_lines = solver_lines + checkmesh_lines

    task_id = str(job_record.get("task_id") or job_record.get("id") or "")
    job_status = str(job_record.get("status") or "").upper()
    current_mesh_size = _safe_float(payload.get("mesh_size")) or 0.05
    current_dt = _safe_float(payload.get("time_step"))
    current_iters = _safe_int(payload.get("solver_iterations") or payload.get("max_iterations")) or 200
    residual_target = _safe_float(payload.get("residual_target")) or 1e-4

    issues: List[Dict[str, Any]] = []

    # ------------------------------------------------------------------
    # 1. Floating-Point / Residual Divergence (FLOATING_POINT_DIVERGENCE)
    # ------------------------------------------------------------------
    divergence_evidence: List[str] = []
    divergence_markers = (
        "foam fatal error",
        "foam fatal io error",
        "floating point exception",
        "sigfpe",
        "maximum number of iterations exceeded: divergence",
        "solution diverged",
    )
    for line in solver_lines:
        lower = line.lower()
        if any(marker in lower for marker in divergence_markers):
            divergence_evidence.append(line.strip())
            continue
        cm = _CONTINUITY_ERR_RE.search(line)
        if cm:
            raw_c = cm.group(1).lower()
            if raw_c in {"nan", "inf", "-inf"}:
                divergence_evidence.append(line.strip())
            else:
                c_val = _safe_float(raw_c)
                if c_val is not None and abs(c_val) > 1e-2:
                    divergence_evidence.append(line.strip())

    residual_histories, nan_residual_lines = _extract_final_residuals(merged_result, solver_lines)
    divergence_evidence.extend(nan_residual_lines)

    for fld, series in residual_histories.items():
        if len(series) >= 3:
            first_v = max(series[0], 1e-16)
            last_v = series[-1]
            if last_v > 1e-1 and last_v > first_v * 10.0:
                divergence_evidence.append(
                    f"Residual '{fld}' diverged from {series[0]:.3e} to {last_v:.3e} across {len(series)} samples."
                )

    if divergence_evidence:
        div_patch: Dict[str, Any] = {
            "adaptive_time_stepping": True,
            "max_co": 0.5,
            "solver_relaxation_preset": "conservative",
            "relaxation_p": 0.2,
            "relaxation_u": 0.5,
            "relaxation_t": 0.6,
        }
        if current_dt is not None and current_dt > 0:
            div_patch["time_step"] = round(max(1e-7, current_dt * 0.5), 8)
        elif str(payload.get("time_mode") or "").lower() == "transient":
            div_patch["time_step"] = 0.0005

        issues.append(
            {
                "id": "diag-floating-point-divergence",
                "code": "FLOATING_POINT_DIVERGENCE",
                "severity": "critical",
                "title": "Floating-Point Exception or Residual Divergence",
                "evidence_lines": divergence_evidence[:6],
                "root_cause": (
                    "The linear/nonlinear solver experienced numerical blow-up (FOAM FATAL ERROR, "
                    "SIGFPE, excessive continuity error, or rising/NaN residuals), typically caused by "
                    "aggressive under-relaxation factors, excessive time-step size, or steep initial gradients."
                ),
                "recommendation": (
                    "Apply conservative under-relaxation (p=0.2, U=0.5, T=0.6), enable adaptive Courant "
                    "time-stepping capped at maxCo=0.5, and halve the time step before re-running."
                ),
                "parameter_patch": div_patch,
            }
        )

    # ------------------------------------------------------------------
    # 2. CFL / Courant Number Instability (COURANT_VIOLATION)
    # ------------------------------------------------------------------
    courant_evidence: List[str] = []
    max_co_peak: Optional[float] = None

    courant_hist = merged_result.get("courant_history")
    if isinstance(courant_hist, dict):
        peak = _safe_float(courant_hist.get("max_co_peak") or courant_hist.get("max_co_final"))
        if peak is not None and peak > 1.0:
            max_co_peak = peak
            courant_evidence.append(f"courant_history.max_co_peak = {peak:.4f} (exceeds stability limit 1.0)")

    for line in solver_lines:
        m = _COURANT_LINE_RE.search(line)
        if m:
            co_max = _safe_float(m.group(2))
            if co_max is not None and co_max > 1.0:
                if max_co_peak is None or co_max > max_co_peak:
                    max_co_peak = co_max
                if len(courant_evidence) < 5:
                    courant_evidence.append(line.strip())

    if courant_evidence and max_co_peak is not None:
        co_patch: Dict[str, Any] = {
            "adaptive_time_stepping": True,
            "max_co": 0.6,
            "time_step": round(max(1e-7, (current_dt * 0.5) if current_dt else 0.0005), 8),
        }
        issues.append(
            {
                "id": "diag-courant-violation",
                "code": "COURANT_VIOLATION",
                "severity": "critical" if max_co_peak > 2.0 else "warning",
                "title": f"CFL / Courant Number Violation (peak Co = {max_co_peak:.2f})",
                "evidence_lines": courant_evidence[:6],
                "root_cause": (
                    f"Peak Courant number reached {max_co_peak:.3f} (> 1.0), violating explicit/PIMPLE "
                    "advection stability criteria and inducing pressure-velocity oscillations."
                ),
                "recommendation": (
                    "Enable adaptive time-stepping with maxCo=0.6 and reduce initial time_step by 50%."
                ),
                "parameter_patch": co_patch,
            }
        )

    # ------------------------------------------------------------------
    # 3. Mesh Quality Failure / High Non-Orthogonality
    # ------------------------------------------------------------------
    mesh_evidence: List[str] = []
    max_non_ortho: Optional[float] = None
    max_skew: Optional[float] = None
    min_vol: Optional[float] = None
    checkmesh_verdict: Optional[str] = None

    mesh_quality = merged_result.get("mesh_quality")
    if isinstance(mesh_quality, dict):
        verdict_raw = str(mesh_quality.get("verdict") or "").upper()
        if verdict_raw in {"FAIL", "WARNING"}:
            checkmesh_verdict = verdict_raw
            mesh_evidence.append(f"checkMesh verdict = {verdict_raw}")
        no_val = _safe_float(mesh_quality.get("max_non_orthogonality"))
        if no_val is not None and no_val > 70.0:
            max_non_ortho = no_val
            mesh_evidence.append(f"mesh_quality.max_non_orthogonality = {no_val:.2f} deg (> 70 deg)")
        sk_val = _safe_float(mesh_quality.get("max_skewness"))
        if sk_val is not None and sk_val > 4.0:
            max_skew = sk_val
            mesh_evidence.append(f"mesh_quality.max_skewness = {sk_val:.2f} (> 4.0)")
        mv_val = _safe_float(mesh_quality.get("min_volume"))
        if mv_val is not None and mv_val <= 0.0:
            min_vol = mv_val
            mesh_evidence.append(f"mesh_quality.min_volume = {mv_val:.3e} (<= 0)")

    for line in all_lines:
        m_no = _NON_ORTHO_RE.search(line)
        if m_no:
            v = _safe_float(m_no.group(1))
            if v is not None and v > 70.0:
                max_non_ortho = max(max_non_ortho or 0.0, v)
                if len(mesh_evidence) < 6:
                    mesh_evidence.append(line.strip())
        m_sk = _SKEWNESS_RE.search(line)
        if m_sk:
            v = _safe_float(m_sk.group(1))
            if v is not None and v > 4.0:
                max_skew = max(max_skew or 0.0, v)
                if len(mesh_evidence) < 6:
                    mesh_evidence.append(line.strip())
        lower = line.lower()
        if "zero or negative volume" in lower or "failed 1 mesh check" in lower or "failed " in lower and "mesh check" in lower:
            if len(mesh_evidence) < 6:
                mesh_evidence.append(line.strip())
            checkmesh_verdict = "FAIL"

    if mesh_evidence:
        is_non_ortho = max_non_ortho is not None and max_non_ortho > 70.0
        code = "MESH_NON_ORTHOGONALITY" if is_non_ortho else "MESH_QUALITY_FAILURE"
        is_critical = (
            checkmesh_verdict == "FAIL"
            or (max_non_ortho is not None and max_non_ortho > 75.0)
            or (min_vol is not None and min_vol <= 0.0)
        )
        refined_mesh = round(max(0.001, current_mesh_size * 0.75), 6)
        issues.append(
            {
                "id": "diag-mesh-quality",
                "code": code,
                "severity": "critical" if is_critical else "warning",
                "title": (
                    f"High Mesh Non-Orthogonality ({max_non_ortho:.1f}°)"
                    if is_non_ortho and max_non_ortho is not None
                    else "Mesh Quality Check Failure / High Skewness"
                ),
                "evidence_lines": mesh_evidence[:6],
                "root_cause": (
                    "Cell quality metrics exceeded safe finite-volume/finite-element thresholds "
                    "(non-orthogonality > 70°, skewness > 4.0, or zero/negative cell volume), "
                    "causing discretization errors and solver instability."
                ),
                "recommendation": (
                    f"Refine mesh_size by 0.75× (to {refined_mesh} m) and increase "
                    "non_orthogonal_correctors to 2 for gradient stability."
                ),
                "parameter_patch": {
                    "mesh_size": refined_mesh,
                    "non_orthogonal_correctors": 2,
                },
            }
        )

    # ------------------------------------------------------------------
    # 4. Near-Wall y+ Mismatch (YPLUS_OUT_OF_RANGE)
    # ------------------------------------------------------------------
    yplus_evidence: List[str] = []
    yplus_val: Optional[float] = None
    turb_model = str(payload.get("turbulence_model") or merged_result.get("turbulence_model") or "").lower()

    for key in ("y_plus_max", "y_plus_avg", "y_plus", "yPlus_max", "yPlus_avg"):
        v = _safe_float(merged_result.get(key))
        if v is not None and v > 0.0:
            yplus_val = v
            break

    for line in solver_lines:
        m_yp = _YPLUS_RE.search(line)
        if m_yp:
            yp_max = _safe_float(m_yp.group(1))
            yp_avg = _safe_float(m_yp.group(2)) if m_yp.group(2) else None
            candidate = yp_max if yp_max is not None else yp_avg
            if candidate is not None:
                yplus_val = max(yplus_val or 0.0, candidate)
                if candidate > 300.0 or (5.0 < candidate < 30.0):
                    yplus_evidence.append(line.strip())

    if yplus_val is not None and turb_model not in {"", "laminar"}:
        if yplus_val > 300.0:
            if not yplus_evidence:
                yplus_evidence.append(f"Reported near-wall y+ = {yplus_val:.2f} (exceeds wall-function upper bound 300)")
        elif 5.0 < yplus_val < 30.0:
            if not yplus_evidence:
                yplus_evidence.append(
                    f"Reported near-wall y+ = {yplus_val:.2f} lies in the buffer layer (5 < y+ < 30) for {turb_model}"
                )

    if yplus_evidence and yplus_val is not None:
        refined_mesh = round(max(0.001, current_mesh_size * 0.75), 6)
        current_layers = _safe_int(payload.get("inflation_layers")) or 3
        yp_patch: Dict[str, Any] = {
            "mesh_size": refined_mesh,
            "inflation_layers": min(15, max(5, current_layers + 2)),
        }
        if "sst" not in turb_model and "omega" not in turb_model:
            yp_patch["turbulence_model"] = "kOmegaSST"
        issues.append(
            {
                "id": "diag-yplus-range",
                "code": "YPLUS_OUT_OF_RANGE",
                "severity": "warning",
                "title": f"Near-Wall y+ Out of Target Range (y+ = {yplus_val:.1f})",
                "evidence_lines": yplus_evidence[:4],
                "root_cause": (
                    "First-cell wall spacing places y+ outside the valid log-law/viscous sublayer "
                    "region (y+ > 300 or buffer layer 5 < y+ < 30), degrading wall shear stress and heat-transfer accuracy."
                ),
                "recommendation": (
                    "Refine near-wall mesh resolution (0.75× mesh_size) and add boundary-layer "
                    "inflation layers with kOmegaSST."
                ),
                "parameter_patch": yp_patch,
            }
        )

    # ------------------------------------------------------------------
    # 5. Non-Converged Iteration Cap (MAX_ITERATIONS_REACHED)
    # ------------------------------------------------------------------
    iter_evidence: List[str] = []
    reported_iters = _safe_int(
        merged_result.get("iterations")
        or merged_result.get("iterations_completed")
        or merged_result.get("current_iteration")
    )
    converged_flag = merged_result.get("converged")
    final_residuals = {fld: vals[-1] for fld, vals in residual_histories.items() if vals}
    max_final_res = max(final_residuals.values()) if final_residuals else None

    if (
        reported_iters is not None
        and reported_iters >= current_iters
        and (
            converged_flag is False
            or (max_final_res is not None and max_final_res > residual_target * 5.0)
        )
    ):
        iter_evidence.append(
            f"Solver stopped at iteration {reported_iters}/{current_iters} with final max residual "
            f"{max_final_res:.3e} (target {residual_target:.1e})."
            if max_final_res is not None
            else f"Solver reached iteration cap ({reported_iters}/{current_iters}) without full convergence."
        )

    for line in solver_lines:
        lower = line.lower()
        if "did not converge" in lower or "maximum iterations reached" in lower:
            iter_evidence.append(line.strip())

    if iter_evidence and not divergence_evidence:
        proposed_iters = min(10000, max(current_iters * 2, 400))
        issues.append(
            {
                "id": "diag-max-iterations",
                "code": "MAX_ITERATIONS_REACHED",
                "severity": "warning",
                "title": f"Iteration Limit Reached Before Tolerance ({current_iters} iters)",
                "evidence_lines": iter_evidence[:5],
                "root_cause": (
                    "The steady/pseudo-transient solver terminated at its iteration cap before "
                    "residuals dropped below the target convergence tolerance."
                ),
                "recommendation": (
                    f"Increase solver_iterations to {proposed_iters} or resume directly from the "
                    "latestTime checkpoint to finish converging."
                ),
                "parameter_patch": {
                    "solver_iterations": proposed_iters,
                },
            }
        )

    # ------------------------------------------------------------------
    # 6. CalculiX / Elmer Structural-Thermal Non-Convergence
    # ------------------------------------------------------------------
    fea_evidence: List[str] = []
    fea_markers = (
        "*error",
        "too many cutbacks",
        "nonpositive jacobian",
        "non-positive jacobian",
        "negative eigenvalue",
        "matrix is singular",
        "zero pivot",
        "divergence detected",
    )
    for line in solver_lines:
        lower = line.lower()
        if any(marker in lower for marker in fea_markers):
            fea_evidence.append(line.strip())

    if fea_evidence:
        refined_fea_mesh = round(max(0.001, current_mesh_size * 0.8), 6)
        fea_patch: Dict[str, Any] = {
            "mesh_size": refined_fea_mesh,
        }
        if any("cutback" in e.lower() for e in fea_evidence):
            fea_patch["nonlinear"] = True
        issues.append(
            {
                "id": "diag-fea-convergence",
                "code": "FEA_CONVERGENCE_FAILURE",
                "severity": "critical",
                "title": "CalculiX / Elmer Structural-Thermal Solver Failure",
                "evidence_lines": fea_evidence[:6],
                "root_cause": (
                    "The finite-element solver reported distorted elements (nonpositive Jacobian), "
                    "singular stiffness/negative eigenvalues (under-constrained boundary conditions), "
                    "or nonlinear Newton-Raphson cutback exhaustion."
                ),
                "recommendation": (
                    f"Refine mesh_size by 0.8× (to {refined_fea_mesh} m) to eliminate distorted elements "
                    "and verify fixed support / load constraints prevent rigid-body motion."
                ),
                "parameter_patch": fea_patch,
            }
        )

    # Fallback ONLY if job explicitly FAILED with an error string not matched by the 6 specific patterns
    if not issues and job_status == "FAILED":
        err_snippet = str(job_record.get("error") or "").strip()
        if err_snippet:
            issues.append(
                {
                    "id": "diag-generic-failure",
                    "code": "SOLVER_EXECUTION_ERROR",
                    "severity": "critical",
                    "title": "Solver Execution Terminated with Error",
                    "evidence_lines": err_snippet.splitlines()[:4],
                    "root_cause": "The solver process exited abnormally with the recorded error message.",
                    "recommendation": (
                        "Inspect the verbatim error log above and verify boundary conditions, material properties, "
                        "and solver mesh resolution."
                    ),
                    "parameter_patch": {},
                }
            )

    # Consolidate safe patch & compute explicit current -> proposed diff
    merged_patch = _merge_patches(issues)
    parameter_diff: List[Dict[str, Any]] = []
    for field_name, proposed_val in merged_patch.items():
        current_val = payload.get(field_name)
        if current_val != proposed_val:
            parameter_diff.append(
                {
                    "field": field_name,
                    "current": current_val,
                    "proposed": proposed_val,
                }
            )

    severities = {item["severity"] for item in issues}
    if not issues:
        overall_status = "HEALTHY"
        summary = "No numerical instabilities, mesh defects, or convergence failures detected in real solver logs."
    elif "critical" in severities:
        overall_status = "CRITICAL"
        summary = f"Detected {len(issues)} numerical/solver issue(s) requiring remediation before trusting results."
    else:
        overall_status = "WARNING"
        summary = f"Detected {len(issues)} numerical quality warning(s) with recommended parameter refinements."

    return {
        "success": True,
        "task_id": task_id,
        "job_status": job_status or "UNKNOWN",
        "overall_status": overall_status,
        "summary": summary,
        "issues": issues,
        "merged_patch": merged_patch,
        "parameter_diff": parameter_diff,
        "can_apply_fix": bool(merged_patch),
    }
