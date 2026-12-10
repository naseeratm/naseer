"""
NASEER Universal CAE Studio — Bayesian Multi-Objective Design Optimization Engine
=================================================================================
Directive 11: Exact GP-EI / GP-UCB / Constrained EI / ParEGO Multi-Objective
Pareto Frontier optimizer (with optional Optuna TPE support) and multi-tenant
persistence (`cae_optimization_studies`, `cae_optimization_trials`).

STRICT ZERO-MOCK POLICY:
  - Every trial evaluates either a REAL solver run (`evaluation_source="docker_solver"`,
    `verified_by_docker=True`) OR an explicitly trained, real-data workspace
    Physics-AI surrogate (`evaluation_source="surrogate_model"`, `verified_by_docker=False`,
    never presented as Docker-verified until verified on Docker).
  - Never fabricates trial outputs, fake Pareto fronts, or synthetic metrics.
"""

from __future__ import annotations

import json
import math
import random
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
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

from backend.physics_ai_surrogate import (
    GaussianProcessSurrogate,
    PhysicsAISurrogateService,
    SurrogateError,
)

try:
    import numpy as np
    from scipy.optimize import minimize as scipy_minimize

    HAS_SCIPY = True
except ImportError:  # pragma: no cover - bare stdlib Python fallback
    HAS_SCIPY = False
    np = None  # type: ignore[assignment]
    scipy_minimize = None  # type: ignore[assignment]

try:
    import optuna  # type: ignore[import-not-found]

    HAS_OPTUNA = True
except ImportError:
    HAS_OPTUNA = False
    optuna = None  # type: ignore[assignment]

try:
    from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Integer, String, Text, select
    from sqlalchemy.orm import Mapped, mapped_column, sessionmaker
    from cae_repository import Base

    HAS_SQLALCHEMY = True
except ImportError:  # pragma: no cover - bare stdlib Python fallback
    HAS_SQLALCHEMY = False
    Base = None  # type: ignore[assignment]


VALID_MODES = ("bayesian_docker", "surrogate_guided", "adjoint_openfoam")
VALID_ALGORITHMS = ("gp_ei", "gp_ucb", "parego_pareto", "optuna_tpe", "adjoint_topology")
VALID_DIRECTIONS = ("minimize", "maximize")
VALID_OPERATORS = ("<=", ">=")
SQRT_2PI = math.sqrt(2.0 * math.pi)
SQRT_2 = math.sqrt(2.0)


class OptimizationError(Exception):
    """Typed domain exception for Design Optimization API errors."""

    def __init__(self, status_code: int, code: str, detail: str) -> None:
        super().__init__(detail)
        self.status_code = int(status_code)
        self.code = str(code)
        self.detail = str(detail)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _to_finite_float(val: Any) -> Optional[float]:
    if isinstance(val, bool) or val is None:
        return None
    try:
        fv = float(val)
        return fv if math.isfinite(fv) else None
    except (TypeError, ValueError):
        return None


def _canonical_json(obj: Any) -> str:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False, default=str)


def _norm_pdf(z: float) -> float:
    return math.exp(-0.5 * z * z) / SQRT_2PI


def _norm_cdf(z: float) -> float:
    return 0.5 * (1.0 + math.erf(z / SQRT_2))


def generate_lhs_samples(
    n_samples: int,
    variables: Sequence[Mapping[str, Any]],
    *,
    seed: int = 42,
) -> List[Dict[str, float]]:
    """Stratified Latin Hypercube Sampling across [min, max] for each design variable."""
    rng = random.Random(seed)
    n = max(1, int(n_samples))
    d = len(variables)
    cols: List[List[float]] = []
    for var in variables:
        lo = float(var["min"])
        hi = float(var["max"])
        perm = list(range(n))
        rng.shuffle(perm)
        col: List[float] = []
        for idx in perm:
            u = (idx + rng.random()) / float(n)
            col.append(lo + u * (hi - lo))
        cols.append(col)
    samples: List[Dict[str, float]] = []
    for i in range(n):
        row = {str(variables[j]["name"]): cols[j][i] for j in range(d)}
        samples.append(row)
    return samples


def evaluate_constraints(
    outputs: Mapping[str, float],
    constraints: Sequence[Mapping[str, Any]],
) -> Tuple[bool, float]:
    """
    Evaluate engineering inequality constraints (`<=` or `>=`).
    Returns `(feasible, total_violation)` where `total_violation == 0.0` iff feasible.
    """
    total_violation = 0.0
    for c in constraints:
        metric = str(c["metric"])
        op = str(c["operator"])
        threshold = float(c["threshold"])
        val = _to_finite_float(outputs.get(metric))
        if val is None:
            return False, float("inf")
        if op == "<=":
            viol = max(0.0, val - threshold)
        else:
            viol = max(0.0, threshold - val)
        total_violation += viol
    return total_violation <= 1e-12, float(total_violation)


def objective_to_min_space(
    outputs: Mapping[str, float],
    objectives: Sequence[Mapping[str, Any]],
) -> Optional[List[float]]:
    """Convert raw objective outputs into minimization space (negating `maximize` objectives)."""
    vec: List[float] = []
    for obj in objectives:
        metric = str(obj["metric"])
        val = _to_finite_float(outputs.get(metric))
        if val is None:
            return None
        direction = str(obj.get("direction") or "minimize").lower()
        vec.append(val if direction == "minimize" else -val)
    return vec


def compute_pareto_frontier(
    trials: Sequence[Mapping[str, Any]],
    objectives: Sequence[Mapping[str, Any]],
) -> Dict[str, Any]:
    """
    Compute exact non-dominated Pareto frontier over strictly feasible completed trials,
    plus monotonic best-so-far convergence history and 2D hypervolume indicator.
    """
    feasible_entries: List[Tuple[Mapping[str, Any], List[float]]] = []
    for tr in trials:
        if str(tr.get("status", "")).upper() != "COMPLETED":
            continue
        if not tr.get("feasible"):
            continue
        outs = tr.get("outputs") if isinstance(tr.get("outputs"), Mapping) else {}
        vec = objective_to_min_space(outs, objectives)
        if vec is not None:
            feasible_entries.append((tr, vec))

    # Best-so-far convergence history along primary objective (in raw user space)
    primary_obj = objectives[0]
    primary_metric = str(primary_obj["metric"])
    primary_dir = str(primary_obj.get("direction") or "minimize").lower()
    best_so_far_min: Optional[float] = None
    best_trial_id: Optional[str] = None
    convergence: List[Dict[str, Any]] = []

    ordered_trials = sorted(trials, key=lambda t: int(t.get("trial_number") or 0))
    for tr in ordered_trials:
        outs = tr.get("outputs") if isinstance(tr.get("outputs"), Mapping) else {}
        raw_val = _to_finite_float(outs.get(primary_metric))
        feasible = bool(tr.get("feasible")) and str(tr.get("status", "")).upper() == "COMPLETED"
        if feasible and raw_val is not None:
            min_val = raw_val if primary_dir == "minimize" else -raw_val
            if best_so_far_min is None or min_val < best_so_far_min:
                best_so_far_min = min_val
                best_trial_id = str(tr["id"])
        best_raw = (
            (best_so_far_min if primary_dir == "minimize" else -best_so_far_min)
            if best_so_far_min is not None
            else None
        )
        convergence.append(
            {
                "trial_number": int(tr.get("trial_number") or 0),
                "trial_id": str(tr["id"]),
                "objective_value": raw_val,
                "best_feasible": best_raw,
                "feasible": feasible,
            }
        )

    # Exact non-dominated Pareto set
    pareto_entries: List[Tuple[Mapping[str, Any], List[float]]] = []
    for i, (tr_i, vec_i) in enumerate(feasible_entries):
        dominated = False
        for j, (_tr_j, vec_j) in enumerate(feasible_entries):
            if i == j:
                continue
            if all(vec_j[k] <= vec_i[k] + 1e-12 for k in range(len(vec_i))) and any(
                vec_j[k] < vec_i[k] - 1e-12 for k in range(len(vec_i))
            ):
                dominated = True
                break
        if not dominated:
            pareto_entries.append((tr_i, vec_i))

    # Sort Pareto frontier ascending along Objective 1 (minimization space)
    pareto_entries.sort(key=lambda item: item[1][0])
    pareto_ids = [str(tr["id"]) for tr, _ in pareto_entries]

    # Exact 2D Hypervolume relative to worst feasible point (+10% margin)
    hypervolume_2d: Optional[float] = None
    if len(objectives) == 2 and len(pareto_entries) >= 1:
        all_f0 = [v[0] for _, v in feasible_entries]
        all_f1 = [v[1] for _, v in feasible_entries]
        span0 = max(all_f0) - min(all_f0)
        span1 = max(all_f1) - min(all_f1)
        ref0 = max(all_f0) + (0.1 * span0 if span0 > 1e-9 else 1.0)
        ref1 = max(all_f1) + (0.1 * span1 if span1 > 1e-9 else 1.0)
        hv = 0.0
        prev_f1 = ref1
        for _tr, vec in pareto_entries:
            width = max(0.0, ref0 - vec[0])
            height = max(0.0, prev_f1 - vec[1])
            hv += width * height
            prev_f1 = min(prev_f1, vec[1])
        hypervolume_2d = round(hv, 6)

    pareto_points = [
        {
            "trial_id": str(tr["id"]),
            "trial_number": int(tr.get("trial_number") or 0),
            "parameters": tr.get("parameters") or {},
            "outputs": tr.get("outputs") or {},
            "objective_values": tr.get("objective_values") or {},
        }
        for tr, _ in pareto_entries
    ]

    return {
        "best_trial_id": best_trial_id,
        "pareto_trial_ids": pareto_ids,
        "pareto_points": pareto_points,
        "feasible_count": len(feasible_entries),
        "hypervolume_2d": hypervolume_2d,
        "convergence": convergence,
    }


