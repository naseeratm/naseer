"""
Directive 10 Automated Verification Suite:
Hybrid Physics-AI Surrogate Engine (Exact Gaussian Process / Kriging with UQ,
2D Response Surfaces, Multi-Tenant Isolation, Zero-Mock Gate, Closed-Loop Docker
Verification & Active Learning, and Proxy/Lazy-Load Invariants).
"""

from __future__ import annotations

import os
import pathlib
import tempfile
import unittest
from typing import Dict, List

from backend.physics_ai_surrogate import (
    GaussianProcessSurrogate,
    PhysicsAISurrogateService,
    SurrogateError,
    extract_training_candidates_from_jobs,
)
from cae_repository import JobRepository


ROOT = pathlib.Path(__file__).resolve().parent


def _seed_nonlinear_cfd_jobs(
    repo: JobRepository,
    workspace_id: str,
    project_id: str,
    count: int = 12,
    prefix: str = "job-cfd",
) -> List[str]:
    """
    Seed deterministic completed solver jobs following smooth coupled nonlinear
    physical relations:
      pressure_drop = c1 * (v^2) / D
      nusselt_number = c2 * (v^0.8) * (1.0 + 0.15 * D)
    """
    c1 = 18.5
    c2 = 42.0
    # Well-spread 2D Latin-style grid over inlet_velocity in [0.5, 4.0] and hydraulic_diameter in [0.02, 0.10]
    points = [
        (0.50, 0.020),
        (1.05, 0.045),
        (1.60, 0.075),
        (2.15, 0.030),
        (2.70, 0.090),
        (3.25, 0.055),
        (3.80, 0.085),
        (0.80, 0.095),
        (1.35, 0.025),
        (2.40, 0.065),
        (3.00, 0.035),
        (4.00, 0.100),
    ][:count]

    task_ids: List[str] = []
    for idx, (vel, diam) in enumerate(points):
        tid = f"{prefix}-{idx:02d}"
        dp = c1 * (vel ** 2) / diam
        nu = c2 * (vel ** 0.8) * (1.0 + 0.15 * diam)
        repo.create(
            tid,
            {
                "workspace_id": workspace_id,
                "project_id": project_id,
                "physics_type": "cfd_steady",
                "inlet_velocity": vel,
                "hydraulic_diameter": diam,
                "ambient_temp": 300.0,
                "status": "COMPLETED",
                "progress": 100,
                "result": {
                    "status": "COMPLETED",
                    "pressure_drop": round(dp, 6),
                    "nusselt_number": round(nu, 6),
                    "max_velocity": round(vel * 1.48, 6),
                },
            },
        )
        task_ids.append(tid)
    return task_ids


