"""
Exact Gaussian Process / Kriging Physics-AI Surrogate Engine for NASEER Universal CAE Studio.

STRICT ZERO-MOCK / SCIENTIFIC ML ARCHITECTURE:
- Primary numeric engine (Docker / Scientific Python): NumPy + SciPy (`cho_factor`, `cho_solve`,
  multi-start `L-BFGS-B` Log-Marginal Likelihood maximization).
- Exact pure-Python fallback (bare stdlib environments without NumPy/SciPy): identical Cholesky,
  Matérn 5/2 & RBF kernels, multi-start LML optimization, and analytical LOOCV equations.
- Strict Zero-Mock Data Provenance: training points MUST originate from real completed jobs in the
  caller's `workspace_id` (`cae_jobs` with `status == "COMPLETED"`). Fewer than 4 real points raises
  `SurrogateError(422, "INSUFFICIENT_REAL_TRAINING_DATA", ...)`.
- Multi-Tenant Persistence: `cae_surrogate_models` and `cae_surrogate_verifications` sharing
  `cae_repository.Base` (SQLAlchemy 2.0 ORM) with identical parameterized stdlib `sqlite3` fallback.
"""

from __future__ import annotations

import hashlib
import json
import math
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

import time
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Mapping, Optional, Sequence, Tuple

try:
    import numpy as np
    from scipy.linalg import cho_factor, cho_solve
    from scipy.optimize import minimize as scipy_minimize

    HAS_SCIPY_GP = True
except ImportError:  # pragma: no cover - bare stdlib Python fallback
    HAS_SCIPY_GP = False
    np = None  # type: ignore[assignment]
    cho_factor = None  # type: ignore[assignment]
    cho_solve = None  # type: ignore[assignment]
    scipy_minimize = None  # type: ignore[assignment]

try:
    from sqlalchemy import Boolean, DateTime, ForeignKey, Integer, String, Text, select
    from sqlalchemy.orm import Mapped, mapped_column, sessionmaker
    from cae_repository import Base

    HAS_SQLALCHEMY = True
except ImportError:  # pragma: no cover - bare stdlib Python fallback
    HAS_SQLALCHEMY = False
    Base = None  # type: ignore[assignment]


VALID_KERNELS = ("matern52", "rbf")
MIN_REAL_TRAINING_SAMPLES = 4
SQRT5 = math.sqrt(5.0)
LOG_2PI = math.log(2.0 * math.pi)
Z95 = 1.959963984540054

# Canonical engineering parameter extraction catalog (name -> (aliases, unit))
KNOWN_INPUT_FEATURES: Dict[str, Tuple[Tuple[str, ...], str]] = {
    "inlet_velocity": (("inlet_velocity", "velocity"), "m/s"),
    "heat_flux": (("heat_flux", "wall_heat_flux"), "W/m²"),
    "domain_length": (("domain_length", "width_x", "length"), "m"),
    "domain_height": (("domain_height", "height_y", "height"), "m"),
    "domain_depth": (("domain_depth", "depth_z", "depth"), "m"),
    "hydraulic_diameter": (("hydraulic_diameter", "diameter", "duct_diameter"), "m"),
    "ambient_temp": (("ambient_temp", "temperature", "inlet_temperature"), "K"),
    "pressure": (("pressure", "inlet_pressure"), "Pa"),
    "solid_conductivity_k": (("solid_conductivity_k", "thermal_conductivity_k"), "W/(m·K)"),
    "applied_force": (("applied_force", "force", "load"), "N"),
    "mesh_size": (("mesh_size",), "m"),
    "young_modulus": (("young_modulus",), "Pa"),
    "poisson_ratio": (("poisson_ratio",), "-"),
    "density": (("density", "fluid_density"), "kg/m³"),
    "dynamic_viscosity": (("dynamic_viscosity",), "Pa·s"),
    "specific_heat": (("specific_heat",), "J/(kg·K)"),
    "bc_left_temp": (("bc_left_temp",), "K"),
    "bc_right_temp": (("bc_right_temp",), "K"),
    "bc_top_temp": (("bc_top_temp",), "K"),
    "bc_bottom_temp": (("bc_bottom_temp",), "K"),
    "parallel_cores": (("parallel_cores",), "cores"),
}

# Real mesh quality diagnostics from Gmsh / OpenFOAM checkMesh (NEVER fabricated)
KNOWN_MESH_QUALITY_FEATURES: Dict[str, Tuple[Tuple[str, ...], str]] = {
    "mesh_max_skewness": (("mesh_max_skewness", "max_skewness", "skewness", "skewness_max"), "-"),
    "mesh_min_orthogonal_quality": (
        ("mesh_min_orthogonal_quality", "min_orthogonal_quality", "min_orthogonality", "orthogonal_quality", "min_quality"),
        "-",
    ),
    "mesh_avg_quality": (("mesh_avg_quality", "avg_quality", "mean_quality"), "-"),
    "mesh_max_aspect_ratio": (("mesh_max_aspect_ratio", "max_aspect_ratio", "aspect_ratio"), "-"),
    "mesh_elements_count": (
        ("mesh_elements_count", "elements_count", "volume_elements_count", "cells_count", "num_cells"),
        "cells",
    ),
}

# Canonical solver output extraction catalog (name -> (aliases, unit))
KNOWN_OUTPUT_TARGETS: Dict[str, Tuple[Tuple[str, ...], str]] = {
    "max_temperature": (("max_temperature", "max_temp", "t_max"), "K"),
    "min_temperature": (("min_temperature", "min_temp", "t_min"), "K"),
    "center_temperature": (("center_temperature", "avg_temperature", "mean_temperature"), "K"),
    "max_velocity": (("max_velocity", "max_velocity_mps", "u_max"), "m/s"),
    "pressure_drop": (("pressure_drop", "pressure_drop_pa", "delta_p"), "Pa"),
    "max_stress": (("max_stress", "max_von_mises_pa", "max_von_mises", "von_mises_max"), "Pa"),
    "max_displacement": (("max_displacement", "max_displacement_m", "u_mag_max"), "m"),
    "nusselt_number": (("nusselt_number", "nu_avg", "nusselt"), "-"),
    "drag_coefficient_cd": (("drag_coefficient_cd", "cd"), "-"),
    "lift_coefficient_cl": (("lift_coefficient_cl", "cl"), "-"),
    "wall_shear_stress": (("wall_shear_stress", "wall_shear_stress_max_pa", "tau_w"), "Pa"),
    "heat_transfer_coeff_h": (("heat_transfer_coeff_h", "h_conv"), "W/(m²·K)"),
    "mass_flow_kg_s": (("mass_flow_kg_s", "mass_flow"), "kg/s"),
    "total_heat_transfer_w": (("total_heat_transfer_w", "heat_transfer_w"), "W"),
    "calculated_heat_flux": (("calculated_heat_flux", "heat_flux_w_m2"), "W/m²"),
}


class SurrogateError(Exception):
    """Typed domain exception for Physics-AI Surrogate API errors."""

    def __init__(self, status_code: int, code: str, detail: str):
        super().__init__(detail)
        self.status_code = int(status_code)
        self.code = str(code)
        self.detail = str(detail)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _to_finite_float(val: Any) -> Optional[float]:
    if val is None or isinstance(val, bool):
        return None
    try:
        num = float(val)
    except (TypeError, ValueError):
        return None
    if not math.isfinite(num):
        return None
    return num


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _unit_for_feature(name: str) -> str:
    if name in KNOWN_INPUT_FEATURES:
        return KNOWN_INPUT_FEATURES[name][1]
    if name in KNOWN_MESH_QUALITY_FEATURES:
        return KNOWN_MESH_QUALITY_FEATURES[name][1]
    return ""


def _category_for_feature(name: str) -> str:
    if name in KNOWN_MESH_QUALITY_FEATURES:
        return "mesh_quality"
    return "physics"


def _unit_for_target(name: str) -> str:
    if name in KNOWN_OUTPUT_TARGETS:
        return KNOWN_OUTPUT_TARGETS[name][1]
    return ""


# ---------------------------------------------------------------------------
# Pure-Python Exact Linear Algebra Helpers (used when NumPy/SciPy unavailable)
# ---------------------------------------------------------------------------
def _py_cholesky(mat: List[List[float]]) -> Optional[List[List[float]]]:
    n = len(mat)
    L = [[0.0] * n for _ in range(n)]
    for i in range(n):
        row_i = L[i]
        for j in range(i + 1):
            s = mat[i][j]
            row_j = L[j]
            for k in range(j):
                s -= row_i[k] * row_j[k]
            if i == j:
                if s <= 1e-18 or not math.isfinite(s):
                    return None
                row_i[j] = math.sqrt(s)
            else:
                row_i[j] = s / row_j[j]
    return L


def _py_cho_solve(L: List[List[float]], b: List[float]) -> List[float]:
    n = len(L)
    y = [0.0] * n
    for i in range(n):
        s = b[i]
        row_i = L[i]
        for k in range(i):
            s -= row_i[k] * y[k]
        y[i] = s / row_i[i]
    x = [0.0] * n
    for i in range(n - 1, -1, -1):
        s = y[i]
        for k in range(i + 1, n):
            s -= L[k][i] * x[k]
        x[i] = s / L[i][i]
    return x


def _py_solve_lower(L: List[List[float]], b: List[float]) -> List[float]:
    n = len(L)
    y = [0.0] * n
    for i in range(n):
        s = b[i]
        row_i = L[i]
        for k in range(i):
            s -= row_i[k] * y[k]
        y[i] = s / row_i[i]
    return y


def _py_inv_diag_from_cholesky(L: List[List[float]]) -> List[float]:
    """Compute diagonal of K^{-1} = L^{-T} L^{-1} exactly."""
    n = len(L)
    # Solve L * Z = I (lower triangular inverse)
    inv_L = [[0.0] * n for _ in range(n)]
    for j in range(n):
        inv_L[j][j] = 1.0 / L[j][j]
        for i in range(j + 1, n):
            s = 0.0
            row_i = L[i]
            for k in range(j, i):
                s -= row_i[k] * inv_L[k][j]
            inv_L[i][j] = s / row_i[i]
    diag = [0.0] * n
    for i in range(n):
        acc = 0.0
        for k in range(i, n):
            v = inv_L[k][i]
            acc += v * v
        diag[i] = max(1e-18, acc)
    return diag


