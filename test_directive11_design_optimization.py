"""
Directive 11 Automated Verification Suite:
Bayesian Multi-Objective Design Optimization (GP-EI / cEI / ParEGO Pareto / Optuna-ready),
Multi-Tenant Isolation, Surrogate-Guided Search & Docker Verification, and OpenFOAM v2406
`adjointOptimisationFoam` Topology/Sensitivity Engine.
"""

from __future__ import annotations

import os
import pathlib
import tempfile
import unittest
from unittest.mock import patch
from typing import Dict, List, Tuple

from backend.adjoint_optimizer import (
    AdjointSolverError,
    build_openfoam_adjoint_case,
    generate_optimisation_dict,
    parse_adjoint_log_and_objectives,
    probe_adjoint_capability,
    run_openfoam_adjoint_optimization,
)
from backend.design_optimizer import (
    DesignOptimizationService,
    OptimizationError,
    compute_pareto_frontier,
)
from backend.physics_ai_surrogate import PhysicsAISurrogateService
from cae_repository import JobRepository


ROOT = pathlib.Path(__file__).resolve().parent


def _seed_real_cfd_jobs(repo: JobRepository, workspace_id: str, project_id: str, count: int = 10) -> List[str]:
    pts = [
        (0.50, 0.025),
        (1.00, 0.040),
        (1.50, 0.060),
        (2.00, 0.030),
        (2.50, 0.080),
        (3.00, 0.050),
        (3.50, 0.075),
        (0.85, 0.090),
        (2.20, 0.065),
        (3.80, 0.095),
    ][:count]
    ids: List[str] = []
    for i, (v, d) in enumerate(pts):
        tid = f"opt-seed-{workspace_id}-{i:02d}"
        dp = 18.0 * (v ** 2) / d
        nu = 42.0 * (v ** 0.8) * (1.0 + 0.15 * d)
        repo.create(
            tid,
            {
                "workspace_id": workspace_id,
                "project_id": project_id,
                "physics_type": "cfd_steady",
                "inlet_velocity": v,
                "hydraulic_diameter": d,
                "status": "COMPLETED",
                "progress": 100,
                "result": {
                    "status": "COMPLETED",
                    "pressure_drop": round(dp, 5),
                    "nusselt_number": round(nu, 5),
                },
            },
        )
        ids.append(tid)
    return ids


