"""Phase 2 Heavy Load Engineering — Tiered Queues & Pre-Flight Gatekeeper Verification Suite."""

from __future__ import annotations

import contextlib
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

import yaml

from backend.enterprise_saas_store import EnterpriseSaaSStore
from backend.preflight_gatekeeper import (
    QUEUE_FAST,
    QUEUE_HEAVY,
    QUEUE_STANDARD,
    PreflightRejectionError,
    enforce_preflight,
    evaluate_preflight,
)
from cae_repository import JobRepository
from enterprise_security import EnterpriseSecurityService
import universal_dispatcher

try:
    from fastapi.testclient import TestClient
    import main as main_app_module

    HAS_TESTCLIENT = True
except Exception:
    TestClient = None
    main_app_module = None
    HAS_TESTCLIENT = False

ROOT = Path(__file__).resolve().parent


class TestPhase2HeavyLoadQueues(unittest.TestCase):
    def test_01_preflight_tier_classification_and_oom_rejection(self) -> None:
        fast = evaluate_preflight(
            {"simulation_type": "Thermal_Steady", "width_x": 1.0, "height_y": 0.4, "depth_z": 0.1, "mesh_size": 0.05}
        )
        self.assertTrue(fast["allowed"])
        self.assertEqual(fast["queue"], QUEUE_FAST)
        self.assertEqual(fast["tier"], "fast")

        std = evaluate_preflight(
            {"simulation_type": "CFD_Incompressible", "width_x": 1.0, "height_y": 0.4, "depth_z": 0.1, "mesh_size": 0.005}
        )
        self.assertTrue(std["allowed"])
        self.assertEqual(std["queue"], QUEUE_STANDARD)
        self.assertEqual(std["tier"], "standard")

        heavy_fsi = evaluate_preflight(
            {"simulation_type": "FSI_2Way", "width_x": 1.0, "height_y": 0.4, "depth_z": 0.1, "mesh_size": 0.02}
        )
        self.assertTrue(heavy_fsi["allowed"])
        self.assertEqual(heavy_fsi["queue"], QUEUE_HEAVY)

        heavy_sweep = evaluate_preflight(
            {"simulation_type": "Thermal_Steady", "width_x": 1.0, "height_y": 0.4, "depth_z": 0.1, "mesh_size": 0.05, "values": [1, 2, 3, 4]},
            action="parametric_sweep",
        )
        self.assertTrue(heavy_sweep["allowed"])
        self.assertEqual(heavy_sweep["queue"], QUEUE_HEAVY)

        with self.assertRaises(PreflightRejectionError) as cell_exc:
            enforce_preflight(
                {"simulation_type": "CFD_Incompressible", "width_x": 1.0, "height_y": 0.4, "depth_z": 0.1, "mesh_size": 0.001}
            )
        self.assertEqual(cell_exc.exception.status_code, 422)
        self.assertEqual(cell_exc.exception.code, "PREFLIGHT_CELL_LIMIT_EXCEEDED")
        self.assertIsNotNone(cell_exc.exception.report.get("suggested_min_mesh_size"))

        with patch.dict(os.environ, {"NASEER_MAX_PREFLIGHT_CELLS": "5000000", "NASEER_MAX_PREFLIGHT_RAM_MB": "500"}):
            with self.assertRaises(PreflightRejectionError) as mem_exc:
                enforce_preflight(
                    {"simulation_type": "CFD_Incompressible", "width_x": 1.0, "height_y": 0.4, "depth_z": 0.1, "mesh_size": 0.005}
                )
            self.assertEqual(mem_exc.exception.status_code, 507)
            self.assertEqual(mem_exc.exception.code, "PREFLIGHT_MEMORY_LIMIT_EXCEEDED")

    def test_02_celery_app_tiered_task_routes_registered(self) -> None:
        routes = universal_dispatcher.celery_app.conf.task_routes
        self.assertEqual(universal_dispatcher.celery_app.conf.task_default_queue, QUEUE_STANDARD)
        self.assertEqual(routes["universal_dispatcher.sample_telemetry"]["queue"], QUEUE_FAST)
        self.assertEqual(routes["universal_dispatcher.preview_cad"]["queue"], QUEUE_FAST)
        self.assertEqual(routes["universal_dispatcher.post_volume_slice_binary"]["queue"], QUEUE_FAST)
        self.assertEqual(routes["universal_dispatcher.run_vv_suite_task"]["queue"], QUEUE_HEAVY)
        self.assertEqual(routes["universal_dispatcher.run_optimization_study_task"]["queue"], QUEUE_HEAVY)
        self.assertEqual(routes["universal_dispatcher.run_adjoint_optimization_task"]["queue"], QUEUE_HEAVY)

    def test_03_api_preflight_endpoint_and_tiered_dispatch(self) -> None:
        if not (HAS_TESTCLIENT and main_app_module is not None):
            self.skipTest("FastAPI TestClient not available")

        with tempfile.TemporaryDirectory() as tmpdir, contextlib.ExitStack() as es:
            db_path = Path(tmpdir) / "phase2_queues.db"
            repo = JobRepository(f"sqlite:///{db_path.as_posix()}")
            es.callback(repo.engine.dispose)
            sec = EnterpriseSecurityService(repo.engine)
            saas = EnterpriseSaaSStore(repo.engine)
            _, tok = sec.bootstrap_admin(
                email="admin@phase2.io",
                full_name="Phase2 Admin",
                password="StrongPass!Phase2",
                workspace_name="Phase2WS",
            )
            mock_celery = MagicMock()
            headers = {"Authorization": f"Bearer {tok}"}

            with (
                patch.object(main_app_module, "job_repository", repo),
                patch.object(main_app_module, "security_service", sec),
                patch.object(main_app_module, "saas_store", saas),
                patch.object(main_app_module, "celery_app", mock_celery),
                patch.dict(os.environ, {"NASEER_RATE_LIMIT_ENABLED": "0", "NASEER_AUTH_MODE": "enforced"}),
            ):
                client = TestClient(main_app_module.app)

                self.assertEqual(client.post("/api/preflight-estimate", json={"mesh_size": 0.05}).status_code, 401)
                r_est = client.post(
                    "/api/preflight-estimate",
                    json={"simulation_type": "FSI_2Way", "width_x": 1.0, "height_y": 0.4, "depth_z": 0.1, "mesh_size": 0.02},
                    headers=headers,
                )
                self.assertEqual(r_est.status_code, 200)
                self.assertEqual(r_est.json()["preflight"]["queue"], QUEUE_HEAVY)

                r_fast = client.post(
                    "/api/run-simulation",
                    json={"simulation_type": "Thermal_Steady", "execution_mode": "celery", "mesh_size": 0.05},
                    headers=headers,
                )
                self.assertEqual(r_fast.status_code, 202, r_fast.text)
                self.assertEqual(mock_celery.send_task.call_args.kwargs.get("queue"), QUEUE_FAST)

                mock_celery.send_task.reset_mock()
                r_hvy = client.post(
                    "/api/run-simulation",
                    json={
                        "simulation_type": "FSI_2Way",
                        "execution_mode": "celery",
                        "mesh_size": 0.02,
                        "fluid_density": 998.0,
                        "dynamic_viscosity": 0.001,
                    },
                    headers=headers,
                )
                self.assertEqual(r_hvy.status_code, 202, r_hvy.text)
                self.assertEqual(mock_celery.send_task.call_args.kwargs.get("queue"), QUEUE_HEAVY)

                mock_celery.send_task.reset_mock()
                r_rej = client.post(
                    "/api/run-simulation",
                    json={"simulation_type": "Thermal_Steady", "execution_mode": "celery", "mesh_size": 0.001},
                    headers=headers,
                )
                self.assertEqual(r_rej.status_code, 422)
                self.assertEqual(r_rej.json().get("code"), "PREFLIGHT_CELL_LIMIT_EXCEEDED")
                mock_celery.send_task.assert_not_called()

                mock_celery.send_task.reset_mock()
                r_sw = client.post(
                    "/api/parametric-sweep",
                    json={
                        "simulation_type": "Thermal_Steady",
                        "sweep_parameter": "temperature",
                        "values": [300.0, 320.0, 340.0, 360.0],
                        "mesh_size": 0.05,
                    },
                    headers=headers,
                )
                self.assertEqual(r_sw.status_code, 202, r_sw.text)
                self.assertEqual(mock_celery.send_task.call_count, 4)
                for call in mock_celery.send_task.call_args_list:
                    self.assertEqual(call.kwargs.get("queue"), QUEUE_HEAVY)

    def test_04_production_compose_has_isolated_hardened_worker_pools(self) -> None:
        compose = yaml.safe_load((ROOT / "docker-compose.production.yml").read_text(encoding="utf-8"))
        services = compose["services"]
        for svc_name, expected_q in (
            ("worker-fast", "queue_fast"),
            ("worker", "queue_standard,celery"),
            ("worker-heavy", "queue_heavy"),
        ):
            self.assertIn(svc_name, services)
            svc = services[svc_name]
            self.assertNotIn("container_name", svc)
            cmd_str = " ".join(svc.get("command") or [])
            self.assertIn(expected_q, cmd_str)
            self.assertIn("no-new-privileges:true", svc.get("security_opt") or [])
            self.assertIn("ALL", svc.get("cap_drop") or [])
            self.assertIn("naseer_internal", svc.get("networks") or [])

        dw = (ROOT / "Dockerfile.worker").read_text(encoding="utf-8")
        self.assertIn("queue_fast,queue_standard,queue_heavy,celery", dw)


    def test_05_queue_depth_telemetry_and_backpressure_503(self) -> None:
        from backend.preflight_gatekeeper import QueueBackpressureError, enforce_queue_backpressure, read_redis_queue_depths

        class _FakeRedis:
            def __init__(self, lengths): self._lengths = dict(lengths)
            def ping(self): return True
            def scan_iter(self, match="*"): return iter(())
            def llen(self, name): return int(self._lengths.get(name, 0))
            def close(self): pass

        fake_r = _FakeRedis({QUEUE_FAST: 2, QUEUE_STANDARD: 5, QUEUE_HEAVY: 16})
        snap = read_redis_queue_depths(fake_r)
        self.assertTrue(snap["available"])
        self.assertEqual(snap["depths"][QUEUE_HEAVY], 16)
        self.assertTrue(snap["saturated"][QUEUE_HEAVY])
        self.assertFalse(snap["saturated"][QUEUE_FAST])
        self.assertEqual(snap["total_queued"], 23)

        with self.assertRaises(QueueBackpressureError) as bp_exc:
            enforce_queue_backpressure(QUEUE_HEAVY, fake_r)
        self.assertEqual(bp_exc.exception.status_code, 503)

        if not (HAS_TESTCLIENT and main_app_module is not None):
            self.skipTest("FastAPI TestClient not available")

        with tempfile.TemporaryDirectory() as tmpdir, contextlib.ExitStack() as es:
            repo = JobRepository(f"sqlite:///{(Path(tmpdir) / 'bp.db').as_posix()}")
            es.callback(repo.engine.dispose)
            sec = EnterpriseSecurityService(repo.engine)
            saas = EnterpriseSaaSStore(repo.engine)
            _, tok = sec.bootstrap_admin(email="admin@bp.io", full_name="BP Admin", password="StrongPass!BP99", workspace_name="BPWS")
            mock_celery = MagicMock()
            headers = {"Authorization": f"Bearer {tok}"}

            with (
                patch.object(main_app_module, "job_repository", repo),
                patch.object(main_app_module, "security_service", sec),
                patch.object(main_app_module, "saas_store", saas),
                patch.object(main_app_module, "celery_app", mock_celery),
                patch.object(main_app_module, "_get_redis_client", return_value=fake_r),
                patch.dict(os.environ, {"NASEER_RATE_LIMIT_ENABLED": "0", "NASEER_AUTH_MODE": "enforced"}),
            ):
                client = TestClient(main_app_module.app)
                self.assertEqual(client.get("/api/health").json()["queues"]["depths"][QUEUE_HEAVY], 16)
                self.assertEqual(client.get("/api/telemetry/live", headers=headers).json()["queues"]["total_queued"], 23)
                r_met = client.get("/api/metrics", headers=headers)
                self.assertIn('naseer_queue_depth{queue="queue_heavy"} 16', r_met.text)
                self.assertIn('naseer_queue_limit{queue="queue_heavy"} 16', r_met.text)

                r_sat = client.post("/api/run-simulation", json={"simulation_type": "FSI_2Way", "execution_mode": "celery", "mesh_size": 0.02, "fluid_density": 998.0, "dynamic_viscosity": 0.001}, headers=headers)
                self.assertEqual(r_sat.status_code, 503, r_sat.text)
                self.assertEqual(r_sat.json().get("code"), "QUEUE_SATURATED")
                self.assertIn("retry-after", {k.lower() for k in r_sat.headers.keys()})
                mock_celery.send_task.assert_not_called()
                self.assertEqual(len(repo.list()), 0)

                r_fast = client.post("/api/run-simulation", json={"simulation_type": "Thermal_Steady", "execution_mode": "celery", "mesh_size": 0.05}, headers=headers)
                self.assertEqual(r_fast.status_code, 202, r_fast.text)
                self.assertEqual(mock_celery.send_task.call_args.kwargs.get("queue"), QUEUE_FAST)

if __name__ == "__main__":
    unittest.main()