def _py_kernel_matrix(
    X1: List[List[float]],
    X2: List[List[float]],
    length_scales: List[float],
    signal_var: float,
    kernel: str,
) -> List[List[float]]:
    n1 = len(X1)
    n2 = len(X2)
    d = len(length_scales)
    inv_ls2 = [1.0 / max(1e-12, ls * ls) for ls in length_scales]
    K = [[0.0] * n2 for _ in range(n1)]
    is_matern = kernel == "matern52"
    for i in range(n1):
        xi = X1[i]
        row = K[i]
        for j in range(n2):
            xj = X2[j]
            r2 = 0.0
            for k in range(d):
                diff = xi[k] - xj[k]
                r2 += diff * diff * inv_ls2[k]
            if is_matern:
                r = math.sqrt(max(0.0, r2))
                s5r = SQRT5 * r
                row[j] = signal_var * (1.0 + s5r + (5.0 / 3.0) * r2) * math.exp(-s5r)
            else:
                row[j] = signal_var * math.exp(-0.5 * r2)
    return K


def _py_nelder_mead(
    fn: Any,
    x0: List[float],
    bounds: List[Tuple[float, float]],
    max_iter: int = 120,
) -> Tuple[List[float], float]:
    """Compact deterministic bounded Nelder-Mead optimizer for pure-Python GP LML maximization."""
    dim = len(x0)

    def clamp(vec: List[float]) -> List[float]:
        return [max(lo, min(hi, v)) for v, (lo, hi) in zip(vec, bounds)]

    simplex: List[List[float]] = [clamp(list(x0))]
    for k in range(dim):
        v = list(simplex[0])
        step = 0.35 if abs(v[k]) < 1.0 else 0.25 * abs(v[k])
        lo, hi = bounds[k]
        v[k] = min(hi, v[k] + step) if (v[k] + step <= hi) else max(lo, v[k] - step)
        simplex.append(v)

    vals = [fn(v) for v in simplex]

    for _ in range(max_iter):
        order = sorted(range(dim + 1), key=lambda idx: vals[idx])
        simplex = [simplex[i] for i in order]
        vals = [vals[i] for i in order]
        if vals[-1] - vals[0] < 1e-7:
            break
        centroid = [sum(simplex[i][k] for i in range(dim)) / dim for k in range(dim)]
        worst = simplex[-1]
        xr = clamp([centroid[k] + (centroid[k] - worst[k]) for k in range(dim)])
        fr = fn(xr)
        if vals[0] <= fr < vals[-2]:
            simplex[-1], vals[-1] = xr, fr
            continue
        if fr < vals[0]:
            xe = clamp([centroid[k] + 2.0 * (xr[k] - centroid[k]) for k in range(dim)])
            fe = fn(xe)
            if fe < fr:
                simplex[-1], vals[-1] = xe, fe
            else:
                simplex[-1], vals[-1] = xr, fr
            continue
        xc = clamp([centroid[k] + 0.5 * (worst[k] - centroid[k]) for k in range(dim)])
        fc = fn(xc)
        if fc < vals[-1]:
            simplex[-1], vals[-1] = xc, fc
            continue
        best = simplex[0]
        for i in range(1, dim + 1):
            simplex[i] = clamp([best[k] + 0.5 * (simplex[i][k] - best[k]) for k in range(dim)])
            vals[i] = fn(simplex[i])

    return simplex[0], vals[0]