class TestDirective11DesignOptimization(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self._tmpdir.name, "directive11_opt.sqlite3")
        self.repo = JobRepository(database_url=f"sqlite:///{self.db_path}")
        self.surrogate_service = PhysicsAISurrogateService(
            self.repo.engine,
            job_repository=self.repo,
            sqlite_path=self.db_path,
        )
        self.opt_service = DesignOptimizationService(
            self.repo.engine,
            job_repository=self.repo,
            surrogate_service=self.surrogate_service,
            sqlite_path=self.db_path,
        )

    def tearDown(self) -> None:
        if getattr(self, 'repo', None) is not None and getattr(self.repo, 'engine', None) is not None:
            self.repo.engine.dispose()
        self._tmpdir.cleanup()

    # 1. Bayesian GP-EI, Hard Constraints & 2D ParEGO Pareto Frontier
    def test_bayesian_constrained_gp_ei_and_2d_pareto_frontier(self) -> None:
        # Coupled nonlinear engineering evaluator:
        #   pressure_drop = 18 * v^2 / D (minimize)
        #   thermal_resistance = 1.0 / (0.2 + 0.8 * v^0.75 * (1 + 2*D)) (minimize)
        #   wall_stress = 30.0 * v^1.5 + 80.0 * D (hard constraint <= 140.0)
        def _engineering_evaluator(payload: Dict[str, float], trial_num: int) -> Tuple[Dict[str, float], str]:
            v = float(payload["inlet_velocity"])
            d = float(payload["hydraulic_diameter"])
            dp = 18.0 * (v ** 2) / d
            r_th = 1.0 / (0.2 + 0.8 * (v ** 0.75) * (1.0 + 2.0 * d))
            stress = 30.0 * (v ** 1.5) + 80.0 * d
            return (
                {
                    "pressure_drop": round(dp, 5),
                    "thermal_resistance": round(r_th, 5),
                    "wall_stress": round(stress, 5),
                },
                f"real-solver-job-{trial_num:02d}",
            )

        study = self.opt_service.create_study(
            workspace_id="ws-opt",
            actor_email="lead@naseer.local",
            name="Constrained Hydraulic-Thermal Pareto Study",
            mode="bayesian_docker",
            algorithm="parego_pareto",
            design_variables=[
                {"name": "inlet_velocity", "min": 0.5, "max": 4.0, "unit": "m/s"},
                {"name": "hydraulic_diameter", "min": 0.02, "max": 0.10, "unit": "m"},
            ],
            objectives=[
                {"metric": "pressure_drop", "direction": "minimize"},
                {"metric": "thermal_resistance", "direction": "minimize"},
            ],
            constraints=[{"metric": "wall_stress", "operator": "<=", "threshold": 140.0}],
            max_trials=10,
            project_id="proj-heat-sink",
        )
        completed = self.opt_service.run_bayesian_docker_study(
            workspace_id="ws-opt",
            study_id=study["id"],
            evaluator=_engineering_evaluator,
            seed=7,
        )

        self.assertEqual(completed["status"], "COMPLETED")
        self.assertEqual(completed["completed_trials"], 10)
        trials = completed["trials"]
        self.assertEqual(len(trials), 10)

        # Verify evaluation provenance & strict constraint enforcement
        for tr in trials:
            self.assertEqual(tr["evaluation_source"], "docker_solver")
            self.assertTrue(tr["verified_by_docker"])
            stress = float(tr["outputs"]["wall_stress"])
            if stress <= 140.0 + 1e-9:
                self.assertTrue(tr["feasible"])
                self.assertAlmostEqual(tr["constraint_violation"], 0.0, places=6)
            else:
                self.assertFalse(tr["feasible"])
                self.assertGreater(tr["constraint_violation"], 0.0)

        # Verify monotonic best-feasible convergence along primary objective (minimize)
        conv = completed["summary"]["convergence"]
        best_vals = [c["best_feasible"] for c in conv if c["best_feasible"] is not None]
        self.assertGreater(len(best_vals), 0)
        for i in range(1, len(best_vals)):
            self.assertLessEqual(best_vals[i], best_vals[i - 1] + 1e-9)

        # Verify exact non-dominated 2D Pareto frontier and positive hypervolume
        pareto_ids = set(completed["pareto_trial_ids"])
        self.assertGreaterEqual(len(pareto_ids), 1)
        self.assertIsNotNone(completed["summary"]["hypervolume_2d"])
        self.assertGreater(completed["summary"]["hypervolume_2d"], 0.0)

        feasible_trials = [t for t in trials if t["feasible"]]
        for pt in [t for t in trials if t["id"] in pareto_ids]:
            self.assertTrue(pt["feasible"])
            self.assertTrue(pt["is_pareto_optimal"])
            # No feasible trial may strictly dominate a Pareto trial
            for other in feasible_trials:
                if other["id"] == pt["id"]:
                    continue
                dominates = (
                    other["outputs"]["pressure_drop"] <= pt["outputs"]["pressure_drop"] + 1e-9
                    and other["outputs"]["thermal_resistance"] <= pt["outputs"]["thermal_resistance"] + 1e-9
                    and (
                        other["outputs"]["pressure_drop"] < pt["outputs"]["pressure_drop"] - 1e-9
                        or other["outputs"]["thermal_resistance"] < pt["outputs"]["thermal_resistance"] - 1e-9
                    )
                )
                self.assertFalse(dominates, f"Pareto point {pt['id']} was dominated by {other['id']}")

        # Verify standalone compute_pareto_frontier matches persisted set
        recomputed = compute_pareto_frontier(trials, completed["objectives"])
        self.assertEqual(set(recomputed["pareto_trial_ids"]), pareto_ids)

    # 2. Surrogate-Guided Search + Strict Multi-Tenant Isolation + Verify-Best Link
    def test_surrogate_guided_study_and_multi_tenant_isolation(self) -> None:
        job_ids = _seed_real_cfd_jobs(self.repo, "ws-alpha", "proj-a", count=10)
        surrogate = self.surrogate_service.train_model(
            workspace_id="ws-alpha",
            actor_email="alice@alpha.local",
            name="Alpha Real CFD Surrogate",
            input_features=["inlet_velocity", "hydraulic_diameter"],
            target_metrics=["pressure_drop", "nusselt_number"],
            kernel="matern52",
            job_ids=job_ids,
            project_id="proj-a",
        )

        # Workspace B MUST NOT be able to launch surrogate_guided using Workspace A's surrogate
        with self.assertRaises(OptimizationError) as ctx_cross:
            self.opt_service.create_study(
                workspace_id="ws-beta",
                actor_email="bob@beta.local",
                name="Cross-Tenant Surrogate Attempt",
                mode="surrogate_guided",
                algorithm="gp_ei",
                surrogate_model_id=surrogate["id"],
                design_variables=[
                    {"name": "inlet_velocity", "min": 0.5, "max": 3.5},
                    {"name": "hydraulic_diameter", "min": 0.025, "max": 0.09},
                ],
                objectives=[{"metric": "pressure_drop", "direction": "minimize"}],
                max_trials=8,
            )
        self.assertEqual(ctx_cross.exception.status_code, 404)

        # Workspace A runs fast Surrogate-Guided 2-objective Pareto search
        study = self.opt_service.create_study(
            workspace_id="ws-alpha",
            actor_email="alice@alpha.local",
            name="Alpha Fast Surrogate Pareto",
            mode="surrogate_guided",
            algorithm="parego_pareto",
            surrogate_model_id=surrogate["id"],
            project_id="proj-a",
            design_variables=[
                {"name": "inlet_velocity", "min": 0.5, "max": 3.5, "unit": "m/s"},
                {"name": "hydraulic_diameter", "min": 0.025, "max": 0.09, "unit": "m"},
            ],
            objectives=[
                {"metric": "pressure_drop", "direction": "minimize"},
                {"metric": "nusselt_number", "direction": "maximize"},
            ],
            max_trials=12,
        )
        completed = self.opt_service.run_surrogate_guided_study(
            workspace_id="ws-alpha",
            study_id=study["id"],
            seed=11,
        )
        self.assertEqual(completed["status"], "COMPLETED")
        self.assertEqual(completed["completed_trials"], 12)
        self.assertIsNotNone(completed["best_trial_id"])
        for tr in completed["trials"]:
            self.assertEqual(tr["evaluation_source"], "surrogate_model")
            self.assertFalse(tr["verified_by_docker"])

        # Strict Multi-Tenant Isolation: Workspace B gets empty list & 404 on every endpoint
        self.assertEqual(self.opt_service.list_studies("ws-beta"), [])
        with self.assertRaises(OptimizationError) as ctx_get:
            self.opt_service.get_study("ws-beta", study["id"])
        self.assertEqual(ctx_get.exception.status_code, 404)

        with self.assertRaises(OptimizationError) as ctx_del:
            self.opt_service.delete_study("ws-beta", study["id"])
        self.assertEqual(ctx_del.exception.status_code, 404)

        with self.assertRaises(OptimizationError) as ctx_ver:
            self.opt_service.prepare_verify_best_trial("ws-beta", study["id"])
        self.assertEqual(ctx_ver.exception.status_code, 404)

        # Workspace A prepares & links a real Docker verification job for its winning trial
        _st, best_trial = self.opt_service.prepare_verify_best_trial("ws-alpha", study["id"])
        linked = self.opt_service.link_trial_verification_task(
            "ws-alpha",
            study["id"],
            best_trial["id"],
            "docker-verify-opt-001",
            verified=True,
        )
        self.assertEqual(linked["linked_task_id"], "docker-verify-opt-001")
        self.assertTrue(linked["verified_by_docker"])

    # 3. OpenFOAM v2406 adjointOptimisationFoam Generator, Parser & Strict Zero-Mock Gate
    def test_openfoam_adjoint_generator_parser_and_zero_mock_gate(self) -> None:
        opt_ptloss = generate_optimisation_dict(
            objective_type="PtLoss",
            manager_mode="singleRun",
            n_primal_iters=150,
            n_adjoint_iters=150,
        )
        self.assertIn("optimisationManager singleRun;", opt_ptloss)
        self.assertIn("incompressiblePrimalSolver", opt_ptloss)
        self.assertIn("incompressibleAdjointSolver", opt_ptloss)
        self.assertIn("PtLoss", opt_ptloss)
        self.assertIn("sensitivities", opt_ptloss)

        opt_drag = generate_optimisation_dict(
            objective_type="drag",
            manager_mode="steadyOptimisation",
            n_design_cycles=5,
        )
        self.assertIn("optimisationManager steadyOptimisation;", opt_drag)
        self.assertIn("nDesignCycles   5;", opt_drag)
        self.assertIn("type            force;", opt_drag)

        # Build complete case directory & verify all required OpenFOAM v2406 files exist
        case_dir = pathlib.Path(self._tmpdir.name) / "adjoint_case"
        build_openfoam_adjoint_case(case_dir, {"objective_type": "PtLoss", "inlet_velocity": 0.8})
        for rel in (
            "system/optimisationDict",
            "system/blockMeshDict",
            "system/controlDict",
            "system/fvSchemes",
            "system/fvSolution",
            "constant/transportProperties",
            "constant/turbulenceProperties",
            "0/U",
            "0/p",
            "0/Ua",
            "0/pa",
        ):
            self.assertTrue((case_dir / rel).is_file(), f"Missing generated adjoint file: {rel}")

        # Verify objective & residual log parser
        sample_log = """
        Solving for Ux, Initial residual = 0.0012, Final residual = 0.0001
        Solving for p, Initial residual = 0.0045, Final residual = 0.0002
        Solving for Uax, Initial residual = 0.0009, Final residual = 0.00008
        Solving for pa, Initial residual = 0.0021, Final residual = 0.00015
        PtLoss = 0.4200
        PtLoss = 0.3570
        """
        parsed = parse_adjoint_log_and_objectives(case_dir, sample_log)
        self.assertAlmostEqual(parsed["initial_objective"], 0.42, places=5)
        self.assertAlmostEqual(parsed["final_objective"], 0.357, places=5)
        self.assertAlmostEqual(parsed["improvement_pct"], 15.0, places=2)
        self.assertEqual(parsed["cycle_count"], 2)
        self.assertIn("p", parsed["primal_final_residuals"])
        self.assertIn("pa", parsed["adjoint_final_residuals"])

        # Probe capability structure
        cap = probe_adjoint_capability()
        self.assertIn("openfoam_adjoint_optimisation", cap)
        self.assertIn("adjoint_optimisation_ready", cap)
        self.assertIsInstance(cap["adjoint_optimisation_ready"], bool)

        # Strict Zero-Mock Gate: when binary is unavailable, MUST raise AdjointSolverError(503)
        with patch(
            "backend.adjoint_optimizer.probe_adjoint_capability",
            return_value={
                "openfoam_adjoint_optimisation": {"available": False, "path": None, "version": None},
                "adjoint_optimisation_ready": False,
            },
        ):
            with self.assertRaises(AdjointSolverError) as ctx_unavail:
                run_openfoam_adjoint_optimization({"objective_type": "PtLoss"})
            self.assertEqual(ctx_unavail.exception.status_code, 503)
            self.assertEqual(ctx_unavail.exception.code, "ADJOINT_SOLVER_UNAVAILABLE")

    # 4. Express Proxy, FastAPI Routes, Celery Tasks & Frontend Lazy-Loading Invariants
    def test_proxy_routes_celery_tasks_and_lazy_loading_invariants(self) -> None:
        server_ts_path = ROOT / "server.ts"
        if server_ts_path.exists():
            server_ts = server_ts_path.read_text(encoding="utf-8")
            self.assertIn("'/api/optimization'", server_ts, "server.ts must proxy /api/optimization")

        main_py = (ROOT / "main.py").read_text(encoding="utf-8")
        for route in (
            '@app.get("/api/optimization/studies")',
            '@app.post("/api/optimization/studies")',
            '@app.post("/api/optimization/adjoint")',
            '@app.get("/api/optimization/studies/{study_id}")',
            '@app.post("/api/optimization/studies/{study_id}/verify-best")',
            '@app.delete("/api/optimization/studies/{study_id}")',
        ):
            self.assertIn(route, main_py, f"Missing FastAPI route: {route}")
        self.assertIn('"adjoint_optimisation_ready"', main_py)

        dispatcher_py = (ROOT / "universal_dispatcher.py").read_text(encoding="utf-8")
        self.assertIn('name="universal_dispatcher.run_optimization_study_task"', dispatcher_py)
        self.assertIn('name="universal_dispatcher.run_adjoint_optimization_task"', dispatcher_py)
        self.assertIn("probe_adjoint_capability", dispatcher_py)

        app_tsx_path = ROOT / "src" / "App.tsx"
        if not app_tsx_path.exists():
            self.skipTest("Frontend src/ not present in backend container")
        app_tsx = app_tsx_path.read_text(encoding="utf-8")
        self.assertIn("const OptimizationTab = React.lazy(", app_tsx, "OptimizationTab must be lazy-loaded")
        self.assertNotIn("from './components/OptimizationTab'", app_tsx, "OptimizationTab must NOT be statically imported")
        self.assertIn("<OptimizationTab", app_tsx)
        self.assertLess(len(app_tsx.splitlines()), 1600, "src/App.tsx must remain under 1600 lines")


if __name__ == "__main__":
    unittest.main()
