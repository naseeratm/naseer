"""Directive 12 Automated Test Suite:
1. Closed-Loop Solver Diagnostics (Zero-Mock on healthy runs, accurate detection on failures)
2. Diagnostics API RBAC, Multi-Tenant Isolation & Apply-Fix Lineage
3. Sliding-Window Rate Limiter & Commercial Security Headers
4. Production Secrets & Safety Config Validator (validate_production_config)
5. Cloud Readiness Probe (/api/health/ready) & Prometheus Metrics (/api/metrics)
6. Production Deployment Stack (docker-compose.production.yml, Caddyfile, .env, Backup/Restore scripts)
"""

from __future__ import annotations
import contextlib
import shutil

import os
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from backend.rate_limiter import SlidingWindowRateLimiter, classify_rate_limit_bucket
from backend.solver_diagnostics import DiagnosticsError, diagnose_job, sanitize_parameter_patch
from cae_repository import JobRepository
from enterprise_security import EnterpriseSecurityService, ProductionConfigError, validate_production_config

try:
    import yaml  # type: ignore[import-untyped]
except ImportError:
    yaml = None

try:
    from fastapi.testclient import TestClient  # type: ignore[import-untyped]
    import main as main_app_module

    HAS_FASTAPI_TESTCLIENT = True
except Exception:
    TestClient = None  # type: ignore[assignment]
    main_app_module = None  # type: ignore[assignment]
    HAS_FASTAPI_TESTCLIENT = False

ROOT = Path(__file__).resolve().parent