class BayesianDesignOptimizer:
    """
    Exact Bayesian Optimization engine powered by ARD Matérn-5/2 Gaussian Processes:
      - Expected Improvement (EI)
      - Upper Confidence Bound (UCB)
      - Constrained Expected Improvement (cEI = EI * prod P(feasible))
      - ParEGO augmented Chebyshev scalarization for 2-objective Pareto search
      - Optional Optuna TPE sampler when `algorithm == "optuna_tpe"` and `HAS_OPTUNA`
    """

    def __init__(
        self,
        variables: Sequence[Mapping[str, Any]],
        objectives: Sequence[Mapping[str, Any]],
        constraints: Sequence[Mapping[str, Any]] = (),
        *,
        algorithm: str = "gp_ei",
        seed: int = 42,
    ) -> None:
        self.variables = [
            {
                "name": str(v["name"]).strip(),
                "min": float(v["min"]),
                "max": float(v["max"]),
                "unit": str(v.get("unit") or ""),
            }
            for v in variables
        ]
        self.objectives = [
            {
                "metric": str(o["metric"]).strip(),
                "direction": str(o.get("direction") or "minimize").lower(),
                "weight": float(o.get("weight") or 1.0),
            }
            for o in objectives
        ]
        self.constraints = [
            {
                "metric": str(c["metric"]).strip(),
                "operator": str(c["operator"]).strip(),
                "threshold": float(c["threshold"]),
            }
            for c in constraints
        ]
        self.algorithm = algorithm if algorithm in VALID_ALGORITHMS else "gp_ei"
        if len(self.objectives) == 2 and self.algorithm == "gp_ei":
            self.algorithm = "parego_pareto"
        self.seed = int(seed)
        self._rng = random.Random(self.seed)
        self._initial_design: Optional[List[Dict[str, float]]] = None

    def _n_init(self, max_trials: int) -> int:
        d = len(self.variables)
        return max(4, min(int(max_trials), d + 2))

    def _scalarize_objectives(
        self,
        completed_trials: Sequence[Mapping[str, Any]],
        iteration_idx: int,
    ) -> Tuple[List[float], List[bool]]:
        """
        Return minimization-space scalarized objective values per trial.
        For 2 objectives, applies ParEGO augmented Chebyshev scalarization with
        varying simplex weights across iterations to trace the full Pareto front.
        """
        min_vecs: List[List[float]] = []
        feas_flags: List[bool] = []
        for tr in completed_trials:
            outs = tr.get("outputs") if isinstance(tr.get("outputs"), Mapping) else {}
            vec = objective_to_min_space(outs, self.objectives)
            if vec is None:
                continue
            min_vecs.append(vec)
            feas_flags.append(bool(tr.get("feasible")))

        if len(self.objectives) == 1:
            return [v[0] for v in min_vecs], feas_flags

        # ParEGO augmented Chebyshev scalarization over normalized [0, 1] objectives
        m = len(self.objectives)
        mins = [min(v[j] for v in min_vecs) for j in range(m)]
        maxs = [max(v[j] for v in min_vecs) for j in range(m)]
        spans = [max(maxs[j] - mins[j], 1e-9) for j in range(m)]

        # Deterministic quasi-uniform simplex sweep + jitter so every region of Pareto front is explored
        if m == 2:
            lam0 = ((iteration_idx * 0.61803398875) % 1.0)
            weights = [lam0, 1.0 - lam0]
        else:
            raw_w = [self._rng.random() + 1e-6 for _ in range(m)]
            sw = sum(raw_w)
            weights = [w / sw for w in raw_w]

        rho = 0.05
        scalarized: List[float] = []
        for v in min_vecs:
            norm = [(v[j] - mins[j]) / spans[j] for j in range(m)]
            weighted = [weights[j] * norm[j] for j in range(m)]
            scalarized.append(max(weighted) + rho * sum(weighted))
        return scalarized, feas_flags

    def propose_next(
        self,
        completed_trials: Sequence[Mapping[str, Any]],
        *,
        max_trials: int,
    ) -> Tuple[Dict[str, float], Optional[float]]:
        """
        Propose the next engineering parameter vector and its acquisition score.
        Uses stratified LHS for the initial space-filling batch, then exact ARD GP
        acquisition maximization (EI / UCB / cEI / ParEGO) or Optuna TPE.
        """
        n_init = self._n_init(max_trials)
        valid_trials = [
            tr for tr in completed_trials
            if str(tr.get("status", "")).upper() == "COMPLETED"
            and isinstance(tr.get("outputs"), Mapping)
            and objective_to_min_space(tr["outputs"], self.objectives) is not None
        ]

        if len(valid_trials) < n_init:
            if self._initial_design is None or len(self._initial_design) < n_init:
                self._initial_design = generate_lhs_samples(n_init, self.variables, seed=self.seed)
            return dict(self._initial_design[len(valid_trials)]), None

        # Optional Optuna TPE branch when explicitly requested and Optuna is installed
        if self.algorithm == "optuna_tpe" and HAS_OPTUNA and len(self.objectives) == 1 and not self.constraints:
            try:
                return self._propose_via_optuna_tpe(valid_trials), None
            except Exception:
                pass  # Fall back seamlessly to exact GP-EI

        # Fit exact ARD Matérn-5/2 GP on scalarized objective + any inequality constraints
        f_names = [v["name"] for v in self.variables]
        x_rows: List[List[float]] = []
        y_dict: Dict[str, List[float]] = {"__obj__": []}
        for c in self.constraints:
            y_dict[f"__con_{c['metric']}"] = []

        scalar_obj, feas_flags = self._scalarize_objectives(valid_trials, len(valid_trials))
        for idx, tr in enumerate(valid_trials):
            params = tr.get("parameters") if isinstance(tr.get("parameters"), Mapping) else {}
            outs = tr.get("outputs") if isinstance(tr.get("outputs"), Mapping) else {}
            x_rows.append([float(params[fn]) for fn in f_names])
            y_dict["__obj__"].append(float(scalar_obj[idx]))
            for c in self.constraints:
                cm = str(c["metric"])
                cval = _to_finite_float(outs.get(cm))
                y_dict[f"__con_{cm}"].append(float(cval) if cval is not None else float(c["threshold"]))

        try:
            gp = GaussianProcessSurrogate.fit(x_rows, y_dict, feature_names=f_names, kernel="matern52")
        except SurrogateError:
            # Degenerate duplicate points fallback -> fresh LHS sample
            fresh = generate_lhs_samples(1, self.variables, seed=self.seed + len(valid_trials) * 17)[0]
            return fresh, 0.0

        feasible_objs = [scalar_obj[i] for i in range(len(scalar_obj)) if feas_flags[i]]
        f_best = min(feasible_objs) if feasible_objs else min(scalar_obj)
        has_feasible = len(feasible_objs) > 0

        def _acq_score(raw_vec: Sequence[float]) -> float:
            q = {f_names[j]: float(raw_vec[j]) for j in range(len(f_names))}
            pred = gp.predict(q)["predictions"]
            mu_o = pred["__obj__"]["mean"]
            sd_o = max(pred["__obj__"]["std"], 1e-9)

            if self.algorithm == "gp_ucb":
                # Minimization LCB -> maximize -(mu - kappa * std)
                base_acq = -(mu_o - 2.0 * sd_o)
            else:
                # Exact Expected Improvement for minimization
                imp = f_best - mu_o - 1e-3 * abs(f_best)
                z = imp / sd_o
                ei = imp * _norm_cdf(z) + sd_o * _norm_pdf(z)
                base_acq = max(0.0, ei)

            # Constrained Expected Improvement: multiply by exact probability of feasibility
            p_feas = 1.0
            for c in self.constraints:
                cm = str(c["metric"])
                op = str(c["operator"])
                thr = float(c["threshold"])
                c_pred = pred[f"__con_{cm}"]
                mu_c = c_pred["mean"]
                sd_c = max(c_pred["std"], 1e-9)
                if op == "<=":
                    p_k = _norm_cdf((thr - mu_c) / sd_c)
                else:
                    p_k = _norm_cdf((mu_c - thr) / sd_c)
                p_feas *= max(1e-12, p_k)

            if not has_feasible and self.constraints:
                # Before any feasible point exists, prioritize maximizing feasibility probability!
                return p_feas
            return base_acq * p_feas

        # Multi-start candidate evaluation on dense LHS grid
        n_candidates = min(220, max(90, 45 * len(f_names)))
        cand_dicts = generate_lhs_samples(n_candidates, self.variables, seed=self.seed + len(valid_trials) * 31)
        scored: List[Tuple[float, List[float]]] = []
        for cd in cand_dicts:
            vec = [cd[fn] for fn in f_names]
            scored.append((_acq_score(vec), vec))
        scored.sort(key=lambda item: item[0], reverse=True)

        best_score, best_vec = scored[0]

        # Local continuous polish via multi-start L-BFGS-B (SciPy) or coordinate zoom (pure Python)
        bounds = [(v["min"], v["max"]) for v in self.variables]
        if HAS_SCIPY and scipy_minimize is not None:
            for _sc, start_vec in scored[:4]:
                try:
                    res = scipy_minimize(
                        lambda x: -_acq_score(x),
                        np.asarray(start_vec, dtype=float),
                        method="L-BFGS-B",
                        bounds=bounds,
                        options={"maxiter": 35},
                    )
                    cand_vec = [float(max(bounds[j][0], min(bounds[j][1], res.x[j]))) for j in range(len(f_names))]
                    cand_sc = _acq_score(cand_vec)
                    if cand_sc > best_score:
                        best_score, best_vec = cand_sc, cand_vec
                except Exception:
                    continue
        else:
            # Deterministic local coordinate polish around top 2 candidates
            for _sc, start_vec in scored[:2]:
                cur_vec = list(start_vec)
                cur_sc = _acq_score(cur_vec)
                for scale in (0.06, 0.02):
                    for j in range(len(f_names)):
                        lo, hi = bounds[j]
                        step = (hi - lo) * scale
                        for delta in (-step, step):
                            trial_v = list(cur_vec)
                            trial_v[j] = max(lo, min(hi, trial_v[j] + delta))
                            sc = _acq_score(trial_v)
                            if sc > cur_sc:
                                cur_sc, cur_vec = sc, trial_v
                if cur_sc > best_score:
                    best_score, best_vec = cur_sc, cur_vec

        proposed = {f_names[j]: round(best_vec[j], 8) for j in range(len(f_names))}
        return proposed, round(float(best_score), 8)

    def _propose_via_optuna_tpe(self, valid_trials: Sequence[Mapping[str, Any]]) -> Dict[str, float]:
        assert optuna is not None
        optuna.logging.set_verbosity(optuna.logging.WARNING)
        direction = self.objectives[0]["direction"]
        sampler = optuna.samplers.TPESampler(seed=self.seed + len(valid_trials))
        study = optuna.create_study(direction=direction, sampler=sampler)
        dists = {
            v["name"]: optuna.distributions.FloatDistribution(v["min"], v["max"])
            for v in self.variables
        }
        metric = self.objectives[0]["metric"]
        for tr in valid_trials:
            params = {v["name"]: float(tr["parameters"][v["name"]]) for v in self.variables}
            val = float(tr["outputs"][metric])
            frozen = optuna.trial.create_trial(params=params, distributions=dists, value=val)
            study.add_trial(frozen)
        asked = study.ask(dists)
        return {v["name"]: float(asked.params[v["name"]]) for v in self.variables}


