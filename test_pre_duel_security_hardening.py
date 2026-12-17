"""Pre-Duel Surgical Hardening Automated Verification Suite.

Covers all 8 forensic hardening fixes:
1. Strict multi-tenant isolation on Admin users, role/status updates, Admin-only audit logs,
   object storage archive listing, live telemetry, and authenticated V&V benchmarks.
2. Tenant-confined CAD uploads (uploads/<workspace_id>/), streaming upload cap (413),
   cross-workspace CAD path rejection (403), and disk-backed streaming ZIP export (FileResponse + 413).
3. Compute quota (402 COMPUTE_QUOTA_EXCEEDED) enforcement on /api/parametric-sweep,
   /api/mesh-study, /api/vv/run, and /api/mesh-generate.
4. Rate-limiter bucket classification for verify-point, sweep/mesh/CAD compute, and auth bootstrap/password routes.
5. Native FastAPI /api/cloud/status, /api/implementation-checklist (JSON + Markdown),
   async event-loop offloading (asyncio.to_thread), and worker-reported optuna_available in /api/health.
6. Pinned MinIO image tag & HTTP /minio/health/live check in docker-compose.production.yml,
   plus legacy branding cleanup in backend/main.py and requirements.txt.
"""

from __future__ import annotations

import contextlib
import io
import os
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

from backend.cad_occ import _get_uploads_dir
from backend.enterprise_saas_store import EnterpriseSaaSStore
from backend.rate_limiter import classify_rate_limit_bucket
from cae_repository import JobRepository
from enterprise_security import EnterpriseSecurityError, EnterpriseSecurityService, SecurityError
import universal_dispatcher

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


def _seed_workspace(sec: EnterpriseSecurityService, ws_id: str, name: str, slug: str) -> None:
    from enterprise_security import _utcnow

    if getattr(sec, "_use_sqlalchemy", False):
        from enterprise_security import Workspace

        with sec.SessionLocal() as session:
            if session.get(Workspace, ws_id) is None:
                session.add(Workspace(id=ws_id, name=name, slug=slug, created_at=_utcnow()))
                session.commit()
    else:
        with sec._sqlite_conn() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO cae_workspaces (id, name, slug, created_at) VALUES (?, ?, ?, ?)",
                (ws_id, name, slug, _utcnow().isoformat()),
            )