class TestDirective10PhysicsAISurrogate(unittest.TestCase):
    def setUp(self) -> None:
        self._tmpdir = tempfile.TemporaryDirectory()
        self.db_path = os.path.join(self._tmpdir.name, "directive10_test.sqlite3")
        self.repo = JobRepository(database_url=f"sqlite:///{self.db_path}")
        self.service = PhysicsAISurrogateService(
            self.repo.engine,
            job_repository=self.repo,
            sqlite_path=self.db_path,
        )

    def tearDown(self) -> None:
        if getattr(self, 'repo', None) is not None and getattr(self.repo, 'engine', None) is not None:
            self.repo.engine.dispose()
        self._tmpdir.cleanup()

    # 1. Exact GP Math & UQ (Matérn 5/2 and RBF + 2D Response Surface + Extrapolation)
    def test_exact_gp_math_uq_matern52_and_rbf(self) -> None:
        c1 = 18.5
        c2 = 42.0
        design_pts = [
            [0.50, 0.020],
            [1.05, 0.045],
            [1.60, 0.075],
            [2.15, 0.030],
            [2.70, 0.090],
            [3.25, 0.055],
            [3.80, 0.085],
            [0.80, 0.095],
            [1.35, 0.025],
            [2.40, 0.065],
            [3.00, 0.035],
            [4.00, 0.100],
        ]
        y_dp = [c1 * (v ** 2) / d for v, d in design_pts]
        y_nu = [c2 * (v ** 0.8) * (1.0 + 0.15 * d) for v, d in design_pts]

        for kernel in ("matern52", "rbf"):
            gp = GaussianProcessSurrogate.fit(
                design_pts,
                {"pressure_drop": y_dp, "nusselt_number": y_nu},
                feature_names=["inlet_velocity", "hydraulic_diameter"],
                kernel=kernel,
            )

            # Analytical LOOCV trust metrics must be genuinely accurate on smooth physics
            metrics = gp.metrics_summary()
            self.assertGreater(
                metrics["pressure_drop"]["loocv_r2"],
                0.95,
                f"{kernel} pressure_drop LOOCV R² too low: {metrics['pressure_drop']}",
            )
            self.assertGreater(
                metrics["nusselt_number"]["loocv_r2"],
                0.95,
                f"{kernel} nusselt_number LOOCV R² too low: {metrics['nusselt_number']}",
            )
            self.assertGreaterEqual(metrics["pressure_drop"]["calibration_coverage_95"], 0.5)
            self.assertLessEqual(metrics["pressure_drop"]["calibration_coverage_95"], 1.0)

            # Exact interpolation at training point: very low std, tight mean match
            pred_train = gp.predict({"inlet_velocity": 2.40, "hydraulic_diameter": 0.065})
            self.assertTrue(pred_train["in_domain"])
            self.assertEqual(pred_train["extrapolation_ratio"], 0.0)
            self.assertIsNone(pred_train["extrapolation_warning"])
            true_nu_train = c2 * (2.40 ** 0.8) * (1.0 + 0.15 * 0.065)
            self.assertAlmostEqual(pred_train["predictions"]["nusselt_number"]["mean"], true_nu_train, delta=1.5)

            # Interior point between training samples must exhibit higher predictive uncertainty
            pred_mid = gp.predict({"inlet_velocity": 1.90, "hydraulic_diameter": 0.058})
            self.assertTrue(pred_mid["in_domain"])
            self.assertGreater(
                pred_mid["predictions"]["pressure_drop"]["std"],
                pred_train["predictions"]["pressure_drop"]["std"],
                f"{kernel}: interior point std should exceed training point std",
            )
            self.assertGreater(
                pred_mid["predictions"]["nusselt_number"]["std"],
                pred_train["predictions"]["nusselt_number"]["std"],
            )

            # Extrapolation outside verified training bounding box MUST trigger warning
            pred_extrap = gp.predict({"inlet_velocity": 6.5, "hydraulic_diameter": 0.18})
            self.assertFalse(pred_extrap["in_domain"])
            self.assertGreater(pred_extrap["extrapolation_ratio"], 0.0)
            self.assertIsNotNone(pred_extrap["extrapolation_warning"])
            self.assertIn("outside", pred_extrap["extrapolation_warning"].lower())

            # 2D Response Surface must return exact 25x25 mean and std grids + real training overlay
            surf = gp.compute_response_surface(
                x_param="inlet_velocity",
                y_param="hydraulic_diameter",
                fixed_params={},
                target_name="pressure_drop",
                grid_size=25,
            )
            self.assertEqual(len(surf["x_values"]), 25)
            self.assertEqual(len(surf["y_values"]), 25)
            self.assertEqual(len(surf["mean_grid"]), 25)
            self.assertEqual(len(surf["mean_grid"][0]), 25)
            self.assertEqual(len(surf["std_grid"]), 25)
            self.assertEqual(len(surf["std_grid"][0]), 25)
            self.assertEqual(len(surf["training_points_2d"]), 12)
            self.assertGreater(surf["max_mean"], surf["min_mean"])
            self.assertGreaterEqual(surf["max_std"], 0.0)

    # 2. Strict Zero-Mock Gate (< 4 real runs -> 422; unverified/uncompleted task_id -> 422)
    def test_strict_zero_mock_gate(self) -> None:
        # Only 3 completed jobs -> MUST reject with HTTP 422 INSUFFICIENT_REAL_TRAINING_DATA
        three_ids = _seed_nonlinear_cfd_jobs(self.repo, "ws-zero", "proj-1", count=3, prefix="job-small")
        with self.assertRaises(SurrogateError) as ctx_few:
            self.service.train_model(
                workspace_id="ws-zero",
                actor_email="eng@naseer.local",
                name="Too Few Samples Model",
                input_features=["inlet_velocity", "hydraulic_diameter"],
                target_metrics=["pressure_drop"],
                job_ids=three_ids,
            )
        self.assertEqual(ctx_few.exception.status_code, 422)
        self.assertEqual(ctx_few.exception.code, "INSUFFICIENT_REAL_TRAINING_DATA")

        # Add a 4th job that is still RUNNING (not COMPLETED) -> MUST reject!
        self.repo.create(
            "job-running-04",
            {
                "workspace_id": "ws-zero",
                "project_id": "proj-1",
                "physics_type": "cfd_steady",
                "inlet_velocity": 3.0,
                "hydraulic_diameter": 0.06,
                "status": "RUNNING",
                "result": {"pressure_drop": 2775.0},
            },
        )
        with self.assertRaises(SurrogateError) as ctx_running:
            self.service.train_model(
                workspace_id="ws-zero",
                actor_email="eng@naseer.local",
                name="Uncompleted Run Attempt",
                input_features=["inlet_velocity", "hydraulic_diameter"],
                target_metrics=["pressure_drop"],
                job_ids=[*three_ids, "job-running-04"],
            )
        self.assertEqual(ctx_running.exception.status_code, 422)
        self.assertEqual(ctx_running.exception.code, "UNCOMPLETED_TRAINING_TASK")

        # Fabricated non-existent task_id -> MUST reject with HTTP 422!
        with self.assertRaises(SurrogateError) as ctx_fake:
            self.service.train_model(
                workspace_id="ws-zero",
                actor_email="eng@naseer.local",
                name="Fabricated Task Attempt",
                input_features=["inlet_velocity", "hydraulic_diameter"],
                target_metrics=["pressure_drop"],
                job_ids=[*three_ids, "fake-nonexistent-task-999"],
            )
        self.assertEqual(ctx_fake.exception.status_code, 422)
        self.assertEqual(ctx_fake.exception.code, "UNVERIFIED_TRAINING_TASK")

        # Verify extract_training_candidates_from_jobs excludes non-COMPLETED jobs
        cands = extract_training_candidates_from_jobs(self.repo, "ws-zero", project_id="proj-1")
        self.assertEqual(cands["completed_job_count"], 3)
        self.assertFalse(cands["ready_to_train"])
        self.assertEqual(len(cands["candidates"]), 3)
        self.assertNotIn("job-running-04", [c["task_id"] for c in cands["candidates"]])

    # 3. Strict Multi-Tenant Isolation (Workspace B cannot access Workspace A's model)
    def test_strict_multi_tenant_workspace_isolation(self) -> None:
        ws_a_jobs = _seed_nonlinear_cfd_jobs(self.repo, "ws-alpha", "proj-a", count=8, prefix="alpha-job")
        model = self.service.train_model(
            workspace_id="ws-alpha",
            actor_email="alice@alpha.local",
            name="Alpha Confidential Duct Surrogate",
            input_features=["inlet_velocity", "hydraulic_diameter"],
            target_metrics=["pressure_drop", "nusselt_number"],
            kernel="matern52",
            job_ids=ws_a_jobs,
            project_id="proj-a",
        )
        model_id = model["id"]

        # Workspace B sees empty model list & empty candidate list
        self.assertEqual(self.service.list_models("ws-beta"), [])
        self.assertEqual(self.service.list_candidates("ws-beta")["completed_job_count"], 0)

        # Workspace B cannot inspect Workspace A's model -> 404
        with self.assertRaises(SurrogateError) as ctx_get:
            self.service.get_model("ws-beta", model_id)
        self.assertEqual(ctx_get.exception.status_code, 404)

        # Workspace B cannot predict on Workspace A's model -> 404
        with self.assertRaises(SurrogateError) as ctx_pred:
            self.service.predict("ws-beta", model_id, {"inlet_velocity": 2.0, "hydraulic_diameter": 0.05})
        self.assertEqual(ctx_pred.exception.status_code, 404)

        # Workspace B cannot compute response surface -> 404
        with self.assertRaises(SurrogateError) as ctx_surf:
            self.service.response_surface(
                "ws-beta",
                model_id,
                x_param="inlet_velocity",
                y_param="hydraulic_diameter",
                target_metric="pressure_drop",
                fixed_params={},
                grid_size=15,
            )
        self.assertEqual(ctx_surf.exception.status_code, 404)

        # Workspace B cannot create verification on Workspace A's model -> 404
        with self.assertRaises(SurrogateError) as ctx_ver:
            self.service.create_verification(
                workspace_id="ws-beta",
                model_id=model_id,
                task_id="beta-verify-01",
                query_parameters={"inlet_velocity": 2.0, "hydraulic_diameter": 0.05},
                predicted={},
            )
        self.assertEqual(ctx_ver.exception.status_code, 404)

        # Workspace B cannot delete Workspace A's model -> 404
        with self.assertRaises(SurrogateError) as ctx_del:
            self.service.delete_model("ws-beta", model_id)
        self.assertEqual(ctx_del.exception.status_code, 404)

        # Workspace B cannot train using Workspace A's task IDs -> 422 UNVERIFIED_TRAINING_JOB
        with self.assertRaises(SurrogateError) as ctx_steal:
            self.service.train_model(
                workspace_id="ws-beta",
                actor_email="bob@beta.local",
                name="Cross-Tenant Theft Attempt",
                input_features=["inlet_velocity", "hydraulic_diameter"],
                target_metrics=["pressure_drop"],
                job_ids=ws_a_jobs,
            )
        self.assertEqual(ctx_steal.exception.status_code, 422)

        # Model in Workspace A remains intact
        still_there = self.service.get_model("ws-alpha", model_id)
        self.assertEqual(still_there["id"], model_id)
        self.assertEqual(still_there["sample_count"], 8)

    # 4. Closed-Loop Docker Verification & Active Learning Retraining
    def test_closed_loop_verification_and_active_learning_augment(self) -> None:
        ws_id = "ws-active"
        job_ids = _seed_nonlinear_cfd_jobs(self.repo, ws_id, "proj-al", count=10, prefix="al-job")
        model = self.service.train_model(
            workspace_id=ws_id,
            actor_email="lead@naseer.local",
            name="Active Learning Heat Exchanger Surrogate",
            input_features=["inlet_velocity", "hydraulic_diameter"],
            target_metrics=["pressure_drop", "nusselt_number"],
            kernel="matern52",
            job_ids=job_ids,
            project_id="proj-al",
        )
        model_id = model["id"]
        initial_sha = model["sha256"]
        self.assertEqual(model["sample_count"], 10)

        # Dispatch a live verification point
        query_params = {"inlet_velocity": 2.0, "hydraulic_diameter": 0.05}
        prediction = self.service.predict(ws_id, model_id, query_params)
        verify_task_id = "docker-verify-live-001"
        self.repo.create(
            verify_task_id,
            {
                "workspace_id": ws_id,
                "project_id": "proj-al",
                "physics_type": "cfd_steady",
                "inlet_velocity": 2.0,
                "hydraulic_diameter": 0.05,
                "status": "QUEUED",
                "progress": 0,
            },
        )
        verif = self.service.create_verification(
            workspace_id=ws_id,
            model_id=model_id,
            task_id=verify_task_id,
            query_parameters=query_params,
            predicted=prediction["predictions"],
        )
        self.assertEqual(verif["status"], "PENDING")

        # Complete the linked real Docker job in JobRepository
        actual_dp = 18.5 * (2.0 ** 2) / 0.05
        actual_nu = 42.0 * (2.0 ** 0.8) * (1.0 + 0.15 * 0.05)
        self.repo.update(
            verify_task_id,
            status="COMPLETED",
            progress=100.0,
            result={
                "status": "COMPLETED",
                "pressure_drop": round(actual_dp, 6),
                "nusselt_number": round(actual_nu, 6),
            },
        )

        # Poll get_verification -> transitions to VERIFIED with exact comparison metrics
        checked = self.service.get_verification(ws_id, model_id, verif["id"])
        self.assertEqual(checked["status"], "VERIFIED")
        self.assertIsNotNone(checked["actual"])
        self.assertIsNotNone(checked["comparison"])
        for tgt in ("pressure_drop", "nusselt_number"):
            comp = checked["comparison"][tgt]
            self.assertIn("abs_error", comp)
            self.assertIn("rel_error_pct", comp)
            self.assertIn("within_95_ci", comp)
            self.assertGreaterEqual(comp["abs_error"], 0.0)
            self.assertIsInstance(comp["within_95_ci"], bool)

        # Closed-loop Active Learning: augment model with verified Docker run
        augmented = self.service.augment_model_with_verification(
            workspace_id=ws_id,
            model_id=model_id,
            verification_id=verif["id"],
        )
        updated_model = augmented["model"]
        self.assertEqual(updated_model["sample_count"], 11)
        self.assertNotEqual(updated_model["sha256"], initial_sha)
        self.assertIn(verify_task_id, updated_model["training_task_ids"])
        self.assertTrue(augmented["verification"]["augmented_into_model"])

        # Repeating augment on an already-augmented verification is idempotent (no duplicate point added)
        repeat = self.service.augment_model_with_verification(
            workspace_id=ws_id,
            model_id=model_id,
            verification_id=verif["id"],
        )
        self.assertTrue(repeat.get("already_augmented"))
        self.assertEqual(repeat["model"]["sample_count"], 11)
        self.assertEqual(repeat["model"]["sha256"], updated_model["sha256"])

    # 5. Express Proxy, FastAPI Routes & Frontend Lazy-Loading Invariants
    def test_proxy_routes_and_frontend_lazy_loading_invariants(self) -> None:
        server_ts_path = ROOT / "server.ts"
        if server_ts_path.exists():
            server_ts = server_ts_path.read_text(encoding="utf-8")
            self.assertIn("'/api/surrogate'", server_ts, "server.ts must proxy /api/surrogate to FastAPI")

        main_py = (ROOT / "main.py").read_text(encoding="utf-8")
        required_routes = [
            '@app.get("/api/surrogate/candidates")',
            '@app.get("/api/surrogate/models")',
            '@app.post("/api/surrogate/train")',
            '@app.get("/api/surrogate/models/{model_id}")',
            '@app.delete("/api/surrogate/models/{model_id}")',
            '@app.post("/api/surrogate/models/{model_id}/predict")',
            '@app.post("/api/surrogate/models/{model_id}/response-surface")',
            '@app.post("/api/surrogate/models/{model_id}/verify-point")',
            '@app.get("/api/surrogate/models/{model_id}/verifications/{verification_id}")',
            '@app.post("/api/surrogate/models/{model_id}/verifications/{verification_id}/augment")',
        ]
        for route in required_routes:
            self.assertIn(route, main_py, f"Missing FastAPI route: {route}")
        self.assertIn("status.HTTP_202_ACCEPTED", main_py)

        app_tsx_path = ROOT / "src" / "App.tsx"
        if not app_tsx_path.exists():
            self.skipTest("Frontend src/ not present in backend container")
        app_tsx = app_tsx_path.read_text(encoding="utf-8")
        self.assertIn("const PhysicsAiTab = React.lazy(", app_tsx, "PhysicsAiTab must be lazy-loaded")
        self.assertNotIn("from './components/PhysicsAiTab'", app_tsx, "PhysicsAiTab must NOT be statically imported")
        self.assertIn("<Suspense", app_tsx)
        self.assertIn("<ErrorBoundary", app_tsx)
        self.assertIn("<PhysicsAiTab", app_tsx)
        self.assertLess(len(app_tsx.splitlines()), 1600, "src/App.tsx must remain under 1600 lines")

    # 6. Real Mesh Quality Inputs (Skewness / Orthogonal Quality), ARD Sensitivity & Mesh Quality Gate
    def test_mesh_quality_sensitivity_features_and_quality_gate(self) -> None:
        ws_id = "ws-mesh-sens"
        # Seed 6 real completed runs with varying mesh_quality metrics + 1 bad-mesh run (skewness 0.94)
        runs = [
            ("mq-01", 1.0, 0.25, 0.82, 45000),
            ("mq-02", 1.5, 0.35, 0.74, 38000),
            ("mq-03", 2.0, 0.45, 0.65, 30000),
            ("mq-04", 2.5, 0.55, 0.58, 24000),
            ("mq-05", 3.0, 0.62, 0.50, 20000),
            ("mq-06", 3.5, 0.72, 0.42, 16000),
            ("mq-bad-07", 2.2, 0.94, 0.11, 8500),  # Poor mesh -> excluded by Quality Gate
        ]
        for tid, vel, skew, ortho, cells in runs:
            # Physical response with slight discretization bias from high skewness
            dp = 24.0 * (vel ** 2) * (1.0 + 0.12 * skew)
            self.repo.create(
                tid,
                {
                    "workspace_id": ws_id,
                    "project_id": "proj-mq",
                    "physics_type": "cfd_steady",
                    "inlet_velocity": vel,
                    "status": "COMPLETED",
                    "progress": 100,
                    "result": {
                        "status": "COMPLETED",
                        "pressure_drop": round(dp, 4),
                        "mesh_quality": {
                            "max_skewness": skew,
                            "min_orthogonal_quality": ortho,
                            "elements_count": cells,
                            "avg_quality": 0.78,  # constant across runs -> has_variance must be False!
                        },
                    },
                },
            )

        cands = extract_training_candidates_from_jobs(self.repo, ws_id, project_id="proj-mq")
        self.assertEqual(cands["completed_job_count"], 7)
        feat_map = {f["name"]: f for f in cands["available_features"]}
        self.assertEqual(feat_map["inlet_velocity"]["category"], "physics")
        self.assertTrue(feat_map["inlet_velocity"]["has_variance"])
        self.assertEqual(feat_map["mesh_max_skewness"]["category"], "mesh_quality")
        self.assertTrue(feat_map["mesh_max_skewness"]["has_variance"])
        self.assertEqual(feat_map["mesh_min_orthogonal_quality"]["category"], "mesh_quality")
        self.assertTrue(feat_map["mesh_min_orthogonal_quality"]["has_variance"])
        self.assertEqual(feat_map["mesh_avg_quality"]["category"], "mesh_quality")
        self.assertFalse(feat_map["mesh_avg_quality"]["has_variance"])

        # Train with both physical velocity + real mesh_max_skewness AND Mesh Quality Gate (skew <= 0.85, ortho >= 0.20)
        model = self.service.train_model(
            workspace_id=ws_id,
            actor_email="cfd@naseer.local",
            name="Mesh Sensitivity & Quality Gated GP",
            input_features=["inlet_velocity", "mesh_max_skewness"],
            target_metrics=["pressure_drop"],
            kernel="matern52",
            project_id="proj-mq",
            max_skewness_limit=0.85,
            min_orthogonal_quality_limit=0.20,
        )
        self.assertEqual(model["sample_count"], 6)
        self.assertNotIn("mq-bad-07", model["training_task_ids"])
        self.assertEqual(len(model["excluded_by_quality_gate"]), 1)
        self.assertEqual(model["excluded_by_quality_gate"][0]["task_id"], "mq-bad-07")

        # Verify ARD sensitivity is populated and sums to ~1.0 across features
        ard = model["metrics"]["pressure_drop"]["ard_sensitivity"]
        self.assertIn("inlet_velocity", ard)
        self.assertIn("mesh_max_skewness", ard)
        self.assertAlmostEqual(ard["inlet_velocity"] + ard["mesh_max_skewness"], 1.0, delta=0.01)

        # Overly strict gate dropping below 4 real runs MUST trigger Zero-Mock HTTP 422!
        with self.assertRaises(SurrogateError) as ctx_strict:
            self.service.train_model(
                workspace_id=ws_id,
                actor_email="cfd@naseer.local",
                name="Too Strict Gate",
                input_features=["inlet_velocity", "mesh_max_skewness"],
                target_metrics=["pressure_drop"],
                project_id="proj-mq",
                max_skewness_limit=0.40,
            )
        self.assertEqual(ctx_strict.exception.status_code, 422)
        self.assertEqual(ctx_strict.exception.code, "INSUFFICIENT_REAL_TRAINING_DATA")


if __name__ == "__main__":
    unittest.main()