# ---------------------------------------------------------------------------
# SQLAlchemy ORM Tables (Sharing cae_repository.Base)
# ---------------------------------------------------------------------------
if HAS_SQLALCHEMY:

    class OptimizationStudyRecord(Base):  # type: ignore[misc]
        __tablename__ = "cae_optimization_studies"

        id: Mapped[str] = mapped_column(String(64), primary_key=True)
        workspace_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
        project_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True, index=True)
        name: Mapped[str] = mapped_column(String(200), nullable=False)
        task_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True, index=True)
        mode: Mapped[str] = mapped_column(String(32), nullable=False, default="bayesian_docker")
        algorithm: Mapped[str] = mapped_column(String(32), nullable=False, default="gp_ei")
        surrogate_model_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True, index=True)
        status: Mapped[str] = mapped_column(String(32), nullable=False, default="QUEUED")
        design_variables_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
        objectives_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
        constraints_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
        max_trials: Mapped[int] = mapped_column(Integer, nullable=False, default=12)
        completed_trials: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
        best_trial_id: Mapped[Optional[str]] = mapped_column(String(64), nullable=True)
        pareto_trial_ids_json: Mapped[str] = mapped_column(Text, nullable=False, default="[]")
        summary_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
        error: Mapped[Optional[str]] = mapped_column(Text, nullable=True)
        created_by: Mapped[str] = mapped_column(String(255), nullable=False, default="local-workstation")
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
        updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)

    class OptimizationTrialRecord(Base):  # type: ignore[misc]
        __tablename__ = "cae_optimization_trials"

        id: Mapped[str] = mapped_column(String(64), primary_key=True)
        study_id: Mapped[str] = mapped_column(
            String(64), ForeignKey("cae_optimization_studies.id", ondelete="CASCADE"), nullable=False, index=True
        )
        workspace_id: Mapped[str] = mapped_column(String(64), nullable=False, index=True)
        trial_number: Mapped[int] = mapped_column(Integer, nullable=False)
        parameters_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
        outputs_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
        objective_values_json: Mapped[str] = mapped_column(Text, nullable=False, default="{}")
        feasible: Mapped[bool] = mapped_column(Boolean, nullable=False, default=True)
        constraint_violation: Mapped[float] = mapped_column(Float, nullable=False, default=0.0)
        is_pareto_optimal: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
        evaluation_source: Mapped[str] = mapped_column(String(32), nullable=False, default="docker_solver")
        linked_task_id: Mapped[Optional[str]] = mapped_column(String(128), nullable=True, index=True)
        verified_by_docker: Mapped[bool] = mapped_column(Boolean, nullable=False, default=False)
        acquisition_value: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
        duration_sec: Mapped[Optional[float]] = mapped_column(Float, nullable=True)
        status: Mapped[str] = mapped_column(String(32), nullable=False, default="COMPLETED")
        created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)