class TestPreDuelSecurityHardening(unittest.TestCase):
    def test_01_multi_tenant_isolation_admin_audit_storage_telemetry_and_vv(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir, contextlib.ExitStack() as _es:
            db_path = Path(tmpdir) / "tenant_hardening.db"
            repo = JobRepository(f"sqlite:///{db_path.as_posix()}")
            if getattr(repo, "engine", None) is not None: _es.callback(repo.engine.dispose)
            sec = EnterpriseSecurityService(repo.engine)

            admin_a, tok_admin_a = sec.bootstrap_admin(
                email="admin@alpha.io",
                full_name="Alpha Admin",
                password="StrongPass!Alpha99",
                workspace_name="Alpha Corp",
            )
            ws_a = admin_a["workspace_id"]
            ws_b = "ws-tenant-beta-001"
            _seed_workspace(sec, ws_b, "Beta Corp", "beta-corp")

            viewer_a = sec.create_user(
                email="viewer@alpha.io",
                full_name="Alpha Viewer",
                password="StrongPass!View99",
                role="viewer",
                actor=admin_a,
                workspace_id=ws_a,
            )
            admin_b = sec.create_user(
                email="admin@beta.io",
                full_name="Beta Admin",
                password="StrongPass!Beta99",
                role="admin",
                actor=admin_a,
                workspace_id=ws_b,
            )
            eng_b = sec.create_user(
                email="eng@beta.io",
                full_name="Beta Engineer",
                password="StrongPass!EngB99",
                role="engineer",
                actor=admin_a,
                workspace_id=ws_b,
            )

            sec.record_audit(
                actor_email=admin_a["email"],
                actor_role=admin_a["role"],
                workspace_id=ws_a,
                action="TEST_ACTION_ALPHA",
                resource="job:job-a-1",
                detail={"note": "alpha-only"},
            )
            sec.record_audit(
                actor_email=admin_b["email"],
                actor_role=admin_b["role"],
                workspace_id=ws_b,
                action="TEST_ACTION_BETA",
                resource="job:job-b-1",
                detail={"note": "beta-only"},
            )

            # 1) Direct service-level workspace isolation
            users_a = sec.list_users(workspace_id=ws_a)
            users_b = sec.list_users(workspace_id=ws_b)
            self.assertEqual({u["email"] for u in users_a}, {"admin@alpha.io", "viewer@alpha.io"})
            self.assertEqual({u["email"] for u in users_b}, {"admin@beta.io", "eng@beta.io"})

            # Cross-tenant role update -> 404 USER_NOT_FOUND
            with self.assertRaises(EnterpriseSecurityError) as role_ctx:
                sec.update_user_role(user_id=eng_b["id"], new_role="admin", actor=admin_a, workspace_id=ws_a)
            self.assertEqual(role_ctx.exception.status_code, 404)
            self.assertEqual(role_ctx.exception.code, "USER_NOT_FOUND")

            # Cross-tenant activation toggle -> 404 USER_NOT_FOUND
            with self.assertRaises(SecurityError) as status_ctx:
                sec.set_user_active(user_id=eng_b["id"], is_active=False, actor=admin_a, workspace_id=ws_a)
            self.assertEqual(status_ctx.exception.status_code, 404)
            self.assertEqual(status_ctx.exception.code, "USER_NOT_FOUND")

            # Same-tenant toggle succeeds
            updated = sec.update_user_role(user_id=viewer_a["id"], new_role="engineer", actor=admin_a, workspace_id=ws_a)
            self.assertEqual(updated["role"], "engineer")
            sec.update_user_role(user_id=viewer_a["id"], new_role="viewer", actor=admin_a, workspace_id=ws_a)

            # Audit log workspace isolation
            logs_a = sec.list_audit_logs(limit=100, workspace_id=ws_a)
            logs_b = sec.list_audit_logs(limit=100, workspace_id=ws_b)
            self.assertTrue(all(log["workspace_id"] == ws_a for log in logs_a))
            self.assertTrue(all(log["workspace_id"] == ws_b for log in logs_b))
            self.assertTrue(any(log["action"] == "TEST_ACTION_ALPHA" for log in logs_a))
            self.assertFalse(any(log["action"] == "TEST_ACTION_BETA" for log in logs_a))

            # Seed workspace-scoped jobs for telemetry & storage status tests
            repo.create("task-alpha-1", {"simulation_type": "CFD_Incompressible", "workspace_id": ws_a})
            repo.create("task-beta-1", {"simulation_type": "CFD_Incompressible", "workspace_id": ws_b})

            if HAS_FASTAPI_TESTCLIENT and main_app_module is not None:
                _, tok_viewer_a = sec.authenticate("viewer@alpha.io", "StrongPass!View99")
                _, tok_admin_b = sec.authenticate("admin@beta.io", "StrongPass!Beta99")

                class _FakeObjectStore:
                    def health(self):
                        return {"enabled": True, "backend": "local_archive", "reachable": True}

                    def status(self):
                        return self.health()

                    def list_archives(self, limit: int = 50):
                        return [
                            {"uri": f"local://{ws_a}/task-alpha-1_case.tar.gz", "filename": "task-alpha-1_case.tar.gz", "size_bytes": 1024},
                            {"uri": f"local://{ws_b}/task-beta-1_case.tar.gz", "filename": "task-beta-1_case.tar.gz", "size_bytes": 2048},
                            {"uri": "local://orphan/unowned_case.tar.gz", "filename": "unowned_case.tar.gz", "size_bytes": 512},
                        ]

                with (
                    patch.object(main_app_module, "job_repository", repo),
                    patch.object(main_app_module, "security_service", sec),
                    patch.object(main_app_module, "object_storage", _FakeObjectStore()),
                    patch.dict(os.environ, {"NASEER_RATE_LIMIT_ENABLED": "0", "NASEER_AUTH_MODE": "enforced"}),
                ):
                    client = TestClient(main_app_module.app)

                    # GET /api/enterprise/users -> strictly workspace-scoped
                    r_users = client.get("/api/enterprise/users", headers={"Authorization": f"Bearer {tok_admin_a}"})
                    self.assertEqual(r_users.status_code, 200)
                    self.assertEqual({u["email"] for u in r_users.json()["users"]}, {"admin@alpha.io", "viewer@alpha.io"})

                    # Cross-tenant PATCH role/status -> 404 USER_NOT_FOUND
                    r_role = client.patch(
                        f"/api/enterprise/users/{eng_b['id']}/role",
                        json={"role": "admin"},
                        headers={"Authorization": f"Bearer {tok_admin_a}"},
                    )
                    self.assertEqual(r_role.status_code, 404)
                    self.assertEqual(r_role.json().get("code"), "USER_NOT_FOUND")

                    r_status = client.patch(
                        f"/api/enterprise/users/{eng_b['id']}/status",
                        json={"is_active": False},
                        headers={"Authorization": f"Bearer {tok_admin_a}"},
                    )
                    self.assertEqual(r_status.status_code, 404)
                    self.assertEqual(r_status.json().get("code"), "USER_NOT_FOUND")

                    # GET /api/enterprise/audit-logs -> 403 for viewer, 200 workspace-scoped for admin
                    r_audit_viewer = client.get(
                        "/api/enterprise/audit-logs",
                        headers={"Authorization": f"Bearer {tok_viewer_a}"},
                    )
                    self.assertEqual(r_audit_viewer.status_code, 403)

                    r_audit_admin = client.get(
                        "/api/enterprise/audit-logs",
                        headers={"Authorization": f"Bearer {tok_admin_a}"},
                    )
                    self.assertEqual(r_audit_admin.status_code, 200)
                    audit_rows = r_audit_admin.json()["logs"]
                    self.assertTrue(all(row["workspace_id"] == ws_a for row in audit_rows))
                    self.assertFalse(any(row["action"] == "TEST_ACTION_BETA" for row in audit_rows))

                    # GET /api/enterprise/storage/status -> strictly workspace-scoped archives
                    r_store_a = client.get(
                        "/api/enterprise/storage/status",
                        headers={"Authorization": f"Bearer {tok_viewer_a}"},
                    )
                    self.assertEqual(r_store_a.status_code, 200)
                    archives_a = r_store_a.json()["archives"]
                    self.assertEqual([a["filename"] for a in archives_a], ["task-alpha-1_case.tar.gz"])

                    r_store_b = client.get(
                        "/api/enterprise/storage/status",
                        headers={"Authorization": f"Bearer {tok_admin_b}"},
                    )
                    self.assertEqual(r_store_b.status_code, 200)
                    self.assertEqual([a["filename"] for a in r_store_b.json()["archives"]], ["task-beta-1_case.tar.gz"])

                    # GET /api/telemetry/live -> requires auth & workspace-scoped
                    self.assertEqual(client.get("/api/telemetry/live").status_code, 401)
                    r_tel = client.get("/api/telemetry/live", headers={"Authorization": f"Bearer {tok_viewer_a}"})
                    self.assertEqual(r_tel.status_code, 200)
                    active_a = r_tel.json().get("active_job") or {}
                    self.assertEqual(active_a.get("task_id"), "task-alpha-1")
                    r_tel_b = client.get("/api/telemetry/live", headers={"Authorization": f"Bearer {tok_admin_b}"})
                    self.assertEqual(r_tel_b.status_code, 200)
                    self.assertEqual((r_tel_b.json().get("active_job") or {}).get("task_id"), "task-beta-1")

                    # GET /api/vv/benchmarks -> requires viewer auth
                    self.assertEqual(client.get("/api/vv/benchmarks").status_code, 401)
                    r_vv = client.get("/api/vv/benchmarks", headers={"Authorization": f"Bearer {tok_viewer_a}"})
                    self.assertEqual(r_vv.status_code, 200)
                    self.assertTrue(r_vv.json().get("success"))
            else:
                main_src = (ROOT / "main.py").read_text(encoding="utf-8")
                self.assertIn('require_role="admin")', main_src)
                self.assertIn("workspace_id=_actor_workspace(actor)", main_src)
                self.assertIn("def get_live_hpc_telemetry(http_request: Request)", main_src)
                self.assertIn("def get_vv_benchmarks(http_request: Request)", main_src)

    def test_02_cad_upload_confinement_size_cap_and_streaming_export_zip(self) -> None:
        # Direct CAD uploads partitioning check
        ws_dir_a = _get_uploads_dir(workspace_id="ws-alpha-01")
        ws_dir_b = _get_uploads_dir(workspace_id="ws-beta-02")
        self.assertEqual(ws_dir_a.name, "ws-alpha-01")
        self.assertEqual(ws_dir_b.name, "ws-beta-02")
        self.assertNotEqual(ws_dir_a, ws_dir_b)

        if HAS_FASTAPI_TESTCLIENT and main_app_module is not None:
            with tempfile.TemporaryDirectory() as tmpdir, contextlib.ExitStack() as _es:
                tmp_root = Path(tmpdir).resolve()
                uploads_root = tmp_root / "uploads"
                uploads_root.mkdir(parents=True, exist_ok=True)
                case_dir = tmp_root / "case_export"
                case_dir.mkdir(parents=True, exist_ok=True)
                (case_dir / "solver.log").write_text("End\n", encoding="utf-8")
                (case_dir / "controlDict").write_text("application simpleFoam;\n", encoding="utf-8")

                db_path = tmp_root / "upload_test.db"
                repo = JobRepository(f"sqlite:///{db_path.as_posix()}")
                _es.callback(repo.engine.dispose)
                sec = EnterpriseSecurityService(repo.engine)
                admin_a, tok_a = sec.bootstrap_admin(
                    email="admin@alpha.io",
                    full_name="Alpha Admin",
                    password="StrongPass!Alpha99",
                    workspace_name="Alpha",
                )
                ws_a = admin_a["workspace_id"]
                ws_b = "ws-beta-upload"
                _seed_workspace(sec, ws_b, "Beta", "beta")
                sec.create_user(
                    email="eng@beta.io",
                    full_name="Beta Eng",
                    password="StrongPass!Beta99",
                    role="engineer",
                    actor=admin_a,
                    workspace_id=ws_b,
                )
                _, tok_b = sec.authenticate("eng@beta.io", "StrongPass!Beta99")

                repo.create("task-export-1", {"simulation_type": "CFD_Incompressible", "workspace_id": ws_a})
                repo.update("task-export-1", status="COMPLETED", result={"case_directory": str(case_dir)})

                with (
                    patch.object(main_app_module, "job_repository", repo),
                    patch.object(main_app_module, "security_service", sec),
                    patch.dict(
                        os.environ,
                        {
                            "NASEER_RATE_LIMIT_ENABLED": "0",
                            "NASEER_AUTH_MODE": "enforced",
                            "NASEER_MAX_UPLOAD_MB": "1",
                            "NASEER_JOB_DIR": str(tmpdir),
                            "CAE_WORK_DIR": str(tmpdir),
                        },
                    ),
                ):
                    client = TestClient(main_app_module.app)

                    # 1) Valid upload lands in uploads/<safe_workspace_id>/
                    stl_bytes = b"solid box\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid box\n"
                    r_up = client.post(
                        "/api/upload-model",
                        files={"file": ("part.stl", stl_bytes, "application/octet-stream")},
                        headers={"Authorization": f"Bearer {tok_a}"},
                    )
                    self.assertEqual(r_up.status_code, 200, r_up.text)
                    saved_path = Path(r_up.json()["uploaded_file_path"]).resolve()
                    self.assertTrue(saved_path.is_file())
                    self.assertEqual(saved_path.parent.name, main_app_module._safe_workspace_segment(ws_a))

                    # 2) Cross-workspace CAD path confinement -> 403 CROSS_WORKSPACE_CAD_PATH
                    from fastapi import HTTPException

                    with self.assertRaises(HTTPException) as cross_exc:
                        main_app_module._resolve_confined_cad_upload_path(str(saved_path), workspace_id=ws_b)
                    self.assertEqual(cross_exc.exception.status_code, 403)
                    self.assertEqual(cross_exc.exception.detail["code"], "CROSS_WORKSPACE_CAD_PATH")

                    # Same-workspace path resolves cleanly
                    self.assertEqual(
                        main_app_module._resolve_confined_cad_upload_path(str(saved_path), workspace_id=ws_a),
                        saved_path,
                    )

                    # 3) Streaming upload cap (> 1 MB) -> 413 UPLOAD_TOO_LARGE
                    oversized = b"A" * (1024 * 1024 + 65536)
                    r_big = client.post(
                        "/api/upload-model",
                        files={"file": ("huge.stl", oversized, "application/octet-stream")},
                        headers={"Authorization": f"Bearer {tok_a}"},
                    )
                    self.assertEqual(r_big.status_code, 413)
                    self.assertEqual(r_big.json()["detail"]["code"], "UPLOAD_TOO_LARGE")

                    # 4) Disk-backed streaming export-case ZIP returns valid archive
                    r_zip = client.get(
                        "/api/jobs/task-export-1/export-case",
                        headers={"Authorization": f"Bearer {tok_a}"},
                    )
                    self.assertEqual(r_zip.status_code, 200)
                    self.assertIn("application/zip", r_zip.headers.get("content-type", ""))
                    with zipfile.ZipFile(io.BytesIO(r_zip.content), "r") as zf:
                        self.assertIn("solver.log", zf.namelist())
                        self.assertIn("controlDict", zf.namelist())

                    # 5) Export archive size cap -> 413 EXPORT_ARCHIVE_TOO_LARGE
                    (case_dir / "big_field.bin").write_bytes(os.urandom(1024 * 1024 + 65536))
                    with patch.dict(os.environ, {"NASEER_MAX_EXPORT_ZIP_MB": "1"}):
                        r_zip_big = client.get(
                            "/api/jobs/task-export-1/export-case",
                            headers={"Authorization": f"Bearer {tok_a}"},
                        )
                        self.assertEqual(r_zip_big.status_code, 413)
                        self.assertEqual(r_zip_big.json()["detail"]["code"], "EXPORT_ARCHIVE_TOO_LARGE")
        else:
            main_src = (ROOT / "main.py").read_text(encoding="utf-8")
            self.assertIn("UPLOAD_TOO_LARGE", main_src)
            self.assertIn("CROSS_WORKSPACE_CAD_PATH", main_src)
            self.assertIn("EXPORT_ARCHIVE_TOO_LARGE", main_src)
            self.assertIn("_build_case_zip_tempfile", main_src)
            self.assertIn("FileResponse", main_src)

    def test_03_compute_quota_402_on_sweep_mesh_study_vv_and_mesh_generate(self) -> None:
        if HAS_FASTAPI_TESTCLIENT and main_app_module is not None:
            with tempfile.TemporaryDirectory() as tmpdir, contextlib.ExitStack() as _es:
                db_path = Path(tmpdir) / "quota_test.db"
                repo = JobRepository(f"sqlite:///{db_path.as_posix()}")
                _es.callback(repo.engine.dispose)
                sec = EnterpriseSecurityService(repo.engine)
                saas = EnterpriseSaaSStore(repo.engine)

                admin_a, tok_a = sec.bootstrap_admin(
                    email="admin@quota.io",
                    full_name="Quota Admin",
                    password="StrongPass!Quota99",
                    workspace_name="Quota Corp",
                )
                ws_a = admin_a["workspace_id"]
                saas.set_workspace_plan(ws_a, plan_tier="starter", monthly_core_hours_limit=1.0)
                saas.record_compute_usage(
                    workspace_id=ws_a,
                    task_id="task-used-all-quota",
                    project_id="proj-1",
                    actor_email="admin@quota.io",
                    solver_type="CFD_Incompressible",
                    parallel_cores=4,
                    wall_clock_sec=3600.0,
                )

                with (
                    patch.object(main_app_module, "job_repository", repo),
                    patch.object(main_app_module, "security_service", sec),
                    patch.object(main_app_module, "saas_store", saas),
                    patch.dict(os.environ, {"NASEER_RATE_LIMIT_ENABLED": "0", "NASEER_AUTH_MODE": "enforced"}),
                ):
                    client = TestClient(main_app_module.app)
                    headers = {"Authorization": f"Bearer {tok_a}"}

                    r_mesh = client.post("/api/mesh-generate", json={"mesh_size": 0.05}, headers=headers)
                    self.assertEqual(r_mesh.status_code, 402)
                    self.assertEqual(r_mesh.json().get("code"), "COMPUTE_QUOTA_EXCEEDED")

                    r_sweep = client.post(
                        "/api/parametric-sweep",
                        json={"simulation_type": "CFD_Incompressible", "fluid_density": 998.0, "dynamic_viscosity": 0.001, "sweep_parameter": "velocity", "values": [1.0, 2.0]},
                        headers=headers,
                    )
                    self.assertEqual(r_sweep.status_code, 402)
                    self.assertEqual(r_sweep.json().get("code"), "COMPUTE_QUOTA_EXCEEDED")

                    r_gci = client.post(
                        "/api/mesh-study",
                        json={"simulation_type": "Thermal_Transient"},
                        headers=headers,
                    )
                    self.assertEqual(r_gci.status_code, 402)
                    self.assertEqual(r_gci.json().get("code"), "COMPUTE_QUOTA_EXCEEDED")

                    r_vv = client.post("/api/vv/run", json={"benchmark_id": "all"}, headers=headers)
                    self.assertEqual(r_vv.status_code, 402)
                    self.assertEqual(r_vv.json().get("code"), "COMPUTE_QUOTA_EXCEEDED")
        else:
            main_src = (ROOT / "main.py").read_text(encoding="utf-8")
            self.assertGreaterEqual(main_src.count("saas_store.check_compute_allowance("), 6)

    def test_04_rate_limiter_compute_and_auth_classifications(self) -> None:
        self.assertEqual(classify_rate_limit_bucket("POST", "/api/surrogate/models/m1/verify-point"), "compute")
        self.assertEqual(classify_rate_limit_bucket("POST", "/api/optimization/studies/s1/verify-best"), "compute")
        self.assertEqual(classify_rate_limit_bucket("POST", "/api/parametric-sweep"), "compute")
        self.assertEqual(classify_rate_limit_bucket("POST", "/api/mesh-generate"), "compute")
        self.assertEqual(classify_rate_limit_bucket("POST", "/api/cad/extract-fluid"), "compute")
        self.assertEqual(classify_rate_limit_bucket("POST", "/api/cad/prepare-assembly"), "compute")
        self.assertEqual(classify_rate_limit_bucket("POST", "/api/enterprise/auth/bootstrap"), "auth")
        self.assertEqual(classify_rate_limit_bucket("POST", "/api/enterprise/auth/change-password"), "auth")

    def test_05_native_cloud_status_checklist_async_offload_and_worker_optuna_health(self) -> None:
        # 1) Worker capability probe must always report optuna entry
        caps = universal_dispatcher.probe_worker_capabilities()
        self.assertIn("optuna", caps)
        self.assertIn("available", caps["optuna"])
        self.assertIn("version", caps["optuna"])

        # 2) Verify blocking operations in async FastAPI handlers are offloaded via asyncio.to_thread
        main_src = (ROOT / "main.py").read_text(encoding="utf-8")
        self.assertIn("await asyncio.to_thread(_build_case_zip_tempfile", main_src)
        self.assertRegex(main_src, r"await asyncio\.to_thread\(\s*_dispatch_volumetric_operation")
        self.assertRegex(main_src, r"await asyncio\.to_thread\(\s*_dispatch_cad_occ_operation")
        self.assertIn("await asyncio.to_thread(parse_engineering_file", main_src)

        if HAS_FASTAPI_TESTCLIENT and main_app_module is not None:
            with tempfile.TemporaryDirectory() as tmpdir, contextlib.ExitStack() as _es:
                db_path = Path(tmpdir) / "native_routes.db"
                repo = JobRepository(f"sqlite:///{db_path.as_posix()}")
                _es.callback(repo.engine.dispose)
                sec = EnterpriseSecurityService(repo.engine)
                admin_a, tok_a = sec.bootstrap_admin(
                    email="admin@native.io",
                    full_name="Native Admin",
                    password="StrongPass!Native99",
                    workspace_name="Native Corp",
                )

                with (
                    patch.object(main_app_module, "job_repository", repo),
                    patch.object(main_app_module, "security_service", sec),
                    patch.object(main_app_module, "HAS_OPTUNA", False),
                    patch.object(
                        main_app_module,
                        "_inspect_celery_cluster",
                        return_value={
                            "status": "ONLINE",
                            "redis": True,
                            "workers_online": 1,
                            "total_cluster_cores": 8,
                            "optuna_available": True,
                            "solvers": {
                                "openfoam": {"available": True},
                                "optuna": {"available": True, "version": "5.1.0"},
                            },
                        },
                    ),
                    patch.dict(os.environ, {"NASEER_RATE_LIMIT_ENABLED": "0", "NASEER_AUTH_MODE": "enforced"}),
                ):
                    client = TestClient(main_app_module.app)

                    # /api/cloud/status requires auth
                    self.assertEqual(client.get("/api/cloud/status").status_code, 401)
                    r_cs = client.get("/api/cloud/status", headers={"Authorization": f"Bearer {tok_a}"})
                    self.assertEqual(r_cs.status_code, 200)
                    cs_body = r_cs.json()
                    self.assertTrue(cs_body["success"])
                    self.assertEqual(cs_body["workers_online"], 1)
                    self.assertTrue(cs_body["optuna_available"])

                    # /api/implementation-checklist returns JSON by default and Markdown on ?format=markdown
                    self.assertEqual(client.get("/api/implementation-checklist").status_code, 401)
                    r_chk_json = client.get(
                        "/api/implementation-checklist",
                        headers={"Authorization": f"Bearer {tok_a}"},
                    )
                    self.assertEqual(r_chk_json.status_code, 200)
                    chk_body = r_chk_json.json()
                    self.assertTrue(chk_body["success"])
                    self.assertIn("checks", chk_body)
                    self.assertIn("summary", chk_body)
                    self.assertIn("markdown", chk_body)

                    r_chk_md = client.get(
                        "/api/implementation-checklist?format=markdown",
                        headers={"Authorization": f"Bearer {tok_a}"},
                    )
                    self.assertEqual(r_chk_md.status_code, 200)
                    self.assertIn("text/markdown", r_chk_md.headers.get("content-type", ""))
                    self.assertIn("NASEER", r_chk_md.text)

                    # /api/health reports optuna_available: True from worker capability even when API HAS_OPTUNA=False
                    r_health = client.get("/api/health")
                    self.assertEqual(r_health.status_code, 200)
                    self.assertTrue(r_health.json()["optuna_available"])
        else:
            self.assertIn('@app.get("/api/cloud/status")', main_src)
            self.assertIn('@app.get("/api/implementation-checklist")', main_src)
            self.assertRegex(main_src, r'"optuna_available":\s*bool\(\s*HAS_OPTUNA\s+or')

    def test_06_pinned_minio_healthcheck_and_legacy_branding_cleanup(self) -> None:
        compose_text = (ROOT / "docker-compose.production.yml").read_text(encoding="utf-8")
        self.assertNotIn("minio/minio:latest", compose_text)
        self.assertIn("http://127.0.0.1:9000/minio/health/live", compose_text)

        if yaml is not None:
            parsed = yaml.safe_load(compose_text)
            minio_svc = parsed["services"]["minio"]
            self.assertTrue(any(k in minio_svc["image"] for k in ("coollabsio/minio:", "minio/minio:RELEASE.")))
            self.assertIn("http://127.0.0.1:9000/minio/health/live", " ".join(minio_svc["healthcheck"]["test"]))

        backend_main_text = (ROOT / "backend" / "main.py").read_text(encoding="utf-8")
        self.assertNotIn("ANSYS Engineering WorkBench", backend_main_text)
        self.assertNotIn("ANSYS", backend_main_text)

        reqs_text = (ROOT / "requirements.txt").read_text(encoding="utf-8")
        self.assertNotIn("ansys-mapdl-core", reqs_text)


if __name__ == "__main__":
    unittest.main()