# ---------------------------------------------------------------------------
# Single-Target Exact ARD Gaussian Process Core
# ---------------------------------------------------------------------------
class _SingleTargetGP:
    """Exact Gaussian Process regressor for one target variable (Matérn 5/2 or RBF + ARD)."""

    def __init__(
        self,
        *,
        kernel: str,
        x_train_std: List[List[float]],
        y_mean: float,
        y_std: float,
        length_scales: List[float],
        signal_variance: float,
        noise_variance: float,
        jitter: float,
        alpha: List[float],
        cholesky_L: List[List[float]],
        lml: float,
        loocv_metrics: Dict[str, float],
    ) -> None:
        self.kernel = kernel
        self.x_train_std = x_train_std
        self.y_mean = float(y_mean)
        self.y_std = float(y_std)
        self.length_scales = [float(v) for v in length_scales]
        self.signal_variance = float(signal_variance)
        self.noise_variance = float(noise_variance)
        self.jitter = float(jitter)
        self.alpha = [float(v) for v in alpha]
        self.cholesky_L = cholesky_L
        self.lml = float(lml)
        self.loocv_metrics = loocv_metrics

        # Cached numpy arrays when SciPy/NumPy is available
        self._np_X = np.asarray(x_train_std, dtype=np.float64) if HAS_SCIPY_GP else None
        self._np_alpha = np.asarray(alpha, dtype=np.float64) if HAS_SCIPY_GP else None
        self._np_L = np.asarray(cholesky_L, dtype=np.float64) if HAS_SCIPY_GP else None
        self._np_ls = np.asarray(length_scales, dtype=np.float64) if HAS_SCIPY_GP else None

    @staticmethod
    def _np_kernel(X1: Any, X2: Any, length_scales: Any, signal_var: float, kernel: str) -> Any:
        ls = np.maximum(length_scales, 1e-6)
        diff = (X1[:, None, :] - X2[None, :, :]) / ls[None, None, :]
        r2 = np.sum(diff * diff, axis=2)
        if kernel == "matern52":
            r = np.sqrt(np.maximum(r2, 0.0))
            s5r = SQRT5 * r
            return signal_var * (1.0 + s5r + (5.0 / 3.0) * r2) * np.exp(-s5r)
        return signal_var * np.exp(-0.5 * r2)

    @classmethod
    def fit(
        cls,
        x_train_std: List[List[float]],
        y_raw: List[float],
        kernel: str = "matern52",
    ) -> "_SingleTargetGP":
        n = len(x_train_std)
        d = len(x_train_std[0])
        y_mean = sum(y_raw) / n
        var_y = sum((v - y_mean) ** 2 for v in y_raw) / max(1, n)
        y_std = math.sqrt(var_y) if var_y > 1e-24 else 1.0
        y_norm = [(v - y_mean) / y_std for v in y_raw]

        bounds = [(-3.0, 4.0)] * d + [(-4.0, 4.0), (-12.0, 1.0)]
        starts: List[List[float]] = [
            [0.0] * d + [0.0, -7.0],
            [0.7] * d + [0.0, -9.0],
            [-0.7] * d + [0.3, -5.0],
        ]

        if HAS_SCIPY_GP:
            X_np = np.asarray(x_train_std, dtype=np.float64)
            y_np = np.asarray(y_norm, dtype=np.float64)
            eye_n = np.eye(n, dtype=np.float64)

            def factor_with_jitter(K_base: Any, noise_var: float) -> Tuple[Optional[Any], float]:
                for jit in (1e-10, 1e-8, 1e-6, 1e-4):
                    K = K_base + (noise_var + jit) * eye_n
                    try:
                        c_fac = cho_factor(K, lower=True, check_finite=False)
                        return c_fac, jit
                    except Exception:
                        continue
                return None, 1e-4

            def neg_lml(theta: Any) -> float:
                ls = np.exp(theta[:d])
                sf2 = float(np.exp(theta[d]))
                sn2 = float(np.exp(theta[d + 1]))
                K_base = cls._np_kernel(X_np, X_np, ls, sf2, kernel)
                c_fac, _ = factor_with_jitter(K_base, sn2)
                if c_fac is None:
                    return 1e12
                L = c_fac[0]
                alpha_vec = cho_solve(c_fac, y_np, check_finite=False)
                log_det = 2.0 * float(np.sum(np.log(np.maximum(np.diag(L), 1e-30))))
                val = 0.5 * float(np.dot(y_np, alpha_vec)) + 0.5 * log_det + 0.5 * n * LOG_2PI
                return val if math.isfinite(val) else 1e12

            best_theta = np.asarray(starts[0], dtype=np.float64)
            best_obj = neg_lml(best_theta)
            for s0 in starts:
                res = scipy_minimize(
                    neg_lml,
                    np.asarray(s0, dtype=np.float64),
                    method="L-BFGS-B",
                    bounds=bounds,
                    options={"maxiter": 120},
                )
                cand_val = float(res.fun) if math.isfinite(float(res.fun)) else 1e12
                if cand_val < best_obj:
                    best_obj = cand_val
                    best_theta = np.asarray(res.x, dtype=np.float64)

            ls_opt = np.exp(best_theta[:d])
            sf2_opt = float(np.exp(best_theta[d]))
            sn2_opt = float(np.exp(best_theta[d + 1]))
            K_base = cls._np_kernel(X_np, X_np, ls_opt, sf2_opt, kernel)
            c_fac, used_jit = factor_with_jitter(K_base, sn2_opt)
            if c_fac is None:
                K_fb = K_base + (sn2_opt + 1e-3) * eye_n
                c_fac = cho_factor(K_fb, lower=True, check_finite=False)
                used_jit = 1e-3
            L_np = np.tril(c_fac[0])
            alpha_np = cho_solve(c_fac, y_np, check_finite=False)
            K_inv = cho_solve(c_fac, eye_n, check_finite=False)
            K_inv_diag = np.maximum(np.diag(K_inv), 1e-18)
            loo_mu_norm = y_np - alpha_np / K_inv_diag
            loo_var_norm = 1.0 / K_inv_diag
            loo_mu = (loo_mu_norm * y_std + y_mean).tolist()
            loo_std = (np.sqrt(np.maximum(loo_var_norm, 1e-18)) * y_std).tolist()
            metrics = cls._compute_loocv_metrics(y_raw, loo_mu, loo_std)
            return cls(
                kernel=kernel,
                x_train_std=x_train_std,
                y_mean=y_mean,
                y_std=y_std,
                length_scales=ls_opt.tolist(),
                signal_variance=sf2_opt,
                noise_variance=sn2_opt,
                jitter=used_jit,
                alpha=alpha_np.tolist(),
                cholesky_L=L_np.tolist(),
                lml=-best_obj,
                loocv_metrics=metrics,
            )

        # Pure-Python exact equivalent (zero NumPy/SciPy required)
        def py_factor_with_jitter(K_base: List[List[float]], noise_var: float) -> Tuple[Optional[List[List[float]]], float]:
            for jit in (1e-10, 1e-8, 1e-6, 1e-4):
                K = [row[:] for row in K_base]
                diag_add = noise_var + jit
                for i in range(n):
                    K[i][i] += diag_add
                L = _py_cholesky(K)
                if L is not None:
                    return L, jit
            return None, 1e-4

        def py_neg_lml(theta: List[float]) -> float:
            ls = [math.exp(v) for v in theta[:d]]
            sf2 = math.exp(theta[d])
            sn2 = math.exp(theta[d + 1])
            K_base = _py_kernel_matrix(x_train_std, x_train_std, ls, sf2, kernel)
            L, _ = py_factor_with_jitter(K_base, sn2)
            if L is None:
                return 1e12
            alpha_vec = _py_cho_solve(L, y_norm)
            log_det = 2.0 * sum(math.log(max(L[i][i], 1e-30)) for i in range(n))
            quad = sum(y_norm[i] * alpha_vec[i] for i in range(n))
            val = 0.5 * quad + 0.5 * log_det + 0.5 * n * LOG_2PI
            return val if math.isfinite(val) else 1e12

        best_theta = list(starts[0])
        best_obj = py_neg_lml(best_theta)
        for s0 in starts:
            cand_theta, cand_obj = _py_nelder_mead(py_neg_lml, s0, bounds, max_iter=140)
            if cand_obj < best_obj:
                best_obj = cand_obj
                best_theta = cand_theta

        ls_opt = [math.exp(v) for v in best_theta[:d]]
        sf2_opt = math.exp(best_theta[d])
        sn2_opt = math.exp(best_theta[d + 1])
        K_base = _py_kernel_matrix(x_train_std, x_train_std, ls_opt, sf2_opt, kernel)
        L_mat, used_jit = py_factor_with_jitter(K_base, sn2_opt)
        if L_mat is None:
            K_fb = [row[:] for row in K_base]
            for i in range(n):
                K_fb[i][i] += sn2_opt + 1e-3
            L_mat = _py_cholesky(K_fb)
            used_jit = 1e-3
            assert L_mat is not None
        alpha_vec = _py_cho_solve(L_mat, y_norm)
        k_inv_diag = _py_inv_diag_from_cholesky(L_mat)
        loo_mu = [((y_norm[i] - alpha_vec[i] / k_inv_diag[i]) * y_std + y_mean) for i in range(n)]
        loo_std = [math.sqrt(max(1.0 / k_inv_diag[i], 1e-18)) * y_std for i in range(n)]
        metrics = cls._compute_loocv_metrics(y_raw, loo_mu, loo_std)
        return cls(
            kernel=kernel,
            x_train_std=x_train_std,
            y_mean=y_mean,
            y_std=y_std,
            length_scales=ls_opt,
            signal_variance=sf2_opt,
            noise_variance=sn2_opt,
            jitter=used_jit,
            alpha=alpha_vec,
            cholesky_L=L_mat,
            lml=-best_obj,
            loocv_metrics=metrics,
        )

    @staticmethod
    def _compute_loocv_metrics(y_true: List[float], y_pred: List[float], y_std: List[float]) -> Dict[str, float]:
        n = len(y_true)
        y_bar = sum(y_true) / n
        ss_res = sum((yt - yp) ** 2 for yt, yp in zip(y_true, y_pred))
        ss_tot = sum((yt - y_bar) ** 2 for yt in y_true)
        rmse = math.sqrt(ss_res / n)
        mae = sum(abs(yt - yp) for yt, yp in zip(y_true, y_pred)) / n
        y_span = max(y_true) - min(y_true)
        nrmse_pct = (rmse / y_span * 100.0) if y_span > 1e-12 else 0.0
        r2 = (1.0 - ss_res / ss_tot) if ss_tot > 1e-18 else (1.0 if ss_res < 1e-18 else 0.0)
        inside_95 = sum(
            1 for yt, yp, ys in zip(y_true, y_pred, y_std) if abs(yt - yp) <= Z95 * max(ys, 1e-12)
        )
        coverage_95 = inside_95 / n
        return {
            "loocv_r2": round(float(r2), 6),
            "loocv_rmse": float(rmse),
            "loocv_mae": float(mae),
            "loocv_nrmse_pct": round(float(nrmse_pct), 4),
            "calibration_coverage_95": round(float(coverage_95), 4),
        }

    def predict_batch_std(self, x_queries_std: List[List[float]]) -> Tuple[List[float], List[float]]:
        if HAS_SCIPY_GP and self._np_X is not None and self._np_L is not None and self._np_alpha is not None:
            Xq = np.asarray(x_queries_std, dtype=np.float64)
            K_star = self._np_kernel(Xq, self._np_X, self._np_ls, self.signal_variance, self.kernel)
            mu_norm = K_star @ self._np_alpha
            # Solve L * V = K_star.T -> var = diag(k**) - sum(V^2, axis=0)
            # Use cho_solve on L via triangular solve
            from scipy.linalg import solve_triangular

            V = solve_triangular(self._np_L, K_star.T, lower=True, check_finite=False)
            var_norm = np.maximum(self.signal_variance - np.sum(V * V, axis=0), 0.0)
            mu = (mu_norm * self.y_std + self.y_mean).tolist()
            std = (np.sqrt(var_norm) * self.y_std).tolist()
            return mu, std

        K_star = _py_kernel_matrix(x_queries_std, self.x_train_std, self.length_scales, self.signal_variance, self.kernel)
        means: List[float] = []
        stds: List[float] = []
        for row in K_star:
            mu_norm = sum(k_val * a_val for k_val, a_val in zip(row, self.alpha))
            v_vec = _py_solve_lower(self.cholesky_L, row)
            var_norm = max(0.0, self.signal_variance - sum(v * v for v in v_vec))
            means.append(mu_norm * self.y_std + self.y_mean)
            stds.append(math.sqrt(var_norm) * self.y_std)
        return means, stds

    def to_dict(self) -> Dict[str, Any]:
        return {
            "kernel": self.kernel,
            "y_mean": self.y_mean,
            "y_std": self.y_std,
            "length_scales": self.length_scales,
            "signal_variance": self.signal_variance,
            "noise_variance": self.noise_variance,
            "jitter": self.jitter,
            "alpha": self.alpha,
            "cholesky_L": self.cholesky_L,
            "lml": self.lml,
            "loocv_metrics": self.loocv_metrics,
        }

    @classmethod
    def from_dict(cls, d: Mapping[str, Any], x_train_std: List[List[float]]) -> "_SingleTargetGP":
        return cls(
            kernel=str(d["kernel"]),
            x_train_std=x_train_std,
            y_mean=float(d["y_mean"]),
            y_std=float(d["y_std"]),
            length_scales=[float(v) for v in d["length_scales"]],
            signal_variance=float(d["signal_variance"]),
            noise_variance=float(d["noise_variance"]),
            jitter=float(d["jitter"]),
            alpha=[float(v) for v in d["alpha"]],
            cholesky_L=[[float(v) for v in row] for row in d["cholesky_L"]],
            lml=float(d.get("lml", 0.0)),
            loocv_metrics=dict(d.get("loocv_metrics") or {}),
        )