class TestDirective12ProductionDiagnostics(unittest.TestCase):
    def test_01_closed_loop_solver_diagnostics_and_zero_mock_healthy_gate(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root_dir = Path(tmpdir).resolve()
            case_dir = root_dir / "case_failed_cfd"
            case_dir.mkdir(parents=True, exist_ok=True)
            (case_dir / "solver.log").write_text(
                "\n".join(
                    [
                        "Time = 0.005",
                        "Courant Number mean: 0.85 max: 4.20",
                        "smoothSolver:  Solving for Ux, Initial residual = 0.04, Final residual = 0.002, No Iterations 5",
                        "time step continuity errors : sum local = 1.4e-01, global = 9.2e-02, cumulative = 3.5e-01",
                        "--> FOAM FATAL ERROR: Floating point exception detected in pressure corrector",
                    ]
                ),
                encoding="utf-8",
            )
            (case_dir / "checkMesh.log").write_text(
                "\n".join(
                    [
                        "Checking geometry...",
                        "    Mesh non-orthogonality Max: 79.5 average: 18.2",
                        "   *Number of severely non-orthogonal (> 70 degrees) faces: 42.",
                        "    Max skewness = 4.8 OK.",
                        "Failed 1 mesh checks.",
                    ]
                ),
                encoding="utf-8",
            )

            failed_job = {
                "task_id": "job-cfd-fail-1",
                "status": "FAILED",
                "error": "FOAM FATAL ERROR: Floating point exception",
                "payload": {
                    "simulation_type": "CFD_Incompressible",
                    "mesh_size": 0.04,
                    "time_mode": "transient",
                    "time_step": 0.002,
                    "turbulence_model": "kOmegaSST",
                    "solver_iterations": 200,
                },
                "result": {
                    "case_directory": str(case_dir),
                    "courant_history": {"available": True, "max_co_peak": 4.2},
                    "mesh_quality": {
                        "verdict": "FAIL",
                        "max_non_orthogonality": 79.5,
                        "max_skewness": 4.8,
                    },
                },
            }

            diag = diagnose_job(failed_job, case_dir=case_dir, allowed_roots=[root_dir])
            self.assertTrue(diag["success"])
            self.assertEqual(diag["overall_status"], "CRITICAL")
            self.assertTrue(diag["can_apply_fix"])
            codes = {item["code"] for item in diag["issues"]}
            self.assertIn("FLOATING_POINT_DIVERGENCE", codes)
            self.assertIn("COURANT_VIOLATION", codes)
            self.assertIn("MESH_NON_ORTHOGONALITY", codes)

            # Verify verbatim evidence lines are strictly extracted from real logs
            all_evidence = " ".join(
                line for item in diag["issues"] for line in item.get("evidence_lines", [])
            )
            self.assertIn("FOAM FATAL ERROR", all_evidence)
            self.assertIn("4.2", all_evidence)
            self.assertIn("79.5", all_evidence)

            # Verify concrete consolidated remediation patch & diff
            patch_dict = diag["merged_patch"]
            self.assertLess(patch_dict["mesh_size"], 0.04)
            self.assertLess(patch_dict["time_step"], 0.002)
            self.assertTrue(patch_dict["adaptive_time_stepping"])
            self.assertEqual(patch_dict["non_orthogonal_correctors"], 2)
            self.assertTrue(any(row["field"] == "mesh_size" for row in diag["parameter_diff"]))

            # CalculiX FEA nonpositive jacobian detection
            fea_job = {
                "task_id": "job-fea-fail-1",
                "status": "FAILED",
                "error": "*ERROR in e_c3d: nonpositive jacobian determinant in element 148",
                "logs": ["*ERROR in e_c3d: nonpositive jacobian determinant in element 148"],
                "payload": {"simulation_type": "Structural_Static", "mesh_size": 0.05},
                "result": {},
            }
            fea_diag = diagnose_job(fea_job)
            self.assertEqual(fea_diag["overall_status"], "CRITICAL")
            self.assertIn("FEA_CONVERGENCE_FAILURE", {i["code"] for i in fea_diag["issues"]})
            self.assertAlmostEqual(fea_diag["merged_patch"]["mesh_size"], 0.04, places=5)

            # Zero-Mock gate: clean converged job MUST return HEALTHY with zero fabricated issues
            healthy_job = {
                "task_id": "job-healthy-1",
                "status": "COMPLETED",
                "error": None,
                "logs": [
                    "Time = 50",
                    "Courant Number mean: 0.12 max: 0.45",
                    "Solving for Ux, Initial residual = 1.2e-05, Final residual = 8.4e-07, No Iterations 2",
                    "End",
                ],
                "payload": {
                    "simulation_type": "CFD_Incompressible",
                    "mesh_size": 0.02,
                    "solver_iterations": 200,
                    "turbulence_model": "laminar",
                },
                "result": {
                    "converged": True,
                    "iterations": 50,
                    "courant_history": {"available": True, "max_co_peak": 0.45},
                    "mesh_quality": {"verdict": "PASS", "max_non_orthogonality": 22.1, "max_skewness": 0.8},
                },
            }
            healthy_diag = diagnose_job(healthy_job)
            self.assertEqual(healthy_diag["overall_status"], "HEALTHY")
            self.assertEqual(healthy_diag["issues"], [])
            self.assertEqual(healthy_diag["merged_patch"], {})
            self.assertFalse(healthy_diag["can_apply_fix"])

            # Security: disallowed patch fields and path confinement
            with self.assertRaises(DiagnosticsError):
                sanitize_parameter_patch({"uploaded_file_path": "/etc/passwd"})
            with self.assertRaises(DiagnosticsError):
                sanitize_parameter_patch({"workspace_id": "ws-other"})
            with self.assertRaises(DiagnosticsError):
                diagnose_job(failed_job, case_dir=Path("/tmp"), allowed_roots=[case_dir])

    def test_02_diagnostics_rbac_tenant_isolation_and_apply_fix_lineage(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir, contextlib.ExitStack() as _es:
            db_path = Path(tmpdir) / "diag_test.db"
            repo = JobRepository(f"sqlite:///{db_path.as_posix()}")
            if getattr(repo, "engine", None) is not None: _es.callback(repo.engine.dispose)
            sec = EnterpriseSecurityService(repo.engine)

            admin_a, _ = sec.bootstrap_admin(
                email="admin@alpha.io",
                full_name="Alpha Admin",
                password="StrongPass!Alpha99",
                workspace_name="Alpha",
            )
            ws_a = admin_a["workspace_id"]
            ws_b = "ws-tenant-beta"

            parent_task_id = "task-alpha-failed-001"
            repo.create(
                parent_task_id,
                {
                    "simulation_type": "CFD_Incompressible",
                    "mesh_size": 0.05,
                    "time_mode": "transient",
                    "time_step": 0.004,
                    "workspace_id": ws_a,
                },
            )
            repo.update(
                parent_task_id,
                status="FAILED",
                error="FOAM FATAL ERROR: Floating point exception",
                logs=["Courant Number mean: 1.1 max: 3.8", "FOAM FATAL ERROR: Floating point exception"],
            )

            # Repository-level multi-tenant isolation always enforced
            self.assertIsNotNone(repo.get(parent_task_id, workspace_id=ws_a))
            self.assertIsNone(repo.get(parent_task_id, workspace_id=ws_b))

            if HAS_FASTAPI_TESTCLIENT and main_app_module is not None:
                from backend.enterprise_saas_store import EnterpriseSaaSStore
                from enterprise_security import Workspace, _utcnow

                saas = EnterpriseSaaSStore(repo.engine)
                if getattr(sec, "_use_sqlalchemy", False):
                    with sec.SessionLocal() as session:
                        session.add(Workspace(id=ws_b, name="Beta", slug="beta", created_at=_utcnow()))
                        session.commit()
                else:
                    with sec._sqlite_conn() as conn:
                        conn.execute(
                            "INSERT OR IGNORE INTO cae_workspaces (id, name, slug, created_at) VALUES (?, ?, ?, ?)",
                            (ws_b, "Beta", "beta", _utcnow().isoformat()),
                        )

                sec.create_user(
                    email="eng_a@alpha.io",
                    full_name="Alpha Engineer",
                    password="StrongPass!Alpha99",
                    role="engineer",
                    actor=admin_a,
                    workspace_id=ws_a,
                )
                sec.create_user(
                    email="viewer_a@alpha.io",
                    full_name="Alpha Viewer",
                    password="StrongPass!View99",
                    role="viewer",
                    actor=admin_a,
                    workspace_id=ws_a,
                )
                sec.create_user(
                    email="eng_b@beta.io",
                    full_name="Beta Engineer",
                    password="StrongPass!Beta99",
                    role="engineer",
                    actor=admin_a,
                    workspace_id=ws_b,
                )
                _, tok_eng_a = sec.authenticate("eng_a@alpha.io", "StrongPass!Alpha99")
                _, tok_viewer_a = sec.authenticate("viewer_a@alpha.io", "StrongPass!View99")
                _, tok_eng_b = sec.authenticate("eng_b@beta.io", "StrongPass!Beta99")

                dispatched: list = []

                def _fake_send_task(name, args=None, kwargs=None, task_id=None):
                    dispatched.append({"name": name, "args": args, "task_id": task_id})

                with (
                    patch.object(main_app_module, "job_repository", repo),
                    patch.object(main_app_module, "security_service", sec),
                    patch.object(main_app_module, "saas_store", saas),
                    patch.object(main_app_module.celery_app, "send_task", side_effect=_fake_send_task),
                    patch.dict(os.environ, {"NASEER_RATE_LIMIT_ENABLED": "0", "NASEER_AUTH_MODE": "enforced"}),
                ):
                    client = TestClient(main_app_module.app)

                    # Cross-workspace isolation -> 404
                    r_cross = client.get(
                        f"/api/jobs/{parent_task_id}/diagnostics",
                        headers={"Authorization": f"Bearer {tok_eng_b}"},
                    )
                    self.assertEqual(r_cross.status_code, 404)

                    # Viewer can read diagnostics (200) but cannot apply fix (403)
                    r_view = client.get(
                        f"/api/jobs/{parent_task_id}/diagnostics",
                        headers={"Authorization": f"Bearer {tok_viewer_a}"},
                    )
                    self.assertEqual(r_view.status_code, 200)
                    body_view = r_view.json()
                    self.assertEqual(body_view["overall_status"], "CRITICAL")
                    self.assertTrue(body_view["can_apply_fix"])

                    r_view_fix = client.post(
                        f"/api/jobs/{parent_task_id}/diagnostics/apply-fix",
                        json={},
                        headers={"Authorization": f"Bearer {tok_viewer_a}"},
                    )
                    self.assertEqual(r_view_fix.status_code, 403)

                    # Engineer applies fix -> HTTP 202 QUEUED with parent_task_id & merged fixes
                    r_fix = client.post(
                        f"/api/jobs/{parent_task_id}/diagnostics/apply-fix",
                        json={"custom_patch": {"max_co": 0.4}},
                        headers={"Authorization": f"Bearer {tok_eng_a}"},
                    )
                    self.assertEqual(r_fix.status_code, 202)
                    fix_body = r_fix.json()
                    self.assertTrue(fix_body["success"])
                    self.assertEqual(fix_body["status"], "QUEUED")
                    self.assertEqual(fix_body["parent_task_id"], parent_task_id)
                    self.assertEqual(fix_body["applied_patch"]["max_co"], 0.4)
                    self.assertEqual(len(dispatched), 1)
                    child_job = repo.get(fix_body["task_id"], workspace_id=ws_a)
                    self.assertIsNotNone(child_job)
                    self.assertEqual(child_job["payload"]["parent_task_id"], parent_task_id)
                    self.assertIn("FLOATING_POINT_DIVERGENCE", child_job["payload"]["diagnostic_fix_codes"])
                    self.assertIsNone(repo.get(fix_body["task_id"], workspace_id=ws_b))

    def test_03_sliding_window_rate_limiter_and_security_headers(self) -> None:
        self.assertEqual(classify_rate_limit_bucket("POST", "/api/enterprise/auth/login"), "auth")
        self.assertEqual(classify_rate_limit_bucket("POST", "/api/run-simulation"), "compute")
        self.assertEqual(classify_rate_limit_bucket("POST", "/api/jobs/abc/diagnostics/apply-fix"), "compute")
        self.assertEqual(classify_rate_limit_bucket("GET", "/api/projects"), "api")
        self.assertIsNone(classify_rate_limit_bucket("GET", "/api/health/ready"))
        self.assertIsNone(classify_rate_limit_bucket("GET", "/api/metrics"))

        limiter = SlidingWindowRateLimiter(window_seconds=60, limits_override={"auth": 3, "compute": 2, "api": 5})
        t0 = 1000.0
        d1 = limiter.check("auth", "10.0.0.5", now=t0)
        d2 = limiter.check("auth", "10.0.0.5", now=t0 + 1)
        d3 = limiter.check("auth", "10.0.0.5", now=t0 + 2)
        d4 = limiter.check("auth", "10.0.0.5", now=t0 + 3)
        self.assertTrue(d1.allowed and d2.allowed and d3.allowed)
        self.assertEqual(d3.remaining, 0)
        self.assertFalse(d4.allowed)
        self.assertGreaterEqual(d4.retry_after_sec, 1)

        # After sliding window elapses, requests are allowed again
        d5 = limiter.check("auth", "10.0.0.5", now=t0 + 61.0)
        self.assertTrue(d5.allowed)

        if HAS_FASTAPI_TESTCLIENT and main_app_module is not None:
            main_app_module.rate_limiter.reset()
            with (
                patch.dict(
                    os.environ,
                    {
                        "NASEER_RATE_LIMIT_ENABLED": "1",
                        "NASEER_RATE_LIMIT_API_PER_MIN": "2",
                    },
                ),
                patch.object(main_app_module, "_inspect_celery_cluster", return_value={"status": "ONLINE", "redis": True, "workers_online": 1, "total_cluster_cores": 4, "solvers": {}}),
            ):
                client = TestClient(main_app_module.app)
                # Security headers present on health
                rh = client.get("/api/health")
                self.assertEqual(rh.status_code, 200)
                self.assertEqual(rh.headers.get("x-content-type-options"), "nosniff")
                self.assertEqual(rh.headers.get("x-frame-options"), "DENY")
                self.assertEqual(rh.headers.get("referrer-policy"), "strict-origin-when-cross-origin")
                self.assertIn("camera=()", rh.headers.get("permissions-policy", ""))

                # Sliding-window API bucket triggers 429 on 3rd request
                r1 = client.get("/api/cluster/status")
                r2 = client.get("/api/cluster/status")
                r3 = client.get("/api/cluster/status")
                self.assertEqual(r1.status_code, 200)
                self.assertEqual(r1.headers.get("x-ratelimit-limit"), "2")
                self.assertEqual(r1.headers.get("x-ratelimit-remaining"), "1")
                self.assertEqual(r2.status_code, 200)
                self.assertEqual(r2.headers.get("x-ratelimit-remaining"), "0")
                self.assertEqual(r3.status_code, 429)
                self.assertIsNotNone(r3.headers.get("retry-after"))
                self.assertEqual(r3.json().get("code"), "RATE_LIMIT_EXCEEDED")
                self.assertEqual(r3.headers.get("x-content-type-options"), "nosniff")
            main_app_module.rate_limiter.reset()

    def test_04_production_secrets_and_safety_validator(self) -> None:
        # Development mode does not raise
        dev_res = validate_production_config({"NASEER_ENV": "development"})
        self.assertTrue(dev_res["valid"])
        self.assertFalse(dev_res["enforced_checks"])

        # Production mode rejects weak secret, local_open auth, and wildcard CORS
        with self.assertRaises(ProductionConfigError) as ctx:
            validate_production_config(
                {
                    "NASEER_ENV": "production",
                    "NASEER_JWT_SECRET": "short-dev-secret",
                    "NASEER_AUTH_MODE": "local_open",
                    "NASEER_ALLOWED_ORIGINS": "*",
                }
            )
        joined = " | ".join(ctx.exception.failures)
        self.assertIn("NASEER_JWT_SECRET", joined)
        self.assertIn("NASEER_AUTH_MODE", joined)
        self.assertIn("NASEER_ALLOWED_ORIGINS", joined)

        # Placeholder long secret also rejected
        with self.assertRaises(ProductionConfigError):
            validate_production_config(
                {
                    "NASEER_ENV": "production",
                    "NASEER_JWT_SECRET": "change-me-in-production-placeholder-secret-1234567890",
                    "NASEER_AUTH_MODE": "enforced",
                    "NASEER_ALLOWED_ORIGINS": "https://cae.company.com",
                }
            )

        # Strong production config passes
        strong = validate_production_config(
            {
                "NASEER_ENV": "production",
                "NASEER_JWT_SECRET": "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
                "NASEER_AUTH_MODE": "enforced",
                "NASEER_ALLOWED_ORIGINS": "https://cae.company.com",
            }
        )
        self.assertTrue(strong["valid"])
        self.assertTrue(strong["enforced_checks"])

    def test_05_readiness_probe_and_prometheus_metrics(self) -> None:
        if HAS_FASTAPI_TESTCLIENT and main_app_module is not None:
            with patch.dict(os.environ, {"NASEER_RATE_LIMIT_ENABLED": "0", "NASEER_METRICS_TOKEN": ""}):
                client = TestClient(main_app_module.app)

                # Ready = 200 when DB + Redis + Worker online
                with (
                    patch.object(main_app_module, "_check_database_connectivity", return_value=True),
                    patch.object(
                        main_app_module,
                        "_inspect_celery_cluster",
                        return_value={
                            "redis": True,
                            "workers_online": 2,
                            "total_cluster_cores": 16,
                            "solvers": {"openfoam": {"available": True}, "calculix": {"available": True}},
                        },
                    ),
                ):
                    r_ok = client.get("/api/health/ready")
                    self.assertEqual(r_ok.status_code, 200)
                    self.assertTrue(r_ok.json()["ready"])

                    r_met = client.get("/api/metrics")
                    self.assertEqual(r_met.status_code, 200)
                    self.assertIn("text/plain", r_met.headers.get("content-type", ""))
                    text = r_met.text
                    self.assertIn("naseer_workers_online 2", text)
                    self.assertIn("naseer_cluster_mpi_cores 16", text)
                    self.assertIn('naseer_jobs_total{status="COMPLETED"}', text)
                    self.assertIn("naseer_projects_total", text)
                    self.assertIn("naseer_surrogate_models_total", text)
                    self.assertIn("naseer_optimization_studies_total", text)
                    self.assertIn('naseer_solver_ready{solver="openfoam"} 1', text)

                # Degraded = 503 when no workers online
                with (
                    patch.object(main_app_module, "_check_database_connectivity", return_value=True),
                    patch.object(
                        main_app_module,
                        "_inspect_celery_cluster",
                        return_value={"redis": True, "workers_online": 0, "total_cluster_cores": 4, "solvers": {}},
                    ),
                ):
                    r_deg = client.get("/api/health/ready")
                    self.assertEqual(r_deg.status_code, 503)
                    self.assertFalse(r_deg.json()["ready"])
                    self.assertIn("workers", r_deg.json()["failing_components"])

            # Token-protected /api/metrics rejects missing/wrong token
            with (
                patch.dict(os.environ, {"NASEER_RATE_LIMIT_ENABLED": "0", "NASEER_METRICS_TOKEN": "prom-scrape-secret-99"}),
                patch.object(
                    main_app_module,
                    "_inspect_celery_cluster",
                    return_value={"redis": True, "workers_online": 1, "total_cluster_cores": 4, "solvers": {}},
                ),
            ):
                client = TestClient(main_app_module.app)
                self.assertEqual(client.get("/api/metrics").status_code, 401)
                self.assertEqual(
                    client.get("/api/metrics", headers={"Authorization": "Bearer prom-scrape-secret-99"}).status_code,
                    200,
                )
        else:
            # Bare-host verification of FastAPI route definitions
            main_src = (ROOT / "main.py").read_text(encoding="utf-8")
            self.assertIn('@app.get("/api/health/ready")', main_src)
            self.assertIn('@app.get("/api/metrics")', main_src)
            self.assertIn("naseer_workers_online", main_src)
            self.assertIn("naseer_jobs_total", main_src)

    def test_06_production_deployment_caddy_env_and_backup_artifacts(self) -> None:
        compose_path = ROOT / "docker-compose.production.yml"
        caddy_path = ROOT / "deploy" / "Caddyfile"
        env_path = ROOT / ".env.production.example"
        backup_script = ROOT / "scripts" / "backup-production.sh"
        restore_script = ROOT / "scripts" / "restore-production.sh"
        verify_script = ROOT / "scripts" / "verify-production-stack.sh"

        for p in (compose_path, caddy_path, env_path, backup_script, restore_script, verify_script):
            self.assertTrue(p.is_file(), f"Missing required Directive 12 deployment file: {p}")

        compose_text = compose_path.read_text(encoding="utf-8")
        if yaml is not None:
            parsed = yaml.safe_load(compose_text)
            self.assertIsInstance(parsed, dict)
            services = parsed.get("services", {})
            for svc in ("caddy", "api", "worker", "postgres", "redis", "minio"):
                self.assertIn(svc, services, f"Missing service '{svc}' in docker-compose.production.yml")
                self.assertEqual(services[svc].get("restart"), "unless-stopped")
                self.assertIn("healthcheck", services[svc])
            api_env = services["api"].get("environment", {})
            self.assertEqual(api_env.get("NASEER_ENV"), "production")
            self.assertEqual(api_env.get("NASEER_AUTH_MODE"), "enforced")
        else:
            for svc in ("  caddy:", "  api:", "  worker:", "  postgres:", "  redis:", "  minio:"):
                self.assertIn(svc, compose_text)
            self.assertIn("NASEER_ENV: production", compose_text)
            self.assertIn("NASEER_AUTH_MODE: enforced", compose_text)
            self.assertIn("NASEER_RATE_LIMIT_ENABLED", compose_text)

        caddy_text = caddy_path.read_text(encoding="utf-8")
        self.assertIn("flush_interval -1", caddy_text)
        self.assertIn("/api/jobs/*/stream", caddy_text)
        self.assertIn("max_size 250MB", caddy_text)
        self.assertIn("Strict-Transport-Security", caddy_text)
        self.assertIn("try_files {path} /index.html", caddy_text)

        env_text = env_path.read_text(encoding="utf-8")
        for var in (
            "NASEER_DOMAIN",
            "NASEER_ALLOWED_ORIGINS",
            "NASEER_JWT_SECRET",
            "POSTGRES_PASSWORD",
            "REDIS_PASSWORD",
            "MINIO_ROOT_USER",
            "MINIO_ROOT_PASSWORD",
            "NASEER_S3_BUCKET",
            "NASEER_DEFAULT_WORKSPACE_QUOTA_MB",
            "NASEER_RATE_LIMIT_AUTH_PER_MIN",
            "NASEER_RATE_LIMIT_COMPUTE_PER_MIN",
            "NASEER_RATE_LIMIT_API_PER_MIN",
            "NASEER_METRICS_TOKEN",
            "INSTALL_PRECICE",
        ):
            self.assertIn(var, env_text)

        backup_text = backup_script.read_text(encoding="utf-8")
        self.assertIn("pg_dump", backup_text)
        self.assertIn("MANIFEST.sha256", backup_text)
        self.assertIn("sha256sum", backup_text)
        self.assertIn("RETENTION_DAYS", backup_text)

        restore_text = restore_script.read_text(encoding="utf-8")
        self.assertIn("sha256sum -c MANIFEST.sha256", restore_text)
        self.assertIn("pg_restore", restore_text)

        verify_text = verify_script.read_text(encoding="utf-8")
        self.assertIn("/api/health/ready", verify_text)
        self.assertIn("/api/metrics", verify_text)
        self.assertIn("x-content-type-options", verify_text)

        # Bash syntax check on all 3 operational scripts
        bash_bin = next((p for p in (r"C:\Program Files\Git\bin\bash.exe", r"C:\Program Files\Git\usr\bin\bash.exe") if Path(p).is_file()), shutil.which("bash")) if os.name == "nt" else (shutil.which("bash") or "bash")
        for sh_file in (backup_script, restore_script, verify_script):
            res = subprocess.run([bash_bin, "-n", str(sh_file)], capture_output=True, text=True)
            self.assertEqual(res.returncode, 0, f"bash -n failed for {sh_file}: {res.stderr}")

        # Express proxy & security headers invariants
        server_path = ROOT / "server.ts"
        if server_path.exists():
            server_text = server_path.read_text(encoding="utf-8")
            self.assertIn("'/api/metrics'", server_text)
            self.assertIn("'/api/jobs'", server_text)
            self.assertIn("X-Content-Type-Options", server_text)
            self.assertIn("X-Frame-Options", server_text)
            self.assertIn("Referrer-Policy", server_text)

        # Frontend lazy-loading invariant (skipped cleanly in backend-only Docker containers)
        console_path = ROOT / "src" / "components" / "SolverConsole.tsx"
        if console_path.exists():
            console_text = console_path.read_text(encoding="utf-8")
            self.assertIn("React.lazy(() => import('./DiagnosticsModal'))", console_text)
            self.assertIn("Diagnose &amp; Fix", console_text)


if __name__ == "__main__":
    unittest.main()