# ---------------------------------------------------------------------------
# Multi-Tenant Design Optimization Service
# ---------------------------------------------------------------------------
class DesignOptimizationService:
    """Multi-tenant persistence & execution coordinator for Bayesian & Adjoint studies."""

    def __init__(
        self,
        engine: Any = None,
        *,
        job_repository: Any = None,
        surrogate_service: Optional[PhysicsAISurrogateService] = None,
        sqlite_path: Optional[str] = None,
    ) -> None:
        self.engine = engine
        self.job_repository = job_repository
        self.surrogate_service = surrogate_service
        self._use_sqlalchemy = bool(HAS_SQLALCHEMY and engine is not None)
        self._sqlite_path = sqlite_path or getattr(job_repository, "_sqlite_path", None) or "jobs/cae_jobs.sqlite3"

        if self._use_sqlalchemy:
            Base.metadata.create_all(self.engine)
            self.SessionLocal = sessionmaker(bind=self.engine, autoflush=False, expire_on_commit=False)
        else:
            self._init_sqlite_schema()

    def _sqlite_conn(self) -> sqlite3.Connection:
        assert self._sqlite_path is not None
        return _open_hardened_sqlite(str(self._sqlite_path), foreign_keys=True)

    def _init_sqlite_schema(self) -> None:
        with self._sqlite_conn() as conn:
            conn.executescript(
                """
                CREATE TABLE IF NOT EXISTS cae_optimization_studies (
                    id TEXT PRIMARY KEY,
                    workspace_id TEXT NOT NULL,
                    project_id TEXT,
                    name TEXT NOT NULL,
                    task_id TEXT,
                    mode TEXT NOT NULL DEFAULT 'bayesian_docker',
                    algorithm TEXT NOT NULL DEFAULT 'gp_ei',
                    surrogate_model_id TEXT,
                    status TEXT NOT NULL DEFAULT 'QUEUED',
                    design_variables_json TEXT NOT NULL DEFAULT '[]',
                    objectives_json TEXT NOT NULL DEFAULT '[]',
                    constraints_json TEXT NOT NULL DEFAULT '[]',
                    max_trials INTEGER NOT NULL DEFAULT 12,
                    completed_trials INTEGER NOT NULL DEFAULT 0,
                    best_trial_id TEXT,
                    pareto_trial_ids_json TEXT NOT NULL DEFAULT '[]',
                    summary_json TEXT NOT NULL DEFAULT '{}',
                    error TEXT,
                    created_by TEXT NOT NULL DEFAULT 'local-workstation',
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_opt_studies_ws ON cae_optimization_studies(workspace_id);
                CREATE INDEX IF NOT EXISTS idx_opt_studies_proj ON cae_optimization_studies(project_id);

                CREATE TABLE IF NOT EXISTS cae_optimization_trials (
                    id TEXT PRIMARY KEY,
                    study_id TEXT NOT NULL REFERENCES cae_optimization_studies(id) ON DELETE CASCADE,
                    workspace_id TEXT NOT NULL,
                    trial_number INTEGER NOT NULL,
                    parameters_json TEXT NOT NULL DEFAULT '{}',
                    outputs_json TEXT NOT NULL DEFAULT '{}',
                    objective_values_json TEXT NOT NULL DEFAULT '{}',
                    feasible INTEGER NOT NULL DEFAULT 1,
                    constraint_violation REAL NOT NULL DEFAULT 0.0,
                    is_pareto_optimal INTEGER NOT NULL DEFAULT 0,
                    evaluation_source TEXT NOT NULL DEFAULT 'docker_solver',
                    linked_task_id TEXT,
                    verified_by_docker INTEGER NOT NULL DEFAULT 0,
                    acquisition_value REAL,
                    duration_sec REAL,
                    status TEXT NOT NULL DEFAULT 'COMPLETED',
                    created_at TEXT NOT NULL
                );
                CREATE INDEX IF NOT EXISTS idx_opt_trials_study ON cae_optimization_trials(study_id);
                CREATE INDEX IF NOT EXISTS idx_opt_trials_ws ON cae_optimization_trials(workspace_id);
                """
            )
            conn.commit()

    @staticmethod
    def _loads(raw: Optional[str], default: Any) -> Any:
        if not raw:
            return default
        try:
            return json.loads(raw)
        except Exception:
            return default

    def _serialize_study(self, row: Any) -> Dict[str, Any]:
        is_orm = not isinstance(row, sqlite3.Row)
        g = (lambda k: getattr(row, k)) if is_orm else (lambda k: row[k])
        ca = g("created_at")
        ua = g("updated_at")
        return {
            "id": g("id"),
            "workspace_id": g("workspace_id"),
            "project_id": g("project_id"),
            "name": g("name"),
            "task_id": g("task_id"),
            "mode": g("mode"),
            "algorithm": g("algorithm"),
            "surrogate_model_id": g("surrogate_model_id"),
            "status": g("status"),
            "design_variables": self._loads(g("design_variables_json"), []),
            "objectives": self._loads(g("objectives_json"), []),
            "constraints": self._loads(g("constraints_json"), []),
            "max_trials": int(g("max_trials")),
            "completed_trials": int(g("completed_trials")),
            "best_trial_id": g("best_trial_id"),
            "pareto_trial_ids": self._loads(g("pareto_trial_ids_json"), []),
            "summary": self._loads(g("summary_json"), {}),
            "error": g("error"),
            "created_by": g("created_by"),
            "created_at": ca.isoformat() if isinstance(ca, datetime) else ca,
            "updated_at": ua.isoformat() if isinstance(ua, datetime) else ua,
        }

    def _serialize_trial(self, row: Any) -> Dict[str, Any]:
        is_orm = not isinstance(row, sqlite3.Row)
        g = (lambda k: getattr(row, k)) if is_orm else (lambda k: row[k])
        ca = g("created_at")
        return {
            "id": g("id"),
            "study_id": g("study_id"),
            "workspace_id": g("workspace_id"),
            "trial_number": int(g("trial_number")),
            "parameters": self._loads(g("parameters_json"), {}),
            "outputs": self._loads(g("outputs_json"), {}),
            "objective_values": self._loads(g("objective_values_json"), {}),
            "feasible": bool(g("feasible")),
            "constraint_violation": float(g("constraint_violation") or 0.0),
            "is_pareto_optimal": bool(g("is_pareto_optimal")),
            "evaluation_source": g("evaluation_source"),
            "linked_task_id": g("linked_task_id"),
            "verified_by_docker": bool(g("verified_by_docker")),
            "acquisition_value": _to_finite_float(g("acquisition_value")),
            "duration_sec": _to_finite_float(g("duration_sec")),
            "status": g("status"),
            "created_at": ca.isoformat() if isinstance(ca, datetime) else ca,
        }

    @staticmethod
    def _validate_study_spec(
        *,
        name: str,
        mode: str,
        algorithm: str,
        design_variables: Sequence[Mapping[str, Any]],
        objectives: Sequence[Mapping[str, Any]],
        constraints: Sequence[Mapping[str, Any]],
        max_trials: int,
    ) -> Tuple[str, List[Dict[str, Any]], List[Dict[str, Any]], List[Dict[str, Any]]]:
        clean_name = (name or "").strip()[:200]
        if not clean_name:
            raise OptimizationError(422, "INVALID_STUDY_NAME", "Optimization study name is required.")
        if mode not in VALID_MODES:
            raise OptimizationError(422, "INVALID_MODE", f"Unsupported optimization mode '{mode}'.")
        if algorithm not in VALID_ALGORITHMS:
            raise OptimizationError(422, "INVALID_ALGORITHM", f"Unsupported algorithm '{algorithm}'.")

        clean_vars: List[Dict[str, Any]] = []
        seen_v: set[str] = set()
        for v in design_variables:
            vname = str(v.get("name") or "").strip()
            lo = _to_finite_float(v.get("min"))
            hi = _to_finite_float(v.get("max"))
            if not vname or lo is None or hi is None or hi <= lo:
                raise OptimizationError(
                    422,
                    "INVALID_DESIGN_VARIABLE",
                    f"Design variable '{vname}' must have finite bounds with max > min.",
                )
            if vname in seen_v:
                raise OptimizationError(422, "DUPLICATE_DESIGN_VARIABLE", f"Duplicate variable '{vname}'.")
            seen_v.add(vname)
            clean_vars.append({"name": vname, "min": lo, "max": hi, "unit": str(v.get("unit") or "")})

        clean_objs: List[Dict[str, Any]] = []
        for o in objectives:
            m = str(o.get("metric") or "").strip()
            d = str(o.get("direction") or "minimize").strip().lower()
            if not m or d not in VALID_DIRECTIONS:
                raise OptimizationError(
                    422,
                    "INVALID_OBJECTIVE",
                    f"Objective '{m}' must have direction 'minimize' or 'maximize'.",
                )
            w = _to_finite_float(o.get("weight"))
            clean_objs.append({"metric": m, "direction": d, "weight": w if (w is not None and w > 0) else 1.0})

        clean_cons: List[Dict[str, Any]] = []
        for c in constraints:
            m = str(c.get("metric") or "").strip()
            op = str(c.get("operator") or "").strip()
            thr = _to_finite_float(c.get("threshold"))
            if not m or op not in VALID_OPERATORS or thr is None:
                raise OptimizationError(
                    422,
                    "INVALID_CONSTRAINT",
                    f"Constraint '{m}' requires operator '<=' or '>=' and finite numeric threshold.",
                )
            clean_cons.append({"metric": m, "operator": op, "threshold": thr})

        if mode != "adjoint_openfoam":
            if not clean_vars:
                raise OptimizationError(422, "MISSING_DESIGN_VARIABLES", "At least one design variable is required.")
            if not clean_objs or len(clean_objs) > 2:
                raise OptimizationError(422, "INVALID_OBJECTIVES", "Provide 1 or 2 optimization objectives.")
            if max_trials < 4 or max_trials > 100:
                raise OptimizationError(422, "INVALID_MAX_TRIALS", "max_trials must be between 4 and 100.")
        elif not clean_objs:
            clean_objs = [{"metric": "PtLoss", "direction": "minimize", "weight": 1.0}]

        return clean_name, clean_vars, clean_objs, clean_cons

    def create_study(
        self,
        *,
        workspace_id: str,
        actor_email: str,
        name: str,
        mode: str,
        algorithm: str,
        design_variables: Sequence[Mapping[str, Any]],
        objectives: Sequence[Mapping[str, Any]],
        constraints: Sequence[Mapping[str, Any]] = (),
        max_trials: int = 12,
        surrogate_model_id: Optional[str] = None,
        project_id: Optional[str] = None,
        task_id: Optional[str] = None,
        base_payload: Optional[Mapping[str, Any]] = None,
    ) -> Dict[str, Any]:
        clean_name, clean_vars, clean_objs, clean_cons = self._validate_study_spec(
            name=name,
            mode=mode,
            algorithm=algorithm,
            design_variables=design_variables,
            objectives=objectives,
            constraints=constraints,
            max_trials=max_trials,
        )

        # Strict tenant check for surrogate_guided mode
        if mode == "surrogate_guided":
            if not surrogate_model_id:
                raise OptimizationError(
                    422,
                    "MISSING_SURROGATE_MODEL",
                    "surrogate_guided mode requires a trained workspace surrogate_model_id.",
                )
            if self.surrogate_service is None:
                raise OptimizationError(500, "SURROGATE_SERVICE_UNAVAILABLE", "Surrogate service not configured.")
            try:
                self.surrogate_service.get_model(workspace_id, surrogate_model_id)
            except SurrogateError as exc:
                raise OptimizationError(exc.status_code, exc.code, exc.detail) from exc

        study_id = f"opt-{uuid.uuid4().hex[:14]}"
        now = _utcnow()
        initial_summary: Dict[str, Any] = {
            "base_payload": dict(base_payload) if isinstance(base_payload, Mapping) else {},
            "feasible_count": 0,
            "hypervolume_2d": None,
            "convergence": [],
            "pareto_points": [],
        }

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rec = OptimizationStudyRecord(
                    id=study_id,
                    workspace_id=workspace_id,
                    project_id=project_id or None,
                    name=clean_name,
                    task_id=task_id,
                    mode=mode,
                    algorithm=algorithm,
                    surrogate_model_id=surrogate_model_id or None,
                    status="QUEUED",
                    design_variables_json=_canonical_json(clean_vars),
                    objectives_json=_canonical_json(clean_objs),
                    constraints_json=_canonical_json(clean_cons),
                    max_trials=int(max_trials),
                    completed_trials=0,
                    best_trial_id=None,
                    pareto_trial_ids_json="[]",
                    summary_json=_canonical_json(initial_summary),
                    error=None,
                    created_by=(actor_email or "local-workstation")[:255],
                    created_at=now,
                    updated_at=now,
                )
                session.add(rec)
                session.commit()
                return self._serialize_study(rec)

        with self._sqlite_conn() as conn:
            conn.execute(
                """
                INSERT INTO cae_optimization_studies (
                    id, workspace_id, project_id, name, task_id, mode, algorithm,
                    surrogate_model_id, status, design_variables_json, objectives_json,
                    constraints_json, max_trials, completed_trials, best_trial_id,
                    pareto_trial_ids_json, summary_json, error, created_by, created_at, updated_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?, ?, ?, 0, NULL, '[]', ?, NULL, ?, ?, ?)
                """,
                (
                    study_id,
                    workspace_id,
                    project_id or None,
                    clean_name,
                    task_id,
                    mode,
                    algorithm,
                    surrogate_model_id or None,
                    _canonical_json(clean_vars),
                    _canonical_json(clean_objs),
                    _canonical_json(clean_cons),
                    int(max_trials),
                    _canonical_json(initial_summary),
                    (actor_email or "local-workstation")[:255],
                    now.isoformat(),
                    now.isoformat(),
                ),
            )
            conn.commit()
            row = conn.execute("SELECT * FROM cae_optimization_studies WHERE id = ?", (study_id,)).fetchone()
            return self._serialize_study(row)

    def _load_study_row(self, workspace_id: str, study_id: str) -> Dict[str, Any]:
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rec = session.get(OptimizationStudyRecord, study_id)
                if rec is None or rec.workspace_id != workspace_id:
                    raise OptimizationError(404, "STUDY_NOT_FOUND", f"Optimization study '{study_id}' not found.")
                return self._serialize_study(rec)
        with self._sqlite_conn() as conn:
            row = conn.execute(
                "SELECT * FROM cae_optimization_studies WHERE id = ? AND workspace_id = ?",
                (study_id, workspace_id),
            ).fetchone()
            if row is None:
                raise OptimizationError(404, "STUDY_NOT_FOUND", f"Optimization study '{study_id}' not found.")
            return self._serialize_study(row)

    def list_studies(self, workspace_id: str, project_id: Optional[str] = None) -> List[Dict[str, Any]]:
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                stmt = select(OptimizationStudyRecord).where(OptimizationStudyRecord.workspace_id == workspace_id)
                if project_id:
                    stmt = stmt.where(OptimizationStudyRecord.project_id == project_id)
                stmt = stmt.order_by(OptimizationStudyRecord.updated_at.desc())
                rows = session.execute(stmt).scalars().all()
                return [self._serialize_study(r) for r in rows]
        with self._sqlite_conn() as conn:
            if project_id:
                rows = conn.execute(
                    "SELECT * FROM cae_optimization_studies WHERE workspace_id = ? AND project_id = ? ORDER BY updated_at DESC",
                    (workspace_id, project_id),
                ).fetchall()
            else:
                rows = conn.execute(
                    "SELECT * FROM cae_optimization_studies WHERE workspace_id = ? ORDER BY updated_at DESC",
                    (workspace_id,),
                ).fetchall()
            return [self._serialize_study(r) for r in rows]

    def list_trials(self, workspace_id: str, study_id: str) -> List[Dict[str, Any]]:
        self._load_study_row(workspace_id, study_id)
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                stmt = (
                    select(OptimizationTrialRecord)
                    .where(
                        OptimizationTrialRecord.study_id == study_id,
                        OptimizationTrialRecord.workspace_id == workspace_id,
                    )
                    .order_by(OptimizationTrialRecord.trial_number.asc())
                )
                return [self._serialize_trial(r) for r in session.execute(stmt).scalars().all()]
        with self._sqlite_conn() as conn:
            rows = conn.execute(
                "SELECT * FROM cae_optimization_trials WHERE study_id = ? AND workspace_id = ? ORDER BY trial_number ASC",
                (study_id, workspace_id),
            ).fetchall()
            return [self._serialize_trial(r) for r in rows]

    def get_study(self, workspace_id: str, study_id: str) -> Dict[str, Any]:
        study = self._load_study_row(workspace_id, study_id)
        trials = self.list_trials(workspace_id, study_id)
        study["trials"] = trials
        study["best_trial"] = next((t for t in trials if t["id"] == study.get("best_trial_id")), None)
        return study

    def delete_study(self, workspace_id: str, study_id: str) -> Dict[str, Any]:
        self._load_study_row(workspace_id, study_id)
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                trials = session.execute(
                    select(OptimizationTrialRecord).where(
                        OptimizationTrialRecord.study_id == study_id,
                        OptimizationTrialRecord.workspace_id == workspace_id,
                    )
                ).scalars().all()
                for t in trials:
                    session.delete(t)
                rec = session.get(OptimizationStudyRecord, study_id)
                if rec is not None and rec.workspace_id == workspace_id:
                    session.delete(rec)
                session.commit()
        else:
            with self._sqlite_conn() as conn:
                conn.execute(
                    "DELETE FROM cae_optimization_trials WHERE study_id = ? AND workspace_id = ?",
                    (study_id, workspace_id),
                )
                conn.execute(
                    "DELETE FROM cae_optimization_studies WHERE id = ? AND workspace_id = ?",
                    (study_id, workspace_id),
                )
                conn.commit()
        return {"deleted": True, "study_id": study_id}

    def _insert_trial(
        self,
        *,
        study_id: str,
        workspace_id: str,
        trial_number: int,
        parameters: Mapping[str, Any],
        outputs: Mapping[str, Any],
        objective_values: Mapping[str, Any],
        feasible: bool,
        constraint_violation: float,
        evaluation_source: str,
        linked_task_id: Optional[str],
        verified_by_docker: bool,
        acquisition_value: Optional[float],
        duration_sec: Optional[float],
        status: str = "COMPLETED",
    ) -> Dict[str, Any]:
        trial_id = f"trl-{uuid.uuid4().hex[:14]}"
        now = _utcnow()
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rec = OptimizationTrialRecord(
                    id=trial_id,
                    study_id=study_id,
                    workspace_id=workspace_id,
                    trial_number=int(trial_number),
                    parameters_json=_canonical_json(parameters),
                    outputs_json=_canonical_json(outputs),
                    objective_values_json=_canonical_json(objective_values),
                    feasible=bool(feasible),
                    constraint_violation=float(constraint_violation if math.isfinite(constraint_violation) else 1e9),
                    is_pareto_optimal=False,
                    evaluation_source=evaluation_source,
                    linked_task_id=linked_task_id,
                    verified_by_docker=bool(verified_by_docker),
                    acquisition_value=acquisition_value,
                    duration_sec=duration_sec,
                    status=status,
                    created_at=now,
                )
                session.add(rec)
                session.commit()
                return self._serialize_trial(rec)

        with self._sqlite_conn() as conn:
            conn.execute(
                """
                INSERT INTO cae_optimization_trials (
                    id, study_id, workspace_id, trial_number, parameters_json, outputs_json,
                    objective_values_json, feasible, constraint_violation, is_pareto_optimal,
                    evaluation_source, linked_task_id, verified_by_docker, acquisition_value,
                    duration_sec, status, created_at
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    trial_id,
                    study_id,
                    workspace_id,
                    int(trial_number),
                    _canonical_json(parameters),
                    _canonical_json(outputs),
                    _canonical_json(objective_values),
                    1 if feasible else 0,
                    float(constraint_violation if math.isfinite(constraint_violation) else 1e9),
                    evaluation_source,
                    linked_task_id,
                    1 if verified_by_docker else 0,
                    acquisition_value,
                    duration_sec,
                    status,
                    now.isoformat(),
                ),
            )
            conn.commit()
            row = conn.execute("SELECT * FROM cae_optimization_trials WHERE id = ?", (trial_id,)).fetchone()
            return self._serialize_trial(row)

    def _update_study_state(
        self,
        workspace_id: str,
        study_id: str,
        *,
        status: Optional[str] = None,
        task_id: Optional[str] = None,
        completed_trials: Optional[int] = None,
        best_trial_id: Optional[str] = None,
        pareto_trial_ids: Optional[List[str]] = None,
        summary_patch: Optional[Mapping[str, Any]] = None,
        error: Optional[str] = None,
    ) -> Dict[str, Any]:
        cur = self._load_study_row(workspace_id, study_id)
        now = _utcnow()
        new_status = status or cur["status"]
        new_task_id = task_id if task_id is not None else cur["task_id"]
        new_completed = completed_trials if completed_trials is not None else cur["completed_trials"]
        new_best = best_trial_id if best_trial_id is not None else cur["best_trial_id"]
        new_pareto = pareto_trial_ids if pareto_trial_ids is not None else cur["pareto_trial_ids"]
        merged_summary = {**(cur.get("summary") or {}), **(dict(summary_patch) if summary_patch else {})}
        new_error = error if error is not None else cur["error"]

        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rec = session.get(OptimizationStudyRecord, study_id)
                assert rec is not None and rec.workspace_id == workspace_id
                rec.status = new_status
                rec.task_id = new_task_id
                rec.completed_trials = int(new_completed)
                rec.best_trial_id = new_best
                rec.pareto_trial_ids_json = _canonical_json(new_pareto)
                rec.summary_json = _canonical_json(merged_summary)
                rec.error = new_error
                rec.updated_at = now
                if pareto_trial_ids is not None:
                    pareto_set = set(pareto_trial_ids)
                    trials = session.execute(
                        select(OptimizationTrialRecord).where(
                            OptimizationTrialRecord.study_id == study_id,
                            OptimizationTrialRecord.workspace_id == workspace_id,
                        )
                    ).scalars().all()
                    for tr in trials:
                        tr.is_pareto_optimal = tr.id in pareto_set
                session.commit()
                return self._serialize_study(rec)

        with self._sqlite_conn() as conn:
            conn.execute(
                """
                UPDATE cae_optimization_studies
                SET status = ?, task_id = ?, completed_trials = ?, best_trial_id = ?,
                    pareto_trial_ids_json = ?, summary_json = ?, error = ?, updated_at = ?
                WHERE id = ? AND workspace_id = ?
                """,
                (
                    new_status,
                    new_task_id,
                    int(new_completed),
                    new_best,
                    _canonical_json(new_pareto),
                    _canonical_json(merged_summary),
                    new_error,
                    now.isoformat(),
                    study_id,
                    workspace_id,
                ),
            )
            if pareto_trial_ids is not None:
                conn.execute(
                    "UPDATE cae_optimization_trials SET is_pareto_optimal = 0 WHERE study_id = ? AND workspace_id = ?",
                    (study_id, workspace_id),
                )
                for pid in pareto_trial_ids:
                    conn.execute(
                        "UPDATE cae_optimization_trials SET is_pareto_optimal = 1 WHERE id = ? AND study_id = ? AND workspace_id = ?",
                        (pid, study_id, workspace_id),
                    )
            conn.commit()
            row = conn.execute("SELECT * FROM cae_optimization_studies WHERE id = ?", (study_id,)).fetchone()
            return self._serialize_study(row)

    def run_surrogate_guided_study(
        self,
        *,
        workspace_id: str,
        study_id: str,
        seed: int = 42,
    ) -> Dict[str, Any]:
        """
        Execute fast Bayesian optimization directly against a verified workspace
        Physics-AI surrogate model. Every trial is explicitly tagged
        `evaluation_source="surrogate_model"` and `verified_by_docker=False`.
        """
        study = self._load_study_row(workspace_id, study_id)
        if study["mode"] != "surrogate_guided" or not study.get("surrogate_model_id"):
            raise OptimizationError(422, "INVALID_STUDY_MODE", "Study is not configured for surrogate_guided mode.")
        if self.surrogate_service is None:
            raise OptimizationError(500, "SURROGATE_SERVICE_UNAVAILABLE", "Surrogate service not configured.")

        surrogate_id = str(study["surrogate_model_id"])
        # Validate tenant ownership upfront
        try:
            model_meta = self.surrogate_service.get_model(workspace_id, surrogate_id)
        except SurrogateError as exc:
            raise OptimizationError(exc.status_code, exc.code, exc.detail) from exc

        fixed_defaults = {
            str(f["name"]): float(f["mean"])
            for f in (model_meta.get("input_features") or [])
            if _to_finite_float(f.get("mean")) is not None
        }

        self._update_study_state(workspace_id, study_id, status="RUNNING")
        optimizer = BayesianDesignOptimizer(
            study["design_variables"],
            study["objectives"],
            study["constraints"],
            algorithm=study["algorithm"],
            seed=seed,
        )

        trials: List[Dict[str, Any]] = []
        max_trials = int(study["max_trials"])
        for t_idx in range(1, max_trials + 1):
            t0 = time.perf_counter()
            params, acq_val = optimizer.propose_next(trials, max_trials=max_trials)
            full_query = {**fixed_defaults, **params}
            pred_res = self.surrogate_service.predict(workspace_id, surrogate_id, full_query)
            outputs = {k: float(v["mean"]) for k, v in (pred_res.get("predictions") or {}).items()}
            obj_vals = {
                str(o["metric"]): outputs.get(str(o["metric"]))
                for o in study["objectives"]
                if str(o["metric"]) in outputs
            }
            feasible, viol = evaluate_constraints(outputs, study["constraints"])
            tr = self._insert_trial(
                study_id=study_id,
                workspace_id=workspace_id,
                trial_number=t_idx,
                parameters=params,
                outputs=outputs,
                objective_values=obj_vals,
                feasible=feasible,
                constraint_violation=viol,
                evaluation_source="surrogate_model",
                linked_task_id=None,
                verified_by_docker=False,
                acquisition_value=acq_val,
                duration_sec=round(time.perf_counter() - t0, 4),
                status="COMPLETED",
            )
            trials.append(tr)

        frontier = compute_pareto_frontier(trials, study["objectives"])
        self._update_study_state(
            workspace_id,
            study_id,
            status="COMPLETED",
            completed_trials=len(trials),
            best_trial_id=frontier["best_trial_id"],
            pareto_trial_ids=frontier["pareto_trial_ids"],
            summary_patch={
                "feasible_count": frontier["feasible_count"],
                "hypervolume_2d": frontier["hypervolume_2d"],
                "convergence": frontier["convergence"],
                "pareto_points": frontier["pareto_points"],
                "surrogate_sha256": model_meta.get("sha256"),
                "surrogate_name": model_meta.get("name"),
            },
        )
        return self.get_study(workspace_id, study_id)

    def run_bayesian_docker_study(
        self,
        *,
        workspace_id: str,
        study_id: str,
        evaluator: Callable[[Dict[str, Any], int], Tuple[Dict[str, float], Optional[str]]],
        is_cancelled: Optional[Callable[[], bool]] = None,
        progress_callback: Optional[Callable[[int, str], None]] = None,
        seed: int = 42,
    ) -> Dict[str, Any]:
        """
        Sequential closed-loop Bayesian optimization executing a REAL solver per trial.
        Checks cooperative cancellation between trials and persists every trial immediately.
        """
        study = self._load_study_row(workspace_id, study_id)
        self._update_study_state(workspace_id, study_id, status="RUNNING")

        optimizer = BayesianDesignOptimizer(
            study["design_variables"],
            study["objectives"],
            study["constraints"],
            algorithm=study["algorithm"],
            seed=seed,
        )
        trials: List[Dict[str, Any]] = self.list_trials(workspace_id, study_id)
        max_trials = int(study["max_trials"])
        base_payload = dict((study.get("summary") or {}).get("base_payload") or {})

        for t_idx in range(len(trials) + 1, max_trials + 1):
            if is_cancelled and is_cancelled():
                frontier = compute_pareto_frontier(trials, study["objectives"])
                self._update_study_state(
                    workspace_id,
                    study_id,
                    status="CANCELLED",
                    completed_trials=len(trials),
                    best_trial_id=frontier["best_trial_id"],
                    pareto_trial_ids=frontier["pareto_trial_ids"],
                    summary_patch={
                        "feasible_count": frontier["feasible_count"],
                        "hypervolume_2d": frontier["hypervolume_2d"],
                        "convergence": frontier["convergence"],
                        "pareto_points": frontier["pareto_points"],
                    },
                )
                return self.get_study(workspace_id, study_id)

            t0 = time.perf_counter()
            params, acq_val = optimizer.propose_next(trials, max_trials=max_trials)
            trial_payload = {**base_payload, **params, "workspace_id": workspace_id}
            if progress_callback:
                pct = int(round(((t_idx - 1) / max(1, max_trials)) * 100))
                progress_callback(pct, f"Bayesian Trial {t_idx}/{max_trials}: evaluating real solver")

            try:
                outputs, linked_task_id = evaluator(trial_payload, t_idx)
                obj_vals = {
                    str(o["metric"]): outputs.get(str(o["metric"]))
                    for o in study["objectives"]
                    if str(o["metric"]) in outputs
                }
                feasible, viol = evaluate_constraints(outputs, study["constraints"])
                tr = self._insert_trial(
                    study_id=study_id,
                    workspace_id=workspace_id,
                    trial_number=t_idx,
                    parameters=params,
                    outputs=outputs,
                    objective_values=obj_vals,
                    feasible=feasible,
                    constraint_violation=viol,
                    evaluation_source="docker_solver",
                    linked_task_id=linked_task_id,
                    verified_by_docker=True,
                    acquisition_value=acq_val,
                    duration_sec=round(time.perf_counter() - t0, 3),
                    status="COMPLETED",
                )
            except Exception as exc:
                tr = self._insert_trial(
                    study_id=study_id,
                    workspace_id=workspace_id,
                    trial_number=t_idx,
                    parameters=params,
                    outputs={"error": str(exc)},
                    objective_values={},
                    feasible=False,
                    constraint_violation=1e9,
                    evaluation_source="docker_solver",
                    linked_task_id=None,
                    verified_by_docker=False,
                    acquisition_value=acq_val,
                    duration_sec=round(time.perf_counter() - t0, 3),
                    status="FAILED",
                )
            trials.append(tr)
            frontier = compute_pareto_frontier(trials, study["objectives"])
            self._update_study_state(
                workspace_id,
                study_id,
                status="RUNNING",
                completed_trials=len(trials),
                best_trial_id=frontier["best_trial_id"],
                pareto_trial_ids=frontier["pareto_trial_ids"],
                summary_patch={
                    "feasible_count": frontier["feasible_count"],
                    "hypervolume_2d": frontier["hypervolume_2d"],
                    "convergence": frontier["convergence"],
                    "pareto_points": frontier["pareto_points"],
                },
            )

        frontier = compute_pareto_frontier(trials, study["objectives"])
        final_status = "COMPLETED" if any(t["status"] == "COMPLETED" for t in trials) else "FAILED"
        self._update_study_state(
            workspace_id,
            study_id,
            status=final_status,
            completed_trials=len(trials),
            best_trial_id=frontier["best_trial_id"],
            pareto_trial_ids=frontier["pareto_trial_ids"],
            summary_patch={
                "feasible_count": frontier["feasible_count"],
                "hypervolume_2d": frontier["hypervolume_2d"],
                "convergence": frontier["convergence"],
                "pareto_points": frontier["pareto_points"],
            },
        )
        if progress_callback:
            progress_callback(100, f"Bayesian optimization finished ({len(trials)}/{max_trials} trials)")
        return self.get_study(workspace_id, study_id)

    def record_adjoint_study_result(
        self,
        *,
        workspace_id: str,
        study_id: str,
        task_id: str,
        adjoint_result: Mapping[str, Any],
    ) -> Dict[str, Any]:
        """Persist real OpenFOAM adjointOptimisationFoam output as verified trial + study summary."""
        study = self._load_study_row(workspace_id, study_id)
        cfg = adjoint_result.get("config") if isinstance(adjoint_result.get("config"), Mapping) else {}
        obj_metric = str((study["objectives"] or [{"metric": "PtLoss"}])[0]["metric"])
        final_obj = _to_finite_float(adjoint_result.get("final_objective"))
        outputs: Dict[str, Any] = {}
        if final_obj is not None:
            outputs[obj_metric] = final_obj
        if adjoint_result.get("improvement_pct") is not None:
            outputs["improvement_pct"] = adjoint_result["improvement_pct"]
        if adjoint_result.get("initial_objective") is not None:
            outputs["initial_objective"] = adjoint_result["initial_objective"]

        has_real_obj = final_obj is not None and math.isfinite(float(final_obj))
        adj_conv_flag = adjoint_result.get("converged")
        is_feasible = bool(has_real_obj and (adj_conv_flag is not False))
        violation = 0.0 if is_feasible else 1.0
        verified_flag = bool(has_real_obj and adjoint_result.get("case_directory"))
        tr = self._insert_trial(
            study_id=study_id,
            workspace_id=workspace_id,
            trial_number=1,
            parameters={k: v for k, v in cfg.items() if _to_finite_float(v) is not None},
            outputs=outputs,
            objective_values={obj_metric: final_obj} if has_real_obj else {},
            feasible=is_feasible,
            constraint_violation=violation,
            evaluation_source="adjoint_openfoam",
            linked_task_id=task_id,
            verified_by_docker=verified_flag,
            acquisition_value=None,
            duration_sec=_to_finite_float(adjoint_result.get("process_time")),
            status="COMPLETED" if has_real_obj else "FAILED",
        )
        history = adjoint_result.get("objective_history") or []
        conv = [
            {
                "trial_number": int(idx),
                "trial_id": tr["id"],
                "objective_value": h.get("value"),
                "best_feasible": h.get("value") if is_feasible else None,
                "feasible": is_feasible,
            }
            for idx, h in enumerate(history, start=1)
        ]
        self._update_study_state(
            workspace_id,
            study_id,
            status="COMPLETED" if has_real_obj else "FAILED",
            completed_trials=1 if has_real_obj else 0,
            best_trial_id=tr["id"] if is_feasible else None,
            pareto_trial_ids=[tr["id"]] if is_feasible else [],
            summary_patch={
                "feasible_count": 1 if is_feasible else 0,
                "convergence": conv,
                "adjoint_result": dict(adjoint_result),
            },
        )
        return self.get_study(workspace_id, study_id)

    def mark_study_failed(self, workspace_id: str, study_id: str, error_msg: str) -> Dict[str, Any]:
        return self._update_study_state(workspace_id, study_id, status="FAILED", error=str(error_msg)[:2000])

    def prepare_verify_best_trial(
        self,
        workspace_id: str,
        study_id: str,
        *,
        trial_id: Optional[str] = None,
    ) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        """Resolve the winning (or requested) trial strictly inside `workspace_id` for Docker verification."""
        study = self.get_study(workspace_id, study_id)
        target_id = trial_id or study.get("best_trial_id")
        trials = study.get("trials") or []
        trial = next((t for t in trials if t["id"] == target_id), None)
        if trial is None and trials:
            trial = trials[-1]
        if trial is None:
            raise OptimizationError(409, "NO_TRIALS_TO_VERIFY", "Optimization study has no completed trials to verify.")
        return study, trial

    def link_trial_verification_task(
        self,
        workspace_id: str,
        study_id: str,
        trial_id: str,
        task_id: str,
        *,
        verified: bool = False,
    ) -> Dict[str, Any]:
        self._load_study_row(workspace_id, study_id)
        if self._use_sqlalchemy:
            with self.SessionLocal() as session:
                rec = session.get(OptimizationTrialRecord, trial_id)
                if rec is None or rec.study_id != study_id or rec.workspace_id != workspace_id:
                    raise OptimizationError(404, "TRIAL_NOT_FOUND", f"Trial '{trial_id}' not found.")
                rec.linked_task_id = task_id
                if verified:
                    rec.verified_by_docker = True
                session.commit()
                return self._serialize_trial(rec)
        with self._sqlite_conn() as conn:
            cur = conn.execute(
                """
                UPDATE cae_optimization_trials
                SET linked_task_id = ?, verified_by_docker = CASE WHEN ? = 1 THEN 1 ELSE verified_by_docker END
                WHERE id = ? AND study_id = ? AND workspace_id = ?
                """,
                (task_id, 1 if verified else 0, trial_id, study_id, workspace_id),
            )
            conn.commit()
            if cur.rowcount == 0:
                raise OptimizationError(404, "TRIAL_NOT_FOUND", f"Trial '{trial_id}' not found.")
            row = conn.execute("SELECT * FROM cae_optimization_trials WHERE id = ?", (trial_id,)).fetchone()
            return self._serialize_trial(row)