# ---------------------------------------------------------------------------
# Multi-Output Gaussian Process Surrogate (Public Scientific ML Core)
# ---------------------------------------------------------------------------
class GaussianProcessSurrogate:
    """Multi-target Exact ARD Gaussian Process / Kriging surrogate with UQ & 2D Response Surfaces."""

    def __init__(
        self,
        *,
        kernel: str,
        feature_names: List[str],
        feature_units: Dict[str, str],
        target_names: List[str],
        target_units: Dict[str, str],
        x_raw: List[List[float]],
        y_raw_by_target: Dict[str, List[float]],
        x_mean: List[float],
        x_std: List[float],
        feature_bounds: Dict[str, Dict[str, float]],
        x_train_std: List[List[float]],
        target_gps: Dict[str, _SingleTargetGP],
    ) -> None:
        self.kernel = kernel
        self.feature_names = feature_names
        self.feature_units = feature_units
        self.target_names = target_names
        self.target_units = target_units
        self.x_raw = x_raw
        self.y_raw_by_target = y_raw_by_target
        self.x_mean = x_mean
        self.x_std = x_std
        self.feature_bounds = feature_bounds
        self.x_train_std = x_train_std
        self.target_gps = target_gps

    @classmethod
    def fit(
        cls,
        X: Sequence[Sequence[float]],
        Y: Mapping[str, Sequence[float]],
        *,
        feature_names: Sequence[str],
        kernel: str = "matern52",
        feature_units: Optional[Mapping[str, str]] = None,
        target_units: Optional[Mapping[str, str]] = None,
    ) -> "GaussianProcessSurrogate":
        clean_kernel = (kernel or "matern52").strip().lower()
        if clean_kernel not in VALID_KERNELS:
            raise SurrogateError(
                422,
                "INVALID_KERNEL",
                f"Unsupported kernel '{kernel}'. Supported kernels: {', '.join(VALID_KERNELS)}.",
            )
        f_names = [str(f).strip() for f in feature_names if str(f).strip()]
        if not f_names:
            raise SurrogateError(422, "INVALID_FEATURES", "At least one input feature is required.")
        t_names = [str(t).strip() for t in Y.keys() if str(t).strip()]
        if not t_names:
            raise SurrogateError(422, "INVALID_TARGETS", "At least one output target metric is required.")

        n = len(X)
        d = len(f_names)
        if n < MIN_REAL_TRAINING_SAMPLES:
            raise SurrogateError(
                422,
                "INSUFFICIENT_REAL_TRAINING_DATA",
                f"At least {MIN_REAL_TRAINING_SAMPLES} real completed simulation samples are required to train a GP surrogate (got {n}).",
            )

        x_raw: List[List[float]] = []
        unique_points = set()
        for row in X:
            if len(row) != d:
                raise SurrogateError(422, "DIMENSION_MISMATCH", "Feature row length does not match feature_names.")
            parsed_row: List[float] = []
            for v in row:
                fv = _to_finite_float(v)
                if fv is None:
                    raise SurrogateError(422, "NON_FINITE_FEATURE", "All training feature values must be finite numbers.")
                parsed_row.append(fv)
            x_raw.append(parsed_row)
            unique_points.add(tuple(round(v, 10) for v in parsed_row))

        if len(unique_points) < MIN_REAL_TRAINING_SAMPLES:
            raise SurrogateError(
                422,
                "INSUFFICIENT_REAL_TRAINING_DATA",
                f"At least {MIN_REAL_TRAINING_SAMPLES} unique real design points are required (found {len(unique_points)} unique points).",
            )

        y_raw_by_target: Dict[str, List[float]] = {}
        for t in t_names:
            seq = Y[t]
            if len(seq) != n:
                raise SurrogateError(422, "DIMENSION_MISMATCH", f"Target '{t}' length {len(seq)} != sample count {n}.")
            parsed_y: List[float] = []
            for v in seq:
                fv = _to_finite_float(v)
                if fv is None:
                    raise SurrogateError(422, "NON_FINITE_TARGET", f"Target '{t}' contains non-finite values.")
                parsed_y.append(fv)
            y_raw_by_target[t] = parsed_y

        x_mean: List[float] = []
        x_std: List[float] = []
        feature_bounds: Dict[str, Dict[str, float]] = {}
        for j, fname in enumerate(f_names):
            col = [x_raw[i][j] for i in range(n)]
            mn = min(col)
            mx = max(col)
            mu = sum(col) / n
            var = sum((c - mu) ** 2 for c in col) / n
            sd = math.sqrt(var) if var > 1e-24 else 1.0
            x_mean.append(mu)
            x_std.append(sd)
            feature_bounds[fname] = {"min": mn, "max": mx, "mean": mu, "std": sd}

        x_train_std = [
            [(x_raw[i][j] - x_mean[j]) / x_std[j] for j in range(d)]
            for i in range(n)
        ]

        target_gps: Dict[str, _SingleTargetGP] = {}
        for t in t_names:
            target_gps[t] = _SingleTargetGP.fit(x_train_std, y_raw_by_target[t], kernel=clean_kernel)

        f_units = {f: (feature_units or {}).get(f, _unit_for_feature(f)) for f in f_names}
        t_units = {t: (target_units or {}).get(t, _unit_for_target(t)) for t in t_names}

        return cls(
            kernel=clean_kernel,
            feature_names=f_names,
            feature_units=f_units,
            target_names=t_names,
            target_units=t_units,
            x_raw=x_raw,
            y_raw_by_target=y_raw_by_target,
            x_mean=x_mean,
            x_std=x_std,
            feature_bounds=feature_bounds,
            x_train_std=x_train_std,
            target_gps=target_gps,
        )

    def _standardize_query(self, params: Mapping[str, Any]) -> Tuple[List[float], List[float]]:
        raw_vec: List[float] = []
        std_vec: List[float] = []
        for j, fname in enumerate(self.feature_names):
            if fname in params and params[fname] is not None:
                fv = _to_finite_float(params[fname])
                if fv is None:
                    raise SurrogateError(422, "INVALID_QUERY_PARAMETER", f"Parameter '{fname}' must be a finite number.")
            else:
                fv = self.x_mean[j]
            raw_vec.append(fv)
            std_vec.append((fv - self.x_mean[j]) / self.x_std[j])
        return raw_vec, std_vec

    def evaluate_domain(self, raw_vec: Sequence[float]) -> Tuple[bool, float, Optional[str]]:
        max_ratio = 0.0
        exceeded: List[str] = []
        for fname, val in zip(self.feature_names, raw_vec):
            b = self.feature_bounds[fname]
            lo, hi = b["min"], b["max"]
            span = max(hi - lo, 1e-12)
            if val < lo - 1e-12:
                ratio = (lo - val) / span
                max_ratio = max(max_ratio, ratio)
                exceeded.append(f"{fname}={val:.4g} < {lo:.4g}")
            elif val > hi + 1e-12:
                ratio = (val - hi) / span
                max_ratio = max(max_ratio, ratio)
                exceeded.append(f"{fname}={val:.4g} > {hi:.4g}")
        in_domain = len(exceeded) == 0
        warning = (
            f"Extrapolating outside verified training envelope ({', '.join(exceeded)}). Verify this design point on the Docker solver."
            if not in_domain
            else None
        )
        return in_domain, round(float(max_ratio), 6), warning

    def predict(self, x_query: Mapping[str, Any]) -> Dict[str, Any]:
        t0 = time.perf_counter()
        raw_vec, std_vec = self._standardize_query(x_query)
        in_domain, extrap_ratio, extrap_warn = self.evaluate_domain(raw_vec)

        predictions: Dict[str, Dict[str, Any]] = {}
        for tname in self.target_names:
            gp = self.target_gps[tname]
            means, stds = gp.predict_batch_std([std_vec])
            mu = float(means[0])
            sd = float(stds[0])
            predictions[tname] = {
                "mean": mu,
                "std": sd,
                "ci95_low": mu - Z95 * sd,
                "ci95_high": mu + Z95 * sd,
                "unit": self.target_units.get(tname, ""),
            }
        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        return {
            "predictions": predictions,
            "query_parameters": {f: v for f, v in zip(self.feature_names, raw_vec)},
            "in_domain": in_domain,
            "extrapolation_ratio": extrap_ratio,
            "extrapolation_warning": extrap_warn,
            "inference_time_ms": round(elapsed_ms, 3),
        }

    def compute_response_surface(
        self,
        *,
        x_param: str,
        y_param: str,
        target_name: str,
        fixed_params: Optional[Mapping[str, Any]] = None,
        grid_size: int = 25,
    ) -> Dict[str, Any]:
        if x_param not in self.feature_names:
            raise SurrogateError(422, "INVALID_AXIS_PARAM", f"x_param '{x_param}' is not a trained input feature.")
        if y_param not in self.feature_names:
            raise SurrogateError(422, "INVALID_AXIS_PARAM", f"y_param '{y_param}' is not a trained input feature.")
        if target_name not in self.target_gps:
            raise SurrogateError(422, "INVALID_TARGET_METRIC", f"target_metric '{target_name}' is not a trained target.")

        g = max(5, min(60, int(grid_size)))
        x_idx = self.feature_names.index(x_param)
        y_idx = self.feature_names.index(y_param)

        bx = self.feature_bounds[x_param]
        by = self.feature_bounds[y_param]
        x_min, x_max = bx["min"], bx["max"]
        y_min, y_max = by["min"], by["max"]
        if abs(x_max - x_min) < 1e-12:
            x_min -= 0.5
            x_max += 0.5
        if abs(y_max - y_min) < 1e-12:
            y_min -= 0.5
            y_max += 0.5

        x_values = [x_min + (x_max - x_min) * i / (g - 1) for i in range(g)]
        y_values = [y_min + (y_max - y_min) * j / (g - 1) for j in range(g)]

        base_raw, _ = self._standardize_query(fixed_params or {})
        batch_std: List[List[float]] = []
        for yv in y_values:
            for xv in x_values:
                pt = list(base_raw)
                pt[x_idx] = xv
                pt[y_idx] = yv
                batch_std.append([(pt[k] - self.x_mean[k]) / self.x_std[k] for k in range(len(self.feature_names))])

        gp = self.target_gps[target_name]
        means_flat, stds_flat = gp.predict_batch_std(batch_std)

        mean_grid: List[List[float]] = []
        std_grid: List[List[float]] = []
        for row_i in range(g):
            start = row_i * g
            mean_grid.append([float(v) for v in means_flat[start : start + g]])
            std_grid.append([float(v) for v in stds_flat[start : start + g]])

        training_points_2d = [
            {
                "x": float(self.x_raw[i][x_idx]),
                "y": float(self.x_raw[i][y_idx]),
                "target": float(self.y_raw_by_target[target_name][i]),
            }
            for i in range(len(self.x_raw))
        ]

        return {
            "x_param": x_param,
            "y_param": y_param,
            "target_metric": target_name,
            "x_unit": self.feature_units.get(x_param, ""),
            "y_unit": self.feature_units.get(y_param, ""),
            "target_unit": self.target_units.get(target_name, ""),
            "grid_size": g,
            "x_values": x_values,
            "y_values": y_values,
            "mean_grid": mean_grid,
            "std_grid": std_grid,
            "min_mean": float(min(means_flat)),
            "max_mean": float(max(means_flat)),
            "max_std": float(max(stds_flat)),
            "training_points_2d": training_points_2d,
        }

    def metrics_summary(self) -> Dict[str, Dict[str, Any]]:
        summary: Dict[str, Dict[str, Any]] = {}
        for t, gp in self.target_gps.items():
            entry: Dict[str, Any] = dict(gp.loocv_metrics)
            # Compute normalized ARD relevance weights (1 / length_scale_j) for non-constant features
            raw_weights: List[float] = []
            for j, ls in enumerate(gp.length_scales):
                span = self.feature_bounds[self.feature_names[j]]["max"] - self.feature_bounds[self.feature_names[j]]["min"]
                if span <= 1e-12 or ls <= 0.0:
                    raw_weights.append(0.0)
                else:
                    raw_weights.append(1.0 / max(ls, 1e-4))
            total_w = sum(raw_weights)
            entry["ard_sensitivity"] = {
                self.feature_names[j]: round((raw_weights[j] / total_w), 4) if total_w > 0.0 else 0.0
                for j in range(len(self.feature_names))
            }
            summary[t] = entry
        return summary

    def feature_specs(self) -> List[Dict[str, Any]]:
        return [
            {
                "name": f,
                "unit": self.feature_units.get(f, ""),
                "category": _category_for_feature(f),
                "min": self.feature_bounds[f]["min"],
                "max": self.feature_bounds[f]["max"],
                "mean": self.feature_bounds[f]["mean"],
                "std": self.feature_bounds[f]["std"],
            }
            for f in self.feature_names
        ]

    def target_specs(self) -> List[Dict[str, Any]]:
        return [
            {"name": t, "unit": self.target_units.get(t, "")}
            for t in self.target_names
        ]

    def to_state_dict(self) -> Dict[str, Any]:
        return {
            "version": 1,
            "kernel": self.kernel,
            "feature_names": self.feature_names,
            "feature_units": self.feature_units,
            "target_names": self.target_names,
            "target_units": self.target_units,
            "x_raw": self.x_raw,
            "y_raw_by_target": self.y_raw_by_target,
            "x_mean": self.x_mean,
            "x_std": self.x_std,
            "feature_bounds": self.feature_bounds,
            "x_train_std": self.x_train_std,
            "target_gps": {t: gp.to_dict() for t, gp in self.target_gps.items()},
        }

    @classmethod
    def from_state_dict(cls, state: Mapping[str, Any]) -> "GaussianProcessSurrogate":
        x_train_std = [[float(v) for v in row] for row in state["x_train_std"]]
        target_gps = {
            t: _SingleTargetGP.from_dict(gdict, x_train_std)
            for t, gdict in state["target_gps"].items()
        }
        return cls(
            kernel=str(state["kernel"]),
            feature_names=[str(v) for v in state["feature_names"]],
            feature_units={str(k): str(v) for k, v in (state.get("feature_units") or {}).items()},
            target_names=[str(v) for v in state["target_names"]],
            target_units={str(k): str(v) for k, v in (state.get("target_units") or {}).items()},
            x_raw=[[float(v) for v in row] for row in state["x_raw"]],
            y_raw_by_target={
                str(k): [float(v) for v in seq] for k, seq in state["y_raw_by_target"].items()
            },
            x_mean=[float(v) for v in state["x_mean"]],
            x_std=[float(v) for v in state["x_std"]],
            feature_bounds={
                str(k): {str(bk): float(bv) for bk, bv in bdict.items()}
                for k, bdict in state["feature_bounds"].items()
            },
            x_train_std=x_train_std,
            target_gps=target_gps,
        )

    def compute_sha256(self, training_task_ids: Sequence[str]) -> str:
        fingerprint = {
            "kernel": self.kernel,
            "feature_names": self.feature_names,
            "target_names": self.target_names,
            "x_raw": self.x_raw,
            "y_raw_by_target": self.y_raw_by_target,
            "training_task_ids": sorted(str(t) for t in training_task_ids),
            "hyperparams": {
                t: {
                    "length_scales": [round(v, 8) for v in gp.length_scales],
                    "signal_variance": round(gp.signal_variance, 8),
                    "noise_variance": round(gp.noise_variance, 10),
                }
                for t, gp in self.target_gps.items()
            },
        }
        return hashlib.sha256(_canonical_json(fingerprint).encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Real Completed Job Extraction Helpers (STRICT ZERO-MOCK)
# ---------------------------------------------------------------------------
def _extract_numeric_inputs_from_payload(payload: Mapping[str, Any]) -> Dict[str, float]:
    out: Dict[str, float] = {}
    if not isinstance(payload, Mapping):
        return out
    for canonical, (aliases, _unit) in KNOWN_INPUT_FEATURES.items():
        for alias in aliases:
            if alias in payload:
                fv = _to_finite_float(payload.get(alias))
                if fv is not None:
                    out[canonical] = fv
                    break
    # Also include any custom numeric fields under payload["parameters"]
    if isinstance(payload.get("parameters"), Mapping):
        for k, v in payload["parameters"].items():
            fv = _to_finite_float(v)
            if fv is not None and str(k).strip():
                out[str(k).strip()] = fv
    return out


def _extract_numeric_outputs_from_result(result: Mapping[str, Any]) -> Dict[str, float]:
    out: Dict[str, float] = {}
    if not isinstance(result, Mapping):
        return out
    sources: List[Mapping[str, Any]] = [result]
    for subkey in ("integrals", "summary", "metrics", "scalars", "key_metrics", "derived"):
        sub = result.get(subkey)
        if isinstance(sub, Mapping):
            sources.append(sub)
    for canonical, (aliases, _unit) in KNOWN_OUTPUT_TARGETS.items():
        for src in sources:
            matched = False
            for alias in aliases:
                if alias in src:
                    fv = _to_finite_float(src.get(alias))
                    if fv is not None:
                        out[canonical] = fv
                        matched = True
                        break
            if matched:
                break
    # Also surface any direct scalar outputs from result["outputs"]
    if isinstance(result.get("outputs"), Mapping):
        for k, v in result["outputs"].items():
            fv = _to_finite_float(v)
            if fv is not None and str(k).strip():
                out[str(k).strip()] = fv
    return out


def _extract_mesh_quality_from_job(
    payload: Mapping[str, Any],
    result: Mapping[str, Any],
) -> Dict[str, float]:
    """Extract ONLY real measured mesh quality metrics (Gmsh / checkMesh) from a completed job."""
    out: Dict[str, float] = {}
    sources: List[Mapping[str, Any]] = []
    if isinstance(result, Mapping):
        for subkey in ("mesh_quality", "check_mesh", "mesh_stats", "mesh", "summary"):
            sub = result.get(subkey)
            if isinstance(sub, Mapping):
                sources.append(sub)
        sources.append(result)
    if isinstance(payload, Mapping):
        for subkey in ("mesh_quality", "mesh_stats", "mesh"):
            sub = payload.get(subkey)
            if isinstance(sub, Mapping):
                sources.append(sub)
        sources.append(payload)

    for canonical, (aliases, _unit) in KNOWN_MESH_QUALITY_FEATURES.items():
        for src in sources:
            matched = False
            for alias in aliases:
                if alias in src:
                    fv = _to_finite_float(src.get(alias))
                    if fv is not None:
                        out[canonical] = fv
                        matched = True
                        break
            if matched:
                break
    return out


def extract_training_candidates_from_jobs(
    job_repository: Any,
    workspace_id: str,
    project_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Extract real numeric training points strictly from COMPLETED jobs in `workspace_id`."""
    jobs = job_repository.list(project_id=project_id, workspace_id=workspace_id)
    candidates: List[Dict[str, Any]] = []
    feature_values: Dict[str, List[float]] = {}
    target_counts: Dict[str, int] = {}

    for job in jobs:
        if str(job.get("status", "")).upper() != "COMPLETED":
            continue
        payload = job.get("payload") if isinstance(job.get("payload"), Mapping) else {}
        result = job.get("result") if isinstance(job.get("result"), Mapping) else {}
        if not result:
            continue
        params = _extract_numeric_inputs_from_payload(payload)
        mesh_quality = _extract_mesh_quality_from_job(payload, result)
        merged_params = {**params, **mesh_quality}
        outputs = _extract_numeric_outputs_from_result(result)
        if not merged_params or not outputs:
            continue

        for fk, fval in merged_params.items():
            feature_values.setdefault(fk, []).append(fval)
        for tk in outputs:
            target_counts[tk] = target_counts.get(tk, 0) + 1

        candidates.append(
            {
                "task_id": job["task_id"],
                "project_id": job.get("project_id") or "",
                "physics_type": str(
                    payload.get("physics_type")
                    or payload.get("simulation_type")
                    or result.get("physics_type")
                    or job.get("solver")
                    or "CFD"
                ),
                "solver": str(job.get("solver") or result.get("solver_engine") or ""),
                "completed_at": job.get("completed_at") or job.get("updated_at"),
                "parameters": merged_params,
                "mesh_quality": mesh_quality,
                "outputs": outputs,
            }
        )

    available_features = []
    for k, vals in sorted(
        feature_values.items(),
        key=lambda item: (0 if _category_for_feature(item[0]) == "physics" else 1, -len(item[1]), item[0]),
    ):
        vmin = min(vals)
        vmax = max(vals)
        available_features.append(
            {
                "name": k,
                "unit": _unit_for_feature(k),
                "category": _category_for_feature(k),
                "sample_count": len(vals),
                "min": vmin,
                "max": vmax,
                "has_variance": (vmax - vmin) > 1e-12,
            }
        )

    available_targets = [
        {"name": k, "unit": _unit_for_target(k), "sample_count": cnt}
        for k, cnt in sorted(target_counts.items(), key=lambda item: (-item[1], item[0]))
    ]
    return {
        "workspace_id": workspace_id,
        "completed_job_count": len(candidates),
        "minimum_required_samples": MIN_REAL_TRAINING_SAMPLES,
        "ready_to_train": len(candidates) >= MIN_REAL_TRAINING_SAMPLES,
        "available_features": available_features,
        "available_targets": available_targets,
        "candidates": candidates,
    }


# ---------------------------------------------------------------------------
# SQLAlchemy ORM Models (Sharing cae_repository.Base)
# ---------------------------------------------------------------------------
if HAS_SQLALCHEMY:

    class SurrogateModelRecord(Base):  # type: ignore[misc]
        __tablename__ = "cae_surrogate_models"

        id: Mapped[str] = mapped_column(String(64), primary_key=True)
        workspace_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
        project_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True, index=True)
        name: Mapped[str] = mapped_column(String(200), nullable=False)
        physics_type: Mapped[str] = mapped_column(String(64), nullable=False, default="CFD")
        kernel: Mapped[str] = mapped_column(String(32), nullable=False, default="matern52")
        input_features_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
        target_metrics_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
        training_task_ids_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
        sample_count: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
        metrics_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
        model_state_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
        sha256: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
        created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="local-workstation")
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
        updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    class SurrogateVerificationRecord(Base):  # type: ignore[misc]
        __tablename__ = "cae_surrogate_verifications"

        id: Mapped[str] = mapped_column(String(64), primary_key=True)
        model_id: Mapped[str] = mapped_column(
            String(64), ForeignKey("cae_surrogate_models.id", ondelete="CASCADE"), nullable=False, index=True
        )
        workspace_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
        task_id: Mapped[str] = mapped_column(String(128), nullable=False, index=True)
        query_parameters_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
        predicted_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
        actual_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
        comparison_json: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
        status: Mapped[str] = mapped_column(String(32), nullable=False, default="PENDING")
        augmented_into_model: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
        updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)


# ---------------------------------------------------------------------------
# Multi-Tenant Physics-AI Surrogate Persistence & Lifecycle Service
# ---------------------------------------------------------------------------
class PhysicsAISurrogateService:
    """Multi-tenant GP Surrogate training, inference, 2D response surfaces & active learning service."""

    def __init__(self, engine: Any = None, *, job_repository: Any = None, sqlite_path: Optional[str] = None) -> None:
        self.job_repository = job_repository
        self._use_sqlalchemy = HAS_SQLALCHEMY and engine is not None and not isinstance(engine, (str, Path))
        self.engine = engine
        self._sqlite_path: Optional[Path] = None

        if self._use_sqlalchemy:
            self.SessionLocal = sessionmaker(bind=self.engine, expire_on_commit=False)
            Base.metadata.create_all(self.engine)  # type: ignore[union-attr]
        else:
            raw_path = (
                sqlite_path
                or (str(engine) if isinstance(engine, (str, Path)) else None)
                or os.getenv("CAE_SQLITE_PATH", "data/cae.db")
            )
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
                CREATE TABLE IF NOT EXISTS cae_surrogate_models (
                    id TEXT PRIMARY KEY,
                    workspace_id TEXT NOT NULL,
                    project_id TEXT,
                    name TEXT NOT NULL,
                    physics_type TEXT NOT NULL DEFAULT 'CFD',
                    kernel TEXT NOT NULL DEFAULT 'matern52',
                    input_features_json TEXT NOT NULL DEFAULT '[]',
                    target_metrics_json TEXT NOT NULL DEFAULT '[]',
                    training_task_ids_json TEXT NOT NULL DEFAULT '[]',
                    sample_count INTEGER NOT NULL DEFAULT 0,
                    metrics_json TEXT NOT NULL DEFAULT '{}',
                    model_state_json TEXT NOT NULL DEFAULT '{}',
                    sha256 TEXT NOT NULL,
                    created_by TEXT NOT NULL DEFAULT 'local-workstation',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS ix_cae_surrogate_models_ws ON cae_surrogate_models (workspace_id);
                CREATE INDEX IF NOT EXISTS ix_cae_surrogate_models_proj ON cae_surrogate_models (project_id);

                CREATE TABLE IF NOT EXISTS cae_surrogate_verifications (
                    id TEXT PRIMARY KEY,
                    model_id TEXT NOT NULL REFERENCES cae_surrogate_models(id) ON DELETE CASCADE,
                    workspace_id TEXT NOT NULL,
                    task_id TEXT NOT NULL,
                    query_parameters_json TEXT NOT NULL DEFAULT '{}',
                    predicted_json TEXT NOT NULL DEFAULT '{}',
                    actual_json TEXT,
                    comparison_json TEXT,
                    status TEXT NOT NULL DEFAULT 'PENDING',
                    augmented_into_model INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS ix_cae_surrogate_verif_model ON cae_surrogate_verifications (model_id);
                CREATE INDEX IF NOT EXISTS ix_cae_surrogate_verif_ws ON cae_surrogate_verifications (workspace_id);
                CREATE INDEX IF NOT EXISTS ix_cae_surrogate_verif_task ON cae_surrogate_verifications (task_id);
                """
            )

    @staticmethod
    def _loads(raw: Optional[str], default: Any) -> Any:
        if not raw:
            return default
        try:
            return json.loads(raw)
        except Exception:
            return default

    def _serialize_model(self, row: Any, *, include_state: bool = False) -> Dict[str, Any]:
        get = (lambda k: getattr(row, k)) if not isinstance(row, sqlite3.Row) else (lambda k: row[k])
        created = get("created_at")
        updated = get("updated_at")
        data: Dict[str, Any] = {
            "id": str(get("id")),
            "workspace_id": str(get("workspace_id")),
            "project_id": get("project_id"),
            "name": str(get("name")),
            "physics_type": str(get("physics_type")),
            "kernel": str(get("kernel")),
            "input_features": self._loads(get("input_features_json"), []),
            "target_metrics": self._loads(get("target_metrics_json"), []),
            "training_task_ids": self._loads(get("training_task_ids_json"), []),
            "sample_count": int(get("sample_count") or 0),
            "metrics": self._loads(get("metrics_json"), {}),
            "sha256": str(get("sha256")),
            "created_by": str(get("created_by")),
            "created_at": created.isoformat() if isinstance(created, datetime) else created,
            "updated_at": updated.isoformat() if isinstance(updated, datetime) else updated,
        }
        if include_state:
            data["model_state"] = self._loads(get("model_state_json"), {})
        return data

    def _serialize_verification(self, row: Any) -> Dict[str, Any]:
        get = (lambda k: getattr(row, k)) if not isinstance(row, sqlite3.Row) else (lambda k: row[k])
        created = get("created_at")
        updated = get("updated_at")
        return {
            "id": str(get("id")),
            "model_id": str(get("model_id")),
            "workspace_id": str(get("workspace_id")),
            "task_id": str(get("task_id")),
            "query_parameters": self._loads(get("query_parameters_json"), {}),
            "predicted": self._loads(get("predicted_json"), {}),
            "actual": self._loads(get("actual_json"), None),
            "comparison": self._loads(get("comparison_json"), None),
            "status": str(get("status")),
            "augmented_into_model": bool(get("augmented_into_model")),
            "created_at": created.isoformat() if isinstance(created, datetime) else created,
            "updated_at": updated.isoformat() if isinstance(updated, datetime) else updated,
        }

    def list_candidates(self, workspace_id: str, project_id: Optional[str] = None) -> Dict[str, Any]:
        if self.job_repository is None:
            raise SurrogateError(500, "REPOSITORY_UNAVAILABLE", "Job repository is not configured.")
        return extract_training_candidates_from_jobs(self.job_repository, workspace_id, project_id=project_id)

    def _verify_real_completed_job(self, workspace_id: str, task_id: str) -> Dict[str, Any]:
        if self.job_repository is None:
            raise SurrogateError(500, "REPOSITORY_UNAVAILABLE", "Job repository is not configured.")
        job = self.job_repository.get(str(task_id), workspace_id=workspace_id)
        if job is None:
            raise SurrogateError(
                422,
                "UNVERIFIED_TRAINING_TASK",
                f"Training task '{task_id}' does not exist in workspace '{workspace_id}'. Fabricated training points are strictly forbidden.",
            )
        if str(job.get("status", "")).upper() != "COMPLETED":
            raise SurrogateError(
                422,
                "UNCOMPLETED_TRAINING_TASK",
                f"Training task '{task_id}' has status '{job.get('status')}' (only COMPLETED real solver runs may train surrogates).",
            )
        return job

    def train_model(
        self,
        *,
        workspace_id: str,
        actor_email: str,
        name: str,
        input_features: Sequence[str],
        target_metrics: Sequence[str],
        kernel: str = "matern52",
        job_ids: Optional[Sequence[str]] = None,
        samples: Optional[Sequence[Mapping[str, Any]]] = None,
        project_id: Optional[str] = None,
        physics_type: Optional[str] = None,
        max_skewness_limit: Optional[float] = None,
        min_orthogonal_quality_limit: Optional[float] = None,
    ) -> Dict[str, Any]:
        clean_name = (name or "").strip()[:200]
        if not clean_name:
            raise SurrogateError(422, "INVALID_MODEL_NAME", "Surrogate model name is required.")
        f_names = [str(f).strip() for f in input_features if str(f).strip()]
        t_names = [str(t).strip() for t in target_metrics if str(t).strip()]
        if not f_names or not t_names:
            raise SurrogateError(
                422,
                "INVALID_SPEC",
                "Both input_features and target_metrics must contain at least one numeric field.",
            )

        skew_limit = _to_finite_float(max_skewness_limit) if max_skewness_limit is not None else None
        ortho_limit = (
            _to_finite_float(min_orthogonal_quality_limit)
            if min_orthogonal_quality_limit is not None
            else None
        )
        if skew_limit is not None and (skew_limit <= 0.0 or skew_limit > 10.0):
            raise SurrogateError(422, "INVALID_QUALITY_GATE", "max_skewness_limit must be in (0, 10].")
        if ortho_limit is not None and (ortho_limit < 0.0 or ortho_limit > 1.0):
            raise SurrogateError(
                422, "INVALID_QUALITY_GATE", "min_orthogonal_quality_limit must be in [0, 1]."
            )

        def _check_quality_gate(mesh_q: Mapping[str, float]) -> Optional[str]:
            if skew_limit is not None and "mesh_max_skewness" in mesh_q:
                if mesh_q["mesh_max_skewness"] > skew_limit:
                    return f"mesh_max_skewness={mesh_q['mesh_max_skewness']:.4f} > limit {skew_limit:.4f}"
            if ortho_limit is not None and "mesh_min_orthogonal_quality" in mesh_q:
                if mesh_q["mesh_min_orthogonal_quality"] < ortho_limit:
                    return (
                        f"mesh_min_orthogonal_quality={mesh_q['mesh_min_orthogonal_quality']:.4f}"
                        f" < limit {ortho_limit:.4f}"
                    )
            return None

        rows_x: List[List[float]] = []
        rows_y: Dict[str, List[float]] = {t: [] for t in t_names}
        verified_task_ids: List[str] = []
        excluded_by_quality_gate: List[Dict[str, str]] = []
        detected_physics = (physics_type or "").strip()

        if samples is not None and len(samples) > 0:
            for item in samples:
                tid = str(item.get("task_id") or "").strip()
                if not tid:
                    raise SurrogateError(
                        422,
                        "MISSING_PROVENANCE_TASK_ID",
                        "Every training sample must reference a real COMPLETED solver task_id.",
                    )
                job = self._verify_real_completed_job(workspace_id, tid)
                job_payload = job.get("payload") if isinstance(job.get("payload"), Mapping) else {}
                job_result = job.get("result") if isinstance(job.get("result"), Mapping) else {}
                extracted_in = _extract_numeric_inputs_from_payload(job_payload)
                extracted_mq = _extract_mesh_quality_from_job(job_payload, job_result)
                extracted_out = _extract_numeric_outputs_from_result(job_result)
                gate_reason = _check_quality_gate(extracted_mq)
                if gate_reason is not None:
                    excluded_by_quality_gate.append({"task_id": tid, "reason": gate_reason})
                    continue

                # Prefer verified job payload/result values; fall back to sample dict for verified sweep keys
                item_params = item.get("parameters") if isinstance(item.get("parameters"), Mapping) else {}
                item_outputs = item.get("outputs") if isinstance(item.get("outputs"), Mapping) else {}
                merged_in = {**item_params, **extracted_in, **extracted_mq}
                merged_out = {**item_outputs, **extracted_out}

                x_vec: List[float] = []
                for f in f_names:
                    fv = _to_finite_float(merged_in.get(f))
                    if fv is None:
                        raise SurrogateError(
                            422,
                            "MISSING_FEATURE_VALUE",
                            f"Completed job '{tid}' is missing numeric input feature '{f}'.",
                        )
                    x_vec.append(fv)
                y_vals: Dict[str, float] = {}
                for t in t_names:
                    yv = _to_finite_float(merged_out.get(t))
                    if yv is None:
                        raise SurrogateError(
                            422,
                            "MISSING_TARGET_VALUE",
                            f"Completed job '{tid}' is missing numeric solver output '{t}'.",
                        )
                    y_vals[t] = yv

                rows_x.append(x_vec)
                for t in t_names:
                    rows_y[t].append(y_vals[t])
                verified_task_ids.append(tid)
                if not detected_physics:
                    detected_physics = str(job_payload.get("physics_type") or job_payload.get("simulation_type") or "CFD")
        else:
            if job_ids is not None and len(job_ids) > 0:
                candidate_jobs = [self._verify_real_completed_job(workspace_id, str(tid)) for tid in job_ids]
            else:
                all_jobs = self.job_repository.list(project_id=project_id, workspace_id=workspace_id)
                candidate_jobs = [j for j in all_jobs if str(j.get("status", "")).upper() == "COMPLETED"]

            for job in candidate_jobs:
                job_payload = job.get("payload") if isinstance(job.get("payload"), Mapping) else {}
                job_result = job.get("result") if isinstance(job.get("result"), Mapping) else {}
                mesh_q = _extract_mesh_quality_from_job(job_payload, job_result)
                gate_reason = _check_quality_gate(mesh_q)
                if gate_reason is not None:
                    excluded_by_quality_gate.append({"task_id": str(job["task_id"]), "reason": gate_reason})
                    continue

                params = {**_extract_numeric_inputs_from_payload(job_payload), **mesh_q}
                outputs = _extract_numeric_outputs_from_result(job_result)
                if not all(f in params for f in f_names):
                    continue
                if not all(t in outputs for t in t_names):
                    continue
                rows_x.append([params[f] for f in f_names])
                for t in t_names:
                    rows_y[t].append(outputs[t])
                verified_task_ids.append(str(job["task_id"]))
                if not detected_physics:
                    detected_physics = str(job_payload.get("physics_type") or job_payload.get("simulation_type") or "CFD")

        if len(rows_x) < MIN_REAL_TRAINING_SAMPLES:
            gate_note = (
                f" ({len(excluded_by_quality_gate)} run(s) excluded by Mesh Quality Gate)"
                if excluded_by_quality_gate
                else ""
            )
            raise SurrogateError(
                422,
                "INSUFFICIENT_REAL_TRAINING_DATA",
                f"Insufficient real completed solver runs for features {f_names} -> targets {t_names}: "
                f"found {len(rows_x)}, minimum required is {MIN_REAL_TRAINING_SAMPLES}{gate_note}. "
                "Run a real Parametric Sweep or complete additional Docker simulations first.",
            )

        gp = GaussianProcessSurrogate.fit(rows_x, rows_y, feature_names=f_names, kernel=kernel)
        sha256_fp = gp.compute_sha256(verified_task_ids)
        model_id = f"sur-{uuid.uuid4().hex[:14]}"
        now = _utcnow()
        final_physics = detected_physics or "CFD"

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rec = SurrogateModelRecord(
                    id=model_id,
                    workspace_id=workspace_id,
                    project_id=project_id or None,
                    name=clean_name,
                    physics_type=final_physics[:64],
                    kernel=gp.kernel,
                    input_features_json=_canonical_json(gp.feature_specs()),
                    target_metrics_json=_canonical_json(gp.target_specs()),
                    training_task_ids_json=_canonical_json(verified_task_ids),
                    sample_count=len(rows_x),
                    metrics_json=_canonical_json(gp.metrics_summary()),
                    model_state_json=_canonical_json(gp.to_state_dict()),
                    sha256=sha256_fp,
                    created_by=(actor_email or "local-workstation")[:255],
                    created_at=now,
                    updated_at=now,
                )
                session.add(rec)
                session.commit()
                result_dict = self._serialize_model(rec, include_state=False)
                result_dict["excluded_by_quality_gate"] = excluded_by_quality_gate
                return result_dict

        with self._sqlite_conn() as conn:
            conn.execute(
                """
                INSERT INTO cae_surrogate_models (
                    id, workspace_id, project_id, name, physics_type, kernel,
                    input_features_json, target_metrics_json, training_task_ids_json,
                    sample_count, metrics_json, model_state_json, sha256,
                    created_by, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    model_id,
                    workspace_id,
                    project_id or None,
                    clean_name,
                    final_physics[:64],
                    gp.kernel,
                    _canonical_json(gp.feature_specs()),
                    _canonical_json(gp.target_specs()),
                    _canonical_json(verified_task_ids),
                    len(rows_x),
                    _canonical_json(gp.metrics_summary()),
                    _canonical_json(gp.to_state_dict()),
                    sha256_fp,
                    (actor_email or "local-workstation")[:255],
                    now.isoformat(),
                    now.isoformat(),
                ),
            )
            conn.commit()
            row = conn.execute("SELECT * FROM cae_surrogate_models WHERE id = ?", (model_id,)).fetchone()
            result_dict = self._serialize_model(row, include_state=False)
            result_dict["excluded_by_quality_gate"] = excluded_by_quality_gate
            return result_dict

    def list_models(self, workspace_id: str, project_id: Optional[str] = None) -> List[Dict[str, Any]]:
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                stmt = select(SurrogateModelRecord).where(SurrogateModelRecord.workspace_id == workspace_id)
                if project_id:
                    stmt = stmt.where(SurrogateModelRecord.project_id == project_id)
                stmt = stmt.order_by(SurrogateModelRecord.updated_at.desc())
                rows = session.execute(stmt).scalars().all()
                return [self._serialize_model(r, include_state=False) for r in rows]

        with self._sqlite_conn() as conn:
            if project_id:
                rows = conn.execute(
                    "SELECT * FROM cae_surrogate_models WHERE workspace_id = ? AND project_id = ? ORDER BY updated_at DESC",
                    (workspace_id, project_id),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM cae_surrogate_models WHERE workspace_id = ? ORDER BY updated_at DESC",
                    (workspace_id,),
                ).fetchall()
            return [self._serialize_model(r, include_state=False) for r in rows]

    def _load_model_record(self, workspace_id: str, model_id: str, *, include_state: bool = False) -> Dict[str, Any]:
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rec = session.get(SurrogateModelRecord, model_id)
                if rec is None or rec.workspace_id != workspace_id:
                    raise SurrogateError(404, "SURROGATE_NOT_FOUND", "Surrogate model not found in your workspace.")
                return self._serialize_model(rec, include_state=include_state)

        with self._sqlite_conn() as conn:
            row = conn.execute(
                "SELECT * FROM cae_surrogate_models WHERE id = ? AND workspace_id = ?",
                (model_id, workspace_id),
            ).fetchone()
            if row is None:
                raise SurrogateError(404, "SURROGATE_NOT_FOUND", "Surrogate model not found in your workspace.")
            return self._serialize_model(row, include_state=include_state)

    def list_verifications(self, workspace_id: str, model_id: str) -> List[Dict[str, Any]]:
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                stmt = (
                    select(SurrogateVerificationRecord)
                    .where(
                        SurrogateVerificationRecord.model_id == model_id,
                        SurrogateVerificationRecord.workspace_id == workspace_id,
                    )
                    .order_by(SurrogateVerificationRecord.created_at.desc())
                )
                return [self._serialize_verification(r) for r in session.execute(stmt).scalars().all()]

        with self._sqlite_conn() as conn:
            rows = conn.execute(
                "SELECT * FROM cae_surrogate_verifications WHERE model_id = ? AND workspace_id = ? ORDER BY created_at DESC",
                (model_id, workspace_id),
            ).fetchall()
            return [self._serialize_verification(r) for r in rows]

    def get_model(self, workspace_id: str, model_id: str) -> Dict[str, Any]:
        model = self._load_model_record(workspace_id, model_id, include_state=False)
        model["verifications"] = self.list_verifications(workspace_id, model_id)
        return model

    def delete_model(self, workspace_id: str, model_id: str) -> Dict[str, Any]:
        self._load_model_record(workspace_id, model_id, include_state=False)
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rec = session.get(SurrogateModelRecord, model_id)
                if rec is not None and rec.workspace_id == workspace_id:
                    session.delete(rec)
                    session.commit()
            return {"deleted": True, "model_id": model_id}

        with self._sqlite_conn() as conn:
            conn.execute(
                "DELETE FROM cae_surrogate_verifications WHERE model_id = ? AND workspace_id = ?",
                (model_id, workspace_id),
            )
            conn.execute(
                "DELETE FROM cae_surrogate_models WHERE id = ? AND workspace_id = ?",
                (model_id, workspace_id),
            )
            conn.commit()
        return {"deleted": True, "model_id": model_id}

    def predict(self, workspace_id: str, model_id: str, parameters: Mapping[str, Any]) -> Dict[str, Any]:
        rec = self._load_model_record(workspace_id, model_id, include_state=True)
        gp = GaussianProcessSurrogate.from_state_dict(rec["model_state"])
        res = gp.predict(parameters)
        return {
            "model_id": model_id,
            "model_name": rec["name"],
            "kernel": rec["kernel"],
            "sha256": rec["sha256"],
            **res,
        }

    def response_surface(
        self,
        workspace_id: str,
        model_id: str,
        *,
        x_param: str,
        y_param: str,
        target_metric: str,
        fixed_params: Optional[Mapping[str, Any]] = None,
        grid_size: int = 25,
    ) -> Dict[str, Any]:
        rec = self._load_model_record(workspace_id, model_id, include_state=True)
        gp = GaussianProcessSurrogate.from_state_dict(rec["model_state"])
        surf = gp.compute_response_surface(
            x_param=x_param,
            y_param=y_param,
            target_name=target_metric,
            fixed_params=fixed_params,
            grid_size=grid_size,
        )
        return {"model_id": model_id, **surf}

    def create_verification(
        self,
        *,
        workspace_id: str,
        model_id: str,
        task_id: str,
        query_parameters: Mapping[str, Any],
        predicted: Mapping[str, Any],
    ) -> Dict[str, Any]:
        self._load_model_record(workspace_id, model_id, include_state=False)
        verif_id = f"ver-{uuid.uuid4().hex[:14]}"
        now = _utcnow()
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rec = SurrogateVerificationRecord(
                    id=verif_id,
                    model_id=model_id,
                    workspace_id=workspace_id,
                    task_id=task_id,
                    query_parameters_json=_canonical_json(query_parameters),
                    predicted_json=_canonical_json(predicted),
                    actual_json=None,
                    comparison_json=None,
                    status="PENDING",
                    augmented_into_model=False,
                    created_at=now,
                    updated_at=now,
                )
                session.add(rec)
                session.commit()
                return self._serialize_verification(rec)

        with self._sqlite_conn() as conn:
            conn.execute(
                """
                INSERT INTO cae_surrogate_verifications (
                    id, model_id, workspace_id, task_id, query_parameters_json,
                    predicted_json, actual_json, comparison_json, status,
                    augmented_into_model, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'PENDING', 0, ?, ?)
                """,
                (
                    verif_id,
                    model_id,
                    workspace_id,
                    task_id,
                    _canonical_json(query_parameters),
                    _canonical_json(predicted),
                    now.isoformat(),
                    now.isoformat(),
                ),
            )
            conn.commit()
            row = conn.execute("SELECT * FROM cae_surrogate_verifications WHERE id = ?", (verif_id,)).fetchone()
            return self._serialize_verification(row)

    @staticmethod
    def _build_comparison(
        predicted: Mapping[str, Any],
        actual_outputs: Mapping[str, float],
    ) -> Tuple[Dict[str, float], Dict[str, Dict[str, Any]]]:
        actual: Dict[str, float] = {}
        comparison: Dict[str, Dict[str, Any]] = {}
        for tname, pdict in predicted.items():
            if not isinstance(pdict, Mapping):
                continue
            aval = _to_finite_float(actual_outputs.get(tname))
            if aval is None:
                continue
            mean_v = float(pdict.get("mean", 0.0))
            lo = float(pdict.get("ci95_low", mean_v))
            hi = float(pdict.get("ci95_high", mean_v))
            abs_err = abs(aval - mean_v)
            denom = abs(aval) if abs(aval) > 1e-12 else 1.0
            rel_err_pct = (abs_err / denom) * 100.0
            within_95 = bool(lo <= aval <= hi)
            actual[tname] = aval
            comparison[tname] = {
                "predicted_mean": mean_v,
                "actual": aval,
                "abs_error": abs_err,
                "rel_error_pct": round(rel_err_pct, 4),
                "within_95_ci": within_95,
                "ci95_low": lo,
                "ci95_high": hi,
            }
        return actual, comparison

    def get_verification(self, workspace_id: str, model_id: str, verification_id: str) -> Dict[str, Any]:
        self._load_model_record(workspace_id, model_id, include_state=False)
        verif: Optional[Dict[str, Any]] = None
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rec = session.get(SurrogateVerificationRecord, verification_id)
                if rec is None or rec.workspace_id != workspace_id or rec.model_id != model_id:
                    raise SurrogateError(404, "VERIFICATION_NOT_FOUND", "Verification record not found.")
                verif = self._serialize_verification(rec)
        else:
            with self._sqlite_conn() as conn:
                row = conn.execute(
                    "SELECT * FROM cae_surrogate_verifications WHERE id = ? AND model_id = ? AND workspace_id = ?",
                    (verification_id, model_id, workspace_id),
                ).fetchone()
                if row is None:
                    raise SurrogateError(404, "VERIFICATION_NOT_FOUND", "Verification record not found.")
                verif = self._serialize_verification(row)

        if self.job_repository is not None and verif["status"] == "PENDING":
            job = self.job_repository.get(verif["task_id"], workspace_id=workspace_id)
            if job is not None:
                job_status = str(job.get("status", "")).upper()
                if job_status == "COMPLETED" and isinstance(job.get("result"), Mapping):
                    extracted = _extract_numeric_outputs_from_result(job["result"])
                    actual, comparison = self._build_comparison(verif["predicted"], extracted)
                    verif = self._update_verification(
                        verification_id,
                        status="VERIFIED",
                        actual=actual,
                        comparison=comparison,
                    )
                elif job_status in {"FAILED", "CANCELLED"}:
                    verif = self._update_verification(
                        verification_id,
                        status="FAILED",
                        actual=None,
                        comparison={"error": job.get("error") or f"Job ended with status {job_status}"},
                    )
        return verif

    def _update_verification(
        self,
        verification_id: str,
        *,
        status: Optional[str] = None,
        actual: Optional[Dict[str, Any]] = None,
        comparison: Optional[Dict[str, Any]] = None,
        augmented_into_model: Optional[bool] = None,
    ) -> Dict[str, Any]:
        now = _utcnow()
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rec = session.get(SurrogateVerificationRecord, verification_id)
                assert rec is not None
                if status is not None:
                    rec.status = status
                if actual is not None:
                    rec.actual_json = _canonical_json(actual)
                if comparison is not None:
                    rec.comparison_json = _canonical_json(comparison)
                if augmented_into_model is not None:
                    rec.augmented_into_model = bool(augmented_into_model)
                rec.updated_at = now
                session.commit()
                return self._serialize_verification(rec)

        with self._sqlite_conn() as conn:
            row = conn.execute(
                "SELECT * FROM cae_surrogate_verifications WHERE id = ?", (verification_id,)
            ).fetchone()
            assert row is not None
            new_status = status if status is not None else row["status"]
            new_actual = _canonical_json(actual) if actual is not None else row["actual_json"]
            new_comp = _canonical_json(comparison) if comparison is not None else row["comparison_json"]
            new_aug = (1 if augmented_into_model else 0) if augmented_into_model is not None else row["augmented_into_model"]
            conn.execute(
                """
                UPDATE cae_surrogate_verifications
                SET status = ?, actual_json = ?, comparison_json = ?, augmented_into_model = ?, updated_at = ?
                WHERE id = ?
                """,
                (new_status, new_actual, new_comp, new_aug, now.isoformat(), verification_id),
            )
            conn.commit()
            updated_row = conn.execute(
                "SELECT * FROM cae_surrogate_verifications WHERE id = ?", (verification_id,)
            ).fetchone()
            return self._serialize_verification(updated_row)

    def augment_model_with_verification(
        self,
        *,
        workspace_id: str,
        model_id: str,
        verification_id: str,
        actor_email: str = "local-workstation",
    ) -> Dict[str, Any]:
        verif = self.get_verification(workspace_id, model_id, verification_id)
        if verif["status"] != "VERIFIED" or not verif.get("actual"):
            raise SurrogateError(
                409,
                "VERIFICATION_NOT_COMPLETED",
                f"Verification '{verification_id}' is not yet COMPLETED with real solver outputs (status: {verif['status']}).",
            )
        if verif.get("augmented_into_model"):
            model = self.get_model(workspace_id, model_id)
            return {"model": model, "verification": verif, "already_augmented": True}

        rec = self._load_model_record(workspace_id, model_id, include_state=True)
        gp_old = GaussianProcessSurrogate.from_state_dict(rec["model_state"])
        q_params = dict(verif["query_parameters"])
        actual = verif["actual"]

        # If the completed Docker job measured real mesh quality metrics, prefer them over slider guesses
        if self.job_repository is not None and verif.get("task_id"):
            job_rec = self.job_repository.get(str(verif["task_id"]), workspace_id=workspace_id)
            if job_rec:
                measured_mq = _extract_mesh_quality_from_job(
                    job_rec.get("payload") or {},
                    job_rec.get("result") or {},
                )
                q_params.update(measured_mq)

        new_x_row: List[float] = []
        for f in gp_old.feature_names:
            fv = _to_finite_float(q_params.get(f))
            if fv is None:
                raise SurrogateError(422, "MISSING_FEATURE_VALUE", f"Verification missing input feature '{f}'.")
            new_x_row.append(fv)

        new_y_by_target: Dict[str, List[float]] = {}
        for t in gp_old.target_names:
            yv = _to_finite_float(actual.get(t))
            if yv is None:
                raise SurrogateError(422, "MISSING_TARGET_VALUE", f"Verified solver run missing target metric '{t}'.")
            new_y_by_target[t] = list(gp_old.y_raw_by_target[t]) + [yv]

        new_x_raw = [list(r) for r in gp_old.x_raw] + [new_x_row]
        gp_new = GaussianProcessSurrogate.fit(
            new_x_raw,
            new_y_by_target,
            feature_names=gp_old.feature_names,
            kernel=gp_old.kernel,
            feature_units=gp_old.feature_units,
            target_units=gp_old.target_units,
        )

        new_task_ids = list(rec["training_task_ids"])
        if verif["task_id"] not in new_task_ids:
            new_task_ids.append(verif["task_id"])
        new_sha256 = gp_new.compute_sha256(new_task_ids)
        now = _utcnow()

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                mrec = session.get(SurrogateModelRecord, model_id)
                assert mrec is not None and mrec.workspace_id == workspace_id
                mrec.input_features_json = _canonical_json(gp_new.feature_specs())
                mrec.target_metrics_json = _canonical_json(gp_new.target_specs())
                mrec.training_task_ids_json = _canonical_json(new_task_ids)
                mrec.sample_count = len(new_x_raw)
                mrec.metrics_json = _canonical_json(gp_new.metrics_summary())
                mrec.model_state_json = _canonical_json(gp_new.to_state_dict())
                mrec.sha256 = new_sha256
                mrec.updated_at = now
                session.commit()
        else:
            with self._sqlite_conn() as conn:
                conn.execute(
                    """
                    UPDATE cae_surrogate_models
                    SET input_features_json = ?, target_metrics_json = ?, training_task_ids_json = ?,
                        sample_count = ?, metrics_json = ?, model_state_json = ?, sha256 = ?, updated_at = ?
                    WHERE id = ? AND workspace_id = ?
                    """,
                    (
                        _canonical_json(gp_new.feature_specs()),
                        _canonical_json(gp_new.target_specs()),
                        _canonical_json(new_task_ids),
                        len(new_x_raw),
                        _canonical_json(gp_new.metrics_summary()),
                        _canonical_json(gp_new.to_state_dict()),
                        new_sha256,
                        now.isoformat(),
                        model_id,
                        workspace_id,
                    ),
                )
                conn.commit()

        updated_verif = self._update_verification(verification_id, augmented_into_model=True)
        updated_model = self.get_model(workspace_id, model_id)
        return {
            "model": updated_model,
            "verification": updated_verif,
            "already_augmented": False,
            "previous_sha256": rec["sha256"],
            "new_sha256": new_sha256,
            "augmented_by": actor_email,
        }
