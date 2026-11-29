"""
Directive 08 Enterprise Multi-Tenant SaaS Project Persistence, Lineage,
Storage Quotas, Portable .naseer.zip Bundles, and Tenant Isolation Tests.

Zero-Mock Verification:
- Real SQLite database on disk (via SQLAlchemy 2.0 when installed, or parameterized stdlib sqlite3)
- Real JobRepository (including legacy schema migration), EnterpriseSecurityService (real HS256 JWT + RBAC),
  ObjectStorageService (real disk storage + workspace confinement), and ProjectStoreService
- Real main.py route handlers executed directly (or via FastAPI TestClient when FastAPI is installed)
"""

from __future__ import annotations

import asyncio
import hashlib
import importlib
import io
import json
import os
import sqlite3
import sys
import tempfile
import types
import unittest
import zipfile
from pathlib import Path
from typing import Any, Dict, List, Optional
from unittest.mock import patch

from backend.project_store import ProjectStoreError, ProjectStoreService
from cae_repository import JobRepository
from enterprise_security import EnterpriseSecurityService, SecurityError
from object_storage import ObjectStorageError, ObjectStorageService


def _import_main_module():
    """Import main.py natively if FastAPI/Pydantic exist, or with minimal shims in bare Python."""
    if "main" in sys.modules:
        return sys.modules["main"], False

    try:
        import fastapi  # noqa: F401
        import pydantic  # noqa: F401

        return importlib.import_module("main"), False
    except ImportError:
        pass

    def _register(name: str, mod: types.ModuleType) -> None:
        if name not in sys.modules:
            sys.modules[name] = mod

    uvicorn_mod = types.ModuleType("uvicorn")
    uvicorn_mod.run = lambda *a, **k: None  # type: ignore[attr-defined]
    _register("uvicorn", uvicorn_mod)

    fastapi_mod = types.ModuleType("fastapi")

    class _HTTPException(Exception):
        def __init__(self, status_code: int, detail: Any = None) -> None:
            super().__init__(str(detail))
            self.status_code = status_code
            self.detail = detail

    class _FastAPI:
        def __init__(self, *a: Any, **k: Any) -> None:
            self.routes: List[Any] = []

        def add_middleware(self, *a: Any, **k: Any) -> None:
            pass

        def exception_handler(self, *_a: Any, **_k: Any):
            return lambda fn: fn

        def _route(self, *_a: Any, **_k: Any):
            return lambda fn: fn

        get = post = put = patch = delete = _route

    class _Status:
        HTTP_201_CREATED = 201
        HTTP_202_ACCEPTED = 202
        HTTP_400_BAD_REQUEST = 400
        HTTP_404_NOT_FOUND = 404
        HTTP_413_REQUEST_ENTITY_TOO_LARGE = 413
        HTTP_422_UNPROCESSABLE_ENTITY = 422
        HTTP_500_INTERNAL_SERVER_ERROR = 500
        HTTP_503_SERVICE_UNAVAILABLE = 503

    fastapi_mod.FastAPI = _FastAPI  # type: ignore[attr-defined]
    fastapi_mod.File = lambda *a, **k: None  # type: ignore[attr-defined]
    fastapi_mod.Form = lambda *a, **k: None  # type: ignore[attr-defined]
    fastapi_mod.HTTPException = _HTTPException  # type: ignore[attr-defined]
    fastapi_mod.Request = object  # type: ignore[attr-defined]
    fastapi_mod.UploadFile = object  # type: ignore[attr-defined]
    fastapi_mod.status = _Status  # type: ignore[attr-defined]
    _register("fastapi", fastapi_mod)

    fa_exc = types.ModuleType("fastapi.exceptions")
    fa_exc.RequestValidationError = type("RequestValidationError", (Exception,), {})  # type: ignore[attr-defined]
    _register("fastapi.exceptions", fa_exc)

    fa_cors = types.ModuleType("fastapi.middleware.cors")
    fa_cors.CORSMiddleware = object  # type: ignore[attr-defined]
    _register("fastapi.middleware", types.ModuleType("fastapi.middleware"))
    _register("fastapi.middleware.cors", fa_cors)

    fa_resp = types.ModuleType("fastapi.responses")

    class _Response:
        def __init__(
            self,
            content: Any = None,
            status_code: int = 200,
            media_type: Optional[str] = None,
            headers: Optional[Dict[str, str]] = None,
        ) -> None:
            self.body = content
            self.content = content
            self.status_code = status_code
            self.media_type = media_type
            self.headers = dict(headers or {})

    class _JSONResponse(_Response):
        def __init__(
            self,
            content: Any = None,
            status_code: int = 200,
            headers: Optional[Dict[str, str]] = None,
        ) -> None:
            super().__init__(content=content, status_code=status_code, media_type="application/json", headers=headers)

    class _StreamingResponse(_Response):
        def __init__(
            self,
            content: Any,
            status_code: int = 200,
            media_type: Optional[str] = None,
            headers: Optional[Dict[str, str]] = None,
        ) -> None:
            super().__init__(content=content, status_code=status_code, media_type=media_type, headers=headers)
            self.body_iterator = content

    fa_resp.JSONResponse = _JSONResponse  # type: ignore[attr-defined]
    fa_resp.Response = _Response  # type: ignore[attr-defined]
    fa_resp.StreamingResponse = _StreamingResponse  # type: ignore[attr-defined]
    _register("fastapi.responses", fa_resp)

    pyd_mod = types.ModuleType("pydantic")

    def _Field(default: Any = None, **_k: Any) -> Any:
        return default if default is not ... else None

    class _BaseModel:
        def __init__(self, **kwargs: Any) -> None:
            self.model_fields_set = set(kwargs.keys())
            for cls in reversed(type(self).__mro__):
                for attr_name in getattr(cls, "__annotations__", {}):
                    if hasattr(cls, attr_name) and not callable(getattr(cls, attr_name)):
                        setattr(self, attr_name, getattr(cls, attr_name))
                    elif not hasattr(self, attr_name):
                        setattr(self, attr_name, None)
            for k, v in kwargs.items():
                setattr(self, k, v)

        def model_dump(self, mode: str = "json") -> Dict[str, Any]:
            out: Dict[str, Any] = {}
            for k, v in self.__dict__.items():
                if k == "model_fields_set":
                    continue
                out[k] = v.value if hasattr(v, "value") else v
            return out

    pyd_mod.BaseModel = _BaseModel  # type: ignore[attr-defined]
    pyd_mod.ConfigDict = lambda **k: k  # type: ignore[attr-defined]
    pyd_mod.Field = _Field  # type: ignore[attr-defined]
    pyd_mod.ValidationInfo = object  # type: ignore[attr-defined]
    pyd_mod.field_validator = lambda *a, **k: (lambda fn: fn)  # type: ignore[attr-defined]
    pyd_mod.model_validator = lambda *a, **k: (lambda fn: fn)  # type: ignore[attr-defined]
    _register("pydantic", pyd_mod)

    return importlib.import_module("main"), True


class _FakeRequest:
    def __init__(self, token: Optional[str] = None, host: str = "127.0.0.1") -> None:
        self.headers = {"authorization": f"Bearer {token}"} if token else {}
        self.client = types.SimpleNamespace(host=host)


class _FakeUploadFile:
    def __init__(self, filename: str, data: bytes) -> None:
        self.filename = filename
        self._data = data

    async def read(self) -> bytes:
        return self._data


def _sample_project_payload(
    *,
    project_id: str = "proj-alpha-01",
    title: str = "Supersonic Nozzle Study",
    velocity: float = 12.5,
    extra_notes: str = "",
) -> dict:
    return {
        "id": project_id,
        "title": title,
        "titleEn": title,
        "field": "CFD",
        "abstractEn": f"Multi-tenant CAE study ({extra_notes})" if extra_notes else "Multi-tenant CAE study",
        "domainGeometry": "Nozzle 2D/3D",
        "material": "Air (Ideal Gas)",
        "solver": "OpenFOAM",
        "simulationInputs": {
            "inletVelocity": velocity,
            "temperature": 300.0,
            "turbulenceModel": "kOmegaSST",
        },
        "boundaryConditions": [
            {"id": "bc-inlet", "name": "inlet", "type": "velocityInlet", "value": velocity, "unit": "m/s"},
            {"id": "bc-outlet", "name": "outlet", "type": "pressureOutlet", "value": 0.0, "unit": "Pa"},
        ],
        "notes": extra_notes,
    }


def _run_async(coro):
    return asyncio.run(coro)


class TestDirective08ProjectsSaaS(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.app_main, cls.using_shims = _import_main_module()

    def setUp(self):
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.root_tmp = Path(self.tmp_dir.name)
        self.db_path = self.root_tmp / "directive08_saas.db"
        self.db_url = f"sqlite:///{self.db_path}"
        self.archive_dir = self.root_tmp / "archives"
        self.jobs_dir = self.root_tmp / "jobs"
        self.jobs_dir.mkdir(parents=True, exist_ok=True)

        self.repo = JobRepository(self.db_url)
        self.sec = EnterpriseSecurityService(self.repo.engine)
        with patch.dict(os.environ, {"NASEER_S3_BUCKET": ""}):
            self.storage = ObjectStorageService(local_archive_dir=str(self.archive_dir))
        self.store = ProjectStoreService(self.repo.engine, object_storage=self.storage)

        # Provision Workspace A (default workspace) + Admin A + Engineer A
        self.admin_a, self.token_a = self.sec.bootstrap_admin(
            email="admin_a@alpha-aero.io",
            full_name="Alpha Admin",
            password="AlphaStrongPassword!2026",
            workspace_name="Alpha Aerospace",
        )
        self.ws_a = self.admin_a["workspace_id"]
        self.eng_a = self.sec.create_user(
            email="eng_a@alpha-aero.io",
            full_name="Alpha Engineer",
            password="AlphaEngPassword!2026",
            role="engineer",
            actor=self.admin_a,
            workspace_id=self.ws_a,
        )
        _, self.token_eng_a = self.sec.authenticate("eng_a@alpha-aero.io", "AlphaEngPassword!2026")

        # Provision separate Workspace B + Admin B in the real database
        self.ws_b = "ws-beta-propulsion"
        if self.sec._use_sqlalchemy:
            from enterprise_security import Workspace

            with self.sec.SessionLocal() as session:
                session.add(Workspace(id=self.ws_b, name="Beta Propulsion", slug="beta-propulsion"))
                session.commit()
        else:
            with self.sec._sqlite_conn() as conn:
                conn.execute(
                    "INSERT INTO cae_workspaces (id, name, slug, created_at) VALUES (?, ?, ?, ?)",
                    (self.ws_b, "Beta Propulsion", "beta-propulsion", "2026-01-01T00:00:00+00:00"),
                )
                conn.commit()

        self.admin_b = self.sec.create_user(
            email="admin_b@beta-prop.io",
            full_name="Beta Admin",
            password="BetaStrongPassword!2026",
            role="admin",
            actor=self.admin_a,
            workspace_id=self.ws_b,
        )
        _, self.token_b = self.sec.authenticate("admin_b@beta-prop.io", "BetaStrongPassword!2026")

        # Swap module-level singletons cleanly for real main.py route execution
        self._orig_repo = self.app_main.job_repository
        self._orig_sec = self.app_main.security_service
        self._orig_storage = self.app_main.object_storage
        self._orig_store = self.app_main.project_store
        self.app_main.job_repository = self.repo
        self.app_main.security_service = self.sec
        self.app_main.object_storage = self.storage
        self.app_main.project_store = self.store

        self.env_patcher = patch.dict(
            os.environ,
            {
                "NASEER_AUTH_MODE": "enforced",
                "NASEER_S3_BUCKET": "",
                "NASEER_JOB_DIR": str(self.jobs_dir),
            },
        )
        self.env_patcher.start()

    def tearDown(self):
        self.env_patcher.stop()
        self.app_main.job_repository = self._orig_repo
        self.app_main.security_service = self._orig_sec
        self.app_main.object_storage = self._orig_storage
        self.app_main.project_store = self._orig_store
        if hasattr(self.repo.engine, "dispose"):
            self.repo.engine.dispose()
        self.tmp_dir.cleanup()

    def _assert_http_error(self, exc_cm, expected_status: int, expected_code: Optional[str] = None) -> None:
        exc = exc_cm.exception
        self.assertEqual(getattr(exc, "status_code", None), expected_status, f"Got exception: {exc!r}")
        if expected_code is not None:
            self.assertEqual(getattr(exc, "code", None), expected_code)

    # ------------------------------------------------------------------
    # 1. Strict Multi-Tenant Isolation (Zero-IDOR across Projects, Jobs, Storage)
    # ------------------------------------------------------------------
    def test_01_multi_tenant_isolation_blocks_cross_workspace_access(self):
        m = self.app_main
        req_a = _FakeRequest(self.token_a)
        req_b = _FakeRequest(self.token_b)

        # Workspace A creates a project via real route handler
        save_res = m.save_workspace_project(
            m.SaveProjectRequest(
                project=_sample_project_payload(project_id="alpha-turbine", title="Alpha Turbine"),
                commit_message="Initial baseline",
            ),
            req_a,
        )
        proj_id = save_res["project"]["id"]
        rev_id = save_res["revision"]["id"]

        # Workspace A creates a job inside its own workspace
        case_dir = self.jobs_dir / "case_alpha_01"
        case_dir.mkdir(parents=True, exist_ok=True)
        (case_dir / "solver.log").write_text("FOAM converged\n", encoding="utf-8")
        task_id = "job-alpha-isolated-001"
        self.repo.create(
            task_id,
            {
                "project_id": proj_id,
                "workspace_id": self.ws_a,
                "status": "COMPLETED",
                "progress": 100,
                "solver": "simpleFoam",
                "result": {"case_directory": str(case_dir), "status": "completed"},
            },
        )

        # Workspace A sees its own project & job
        self.assertEqual(len(m.list_workspace_projects(req_a)["projects"]), 1)
        self.assertEqual(m.get_workspace_project(proj_id, req_a)["project"]["id"], proj_id)
        self.assertEqual(len(_run_async(m.list_jobs(req_a))["jobs"]), 1)
        self.assertEqual(_run_async(m.get_job_status(task_id, req_a))["task_id"], task_id)

        # Workspace B MUST NEVER see or mutate Workspace A's project, revisions, bundle, or job
        self.assertEqual(m.list_workspace_projects(req_b)["projects"], [])

        with self.assertRaises(ProjectStoreError) as ctx:
            m.get_workspace_project(proj_id, req_b)
        self._assert_http_error(ctx, 404, "PROJECT_NOT_FOUND")

        with self.assertRaises(ProjectStoreError) as ctx:
            m.list_workspace_project_revisions(proj_id, req_b)
        self._assert_http_error(ctx, 404, "PROJECT_NOT_FOUND")

        with self.assertRaises(ProjectStoreError) as ctx:
            m.restore_workspace_project_revision(proj_id, rev_id, req_b)
        self._assert_http_error(ctx, 404, "PROJECT_NOT_FOUND")

        with self.assertRaises(ProjectStoreError) as ctx:
            m.export_workspace_project_bundle(proj_id, req_b)
        self._assert_http_error(ctx, 404, "PROJECT_NOT_FOUND")

        with self.assertRaises(ProjectStoreError) as ctx:
            m.delete_workspace_project(proj_id, req_b)
        self._assert_http_error(ctx, 404, "PROJECT_NOT_FOUND")

        # Even if Workspace B attempts to save with Workspace A's exact project ID, Workspace A stays untouched
        collision = m.save_workspace_project(
            m.SaveProjectRequest(
                project=_sample_project_payload(project_id=proj_id, title="Beta Overwrite Attempt"),
            ),
            req_b,
        )
        self.assertNotEqual(collision["project"]["id"], proj_id)
        alpha_check = m.get_workspace_project(proj_id, req_a)
        self.assertEqual(alpha_check["project"]["title"], "Alpha Turbine")

        # Workspace B job endpoints must all return empty list / 404
        self.assertEqual(_run_async(m.list_jobs(req_b))["jobs"], [])
        for fn in (
            lambda: _run_async(m.get_job_status(task_id, req_b)),
            lambda: _run_async(m.cancel_job(task_id, req_b)),
            lambda: _run_async(m.verify_job_provenance(task_id, req_b)),
            lambda: _run_async(m.export_job_case_archive(task_id, req_b)),
            lambda: m.archive_job_to_object_storage(task_id, req_b),
        ):
            with self.assertRaises(m.HTTPException) as jctx:
                fn()
            self.assertEqual(jctx.exception.status_code, 404)

        # ObjectStorageService strict workspace prefix confinement
        self.storage.put_workspace_bytes(self.ws_a, "projects/alpha/rev_001.json", b'{"ok":true}')
        self.assertEqual(
            self.storage.get_workspace_bytes(self.ws_a, "projects/alpha/rev_001.json"),
            b'{"ok":true}',
        )
        with self.assertRaises(ObjectStorageError) as exc_traverse:
            self.storage.put_workspace_bytes(self.ws_b, "../ws-default/projects/alpha/rev_001.json", b"evil")
        self.assertEqual(exc_traverse.exception.status_code, 403)

        with self.assertRaises(ObjectStorageError) as exc_cross:
            self.storage.get_workspace_bytes(self.ws_b, f"workspaces/{self.ws_a}/projects/alpha/rev_001.json")
        self.assertEqual(exc_cross.exception.status_code, 403)

    # ------------------------------------------------------------------
    # 2. Project Lineage (Immutable Revisions) & Non-Destructive Restore
    # ------------------------------------------------------------------
    def test_02_project_lineage_and_non_destructive_restore(self):
        m = self.app_main
        req_eng = _FakeRequest(self.token_eng_a)

        # Save Rev 1 (velocity = 1.0)
        body1 = m.save_workspace_project(
            m.SaveProjectRequest(
                project=_sample_project_payload(project_id="pipe-lineage", title="Pipe Flow", velocity=1.0),
                commit_message="Baseline laminar velocity 1.0 m/s",
            ),
            req_eng,
        )
        self.assertEqual(body1["revision"]["revision_number"], 1)
        rev1_id = body1["revision"]["id"]
        self.assertEqual(len(body1["revision"]["sha256"]), 64)

        # Save Rev 2 (velocity = 5.0)
        body2 = m.save_workspace_project(
            m.SaveProjectRequest(
                project=_sample_project_payload(project_id="pipe-lineage", title="Pipe Flow", velocity=5.0),
                commit_message="Increased velocity to 5.0 m/s",
            ),
            req_eng,
        )
        self.assertEqual(body2["revision"]["revision_number"], 2)
        self.assertEqual(body2["revision"]["parent_revision_id"], rev1_id)

        # Restore Rev 1 -> must create Rev 3 non-destructively with velocity = 1.0
        body3 = m.restore_workspace_project_revision("pipe-lineage", rev1_id, req_eng)
        self.assertEqual(body3["revision"]["revision_number"], 3)
        self.assertEqual(body3["revision"]["parent_revision_id"], rev1_id)
        self.assertIn("#1", body3["revision"]["commit_message"])
        self.assertEqual(body3["project"]["simulationInputs"]["inletVelocity"], 1.0)

        # All 3 revisions remain intact and ordered newest-first with valid SHA-256 digests
        revs = m.list_workspace_project_revisions("pipe-lineage", req_eng)["revisions"]
        self.assertEqual([r["revision_number"] for r in revs], [3, 2, 1])
        self.assertEqual(revs[0]["sha256"], revs[2]["sha256"])
        self.assertNotEqual(revs[1]["sha256"], revs[2]["sha256"])

    # ------------------------------------------------------------------
    # 3. Workspace Storage Quota Enforcement & Reclamation
    # ------------------------------------------------------------------
    def test_03_workspace_quota_enforcement_rbac_and_reclamation(self):
        m = self.app_main
        req_admin = _FakeRequest(self.token_a)
        req_eng = _FakeRequest(self.token_eng_a)

        # Non-admin (engineer) MUST get 403 on PATCH /api/projects/quota
        with self.assertRaises(SecurityError) as dctx:
            m.update_workspace_quota_endpoint(m.UpdateWorkspaceQuotaRequest(quota_bytes=1024), req_eng)
        self.assertEqual(dctx.exception.status_code, 403)

        # Admin sets tight 2048-byte quota on Workspace A
        q_res = m.update_workspace_quota_endpoint(m.UpdateWorkspaceQuotaRequest(quota_bytes=2048), req_admin)
        self.assertEqual(q_res["quota"]["quota_bytes"], 2048)

        # Saving a project larger than 2048 bytes MUST fail with HTTP 413 QUOTA_EXCEEDED
        oversized = _sample_project_payload(
            project_id="huge-cfd",
            title="Oversized Project",
            extra_notes="X" * 3500,
        )
        with self.assertRaises(ProjectStoreError) as qctx:
            m.save_workspace_project(m.SaveProjectRequest(project=oversized), req_admin)
        self._assert_http_error(qctx, 413, "QUOTA_EXCEEDED")

        # Saving a compact project within 2048 bytes succeeds and increments real used_bytes
        compact = _sample_project_payload(project_id="compact-cfd", title="Compact")
        ok_save = m.save_workspace_project(m.SaveProjectRequest(project=compact), req_admin)
        self.assertGreater(ok_save["quota"]["used_bytes"], 0)
        self.assertLessEqual(ok_save["quota"]["used_bytes"], 2048)

        # Deleting the project reclaims storage quota back to 0
        del_res = m.delete_workspace_project("compact-cfd", req_admin)
        self.assertTrue(del_res["deleted"])
        self.assertEqual(del_res["quota"]["used_bytes"], 0)

    # ------------------------------------------------------------------
    # 4. Portable .naseer.zip Bundle Export/Import, SHA-256 & Security Guards
    # ------------------------------------------------------------------
    def test_04_portable_bundle_roundtrip_tamper_and_zipslip_rejection(self):
        m = self.app_main
        req_a = _FakeRequest(self.token_a)
        req_b = _FakeRequest(self.token_b)

        # Save 2 revisions so bundle contains project.json + rev_001.json + rev_002.json
        m.save_workspace_project(
            m.SaveProjectRequest(
                project=_sample_project_payload(project_id="wing-bundle", title="NACA0012 Wing", velocity=30.0)
            ),
            req_a,
        )
        m.save_workspace_project(
            m.SaveProjectRequest(
                project=_sample_project_payload(project_id="wing-bundle", title="NACA0012 Wing", velocity=45.0)
            ),
            req_a,
        )

        # Export .naseer.zip
        exp_resp = m.export_workspace_project_bundle("wing-bundle", req_a)
        self.assertIn(".naseer.zip", exp_resp.headers.get("Content-Disposition", ""))
        bundle_bytes = exp_resp.body

        with zipfile.ZipFile(io.BytesIO(bundle_bytes), "r") as zf:
            names = set(zf.namelist())
            self.assertIn("manifest.json", names)
            self.assertIn("project.json", names)
            self.assertIn("revisions/rev_001.json", names)
            self.assertIn("revisions/rev_002.json", names)
            manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
            self.assertEqual(manifest["format"], "NASEER_PROJECT_BUNDLE_V1")
            expected_proj_sha = hashlib.sha256(zf.read("project.json")).hexdigest()
            self.assertEqual(manifest["files"]["project.json"]["sha256"], expected_proj_sha)

        # Clean import into Workspace B succeeds with verified manifest & full 2-revision lineage
        imp_res = _run_async(
            m.import_project_bundle_endpoint(req_b, _FakeUploadFile("wing.naseer.zip", bundle_bytes))
        )
        self.assertTrue(imp_res["manifest_verified"])
        self.assertEqual(imp_res["imported_revisions"], 2)
        self.assertEqual(imp_res["project"]["title"], "NACA0012 Wing")

        # Tamper project.json without updating manifest.json -> HTTP 422 BUNDLE_CHECKSUM_MISMATCH
        tampered_buf = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(bundle_bytes), "r") as src_zf, zipfile.ZipFile(
            tampered_buf, "w", compression=zipfile.ZIP_DEFLATED
        ) as dst_zf:
            for item in src_zf.infolist():
                raw = src_zf.read(item.filename)
                if item.filename == "project.json":
                    raw = raw.replace(b"NACA0012 Wing", b"TAMPERED WING")
                dst_zf.writestr(item.filename, raw)

        with self.assertRaises(ProjectStoreError) as tctx:
            _run_async(
                m.import_project_bundle_endpoint(
                    req_b, _FakeUploadFile("tampered.naseer.zip", tampered_buf.getvalue())
                )
            )
        self._assert_http_error(tctx, 422, "BUNDLE_CHECKSUM_MISMATCH")

        # Craft zip-slip traversal bundle -> HTTP 400 INVALID_BUNDLE_PATH
        evil_buf = io.BytesIO()
        with zipfile.ZipFile(evil_buf, "w") as zf:
            zf.writestr("../escape.txt", b"zip slip payload")
        with self.assertRaises(ProjectStoreError) as sctx:
            _run_async(
                m.import_project_bundle_endpoint(req_b, _FakeUploadFile("evil.naseer.zip", evil_buf.getvalue()))
            )
        self._assert_http_error(sctx, 400, "INVALID_BUNDLE_PATH")

        # Craft symlink entry inside zip -> HTTP 400 INVALID_BUNDLE_SYMLINK
        sym_buf = io.BytesIO()
        with zipfile.ZipFile(sym_buf, "w") as zf:
            zi = zipfile.ZipInfo("project.json")
            zi.create_system = 3  # Unix
            zi.external_attr = 0o120777 << 16
            zf.writestr(zi, "/etc/passwd")
        with self.assertRaises(ProjectStoreError) as symctx:
            _run_async(
                m.import_project_bundle_endpoint(req_b, _FakeUploadFile("symlink.naseer.zip", sym_buf.getvalue()))
            )
        self._assert_http_error(symctx, 400, "INVALID_BUNDLE_SYMLINK")

    # ------------------------------------------------------------------
    # 5. Legacy SQLite Schema Migration & Express Proxy Route Check
    # ------------------------------------------------------------------
    def test_05_legacy_sqlite_migration_and_express_proxy_route(self):
        legacy_db = self.root_tmp / "legacy_cae.db"
        conn = sqlite3.connect(str(legacy_db))
        try:
            conn.execute(
                """
                CREATE TABLE cae_jobs (
                    id VARCHAR PRIMARY KEY,
                    project_id VARCHAR NOT NULL DEFAULT '',
                    case_id VARCHAR NOT NULL DEFAULT '',
                    solver VARCHAR NOT NULL DEFAULT '',
                    status VARCHAR NOT NULL DEFAULT 'QUEUED',
                    progress INTEGER NOT NULL DEFAULT 0,
                    payload_json TEXT NOT NULL DEFAULT '{}',
                    result_json TEXT,
                    error TEXT,
                    logs_json TEXT NOT NULL DEFAULT '[]',
                    artifacts_json TEXT NOT NULL DEFAULT '[]',
                    created_at DATETIME NOT NULL,
                    updated_at DATETIME NOT NULL,
                    started_at DATETIME,
                    completed_at DATETIME
                )
                """
            )
            conn.execute(
                """
                INSERT INTO cae_jobs (id, project_id, solver, status, progress, created_at, updated_at)
                VALUES ('legacy-task-01', 'legacy-proj', 'simpleFoam', 'COMPLETED', 100, '2026-01-01T00:00:00', '2026-01-01T00:00:00')
                """
            )
            conn.commit()
        finally:
            conn.close()

        # Initializing JobRepository must add workspace_id safely without dropping existing data
        migrated_repo = JobRepository(f"sqlite:///{legacy_db}")
        try:
            legacy_job = migrated_repo.get("legacy-task-01", workspace_id="ws-default")
            self.assertIsNotNone(legacy_job)
            self.assertEqual(legacy_job["workspace_id"], "ws-default")
            self.assertEqual(legacy_job["status"], "COMPLETED")

            # Another workspace cannot fetch the migrated default-workspace job
            self.assertIsNone(migrated_repo.get("legacy-task-01", workspace_id="ws-other"))

            # Creating a new scoped job in ws-other works cleanly
            migrated_repo.create(
                "new-task-02",
                {"project_id": "p2", "workspace_id": "ws-other", "status": "QUEUED", "solver": "CalculiX"},
            )
            self.assertIsNotNone(migrated_repo.get("new-task-02", workspace_id="ws-other"))
            self.assertIsNone(migrated_repo.get("new-task-02", workspace_id="ws-default"))
        finally:
            if hasattr(migrated_repo.engine, "dispose"):
                migrated_repo.engine.dispose()

        # Verify Express proxy mounts /api/projects
        server_ts = (Path(__file__).resolve().parent / "server.ts").read_text(encoding="utf-8")
        self.assertIn("'/api/projects'", server_ts)

    # ------------------------------------------------------------------
    # 6. Per-Project Collaborator Sharing (Viewer / Editor / Owner ACL)
    # ------------------------------------------------------------------
    def test_06_project_collaborator_roles_viewer_editor_owner_isolation(self):
        m = self.app_main

        # Provision a second engineer inside Workspace A
        self.sec.create_user(
            email="eng2_a@alpha-aero.io",
            full_name="Alpha Colleague",
            password="ColleagueStrongPassword!2026",
            role="engineer",
            actor=self.admin_a,
            workspace_id=self.ws_a,
        )
        _, token_eng2 = self.sec.authenticate("eng2_a@alpha-aero.io", "ColleagueStrongPassword!2026")

        req_owner = _FakeRequest(self.token_eng_a)
        req_colleague = _FakeRequest(token_eng2)

        # Owner creates a private project
        saved_v1 = m.save_workspace_project(
            m.SaveProjectRequest(
                project=_sample_project_payload(project_id="shared-combustor", title="Combustor Study", velocity=10.0),
                commit_message="Initial private draft",
            ),
            req_owner,
        )
        rev1_id = saved_v1["revision"]["id"]
        self.assertEqual(saved_v1["project"]["serverAccessRole"], "owner")

        # Uninvited workspace colleague CANNOT see or access owner's private project
        self.assertEqual(m.list_workspace_projects(req_colleague)["projects"], [])
        with self.assertRaises(ProjectStoreError) as ctx:
            m.get_workspace_project("shared-combustor", req_colleague)
        self._assert_http_error(ctx, 404, "PROJECT_NOT_FOUND")

        # Owner CANNOT invite a user from another workspace (Workspace B) -> 404 USER_NOT_IN_WORKSPACE
        with self.assertRaises(ProjectStoreError) as cross_ctx:
            m.invite_workspace_project_collaborator(
                "shared-combustor",
                m.ProjectCollaboratorInviteRequest(email="admin_b@beta-prop.io", role="viewer"),
                req_owner,
            )
        self._assert_http_error(cross_ctx, 404, "USER_NOT_IN_WORKSPACE")

        # Owner invites colleague as VIEWER
        inv_v = m.invite_workspace_project_collaborator(
            "shared-combustor",
            m.ProjectCollaboratorInviteRequest(email="eng2_a@alpha-aero.io", role="viewer"),
            req_owner,
        )
        self.assertEqual(len(inv_v["collaborators"]), 1)
        self.assertEqual(inv_v["collaborator"]["role"], "viewer")

        # Colleague (Viewer) now sees the project with serverAccessRole='viewer' and can read/export
        colleague_list = m.list_workspace_projects(req_colleague)["projects"]
        self.assertEqual(len(colleague_list), 1)
        self.assertEqual(colleague_list[0]["serverAccessRole"], "viewer")
        self.assertEqual(colleague_list[0]["serverCollaboratorCount"], 1)
        self.assertEqual(m.get_workspace_project("shared-combustor", req_colleague)["access_role"], "viewer")
        self.assertEqual(len(m.list_workspace_project_revisions("shared-combustor", req_colleague)["revisions"]), 1)
        self.assertTrue(len(m.export_workspace_project_bundle("shared-combustor", req_colleague).body) > 50)
        collab_view = m.list_workspace_project_collaborators("shared-combustor", req_colleague)
        self.assertFalse(collab_view["can_manage"])

        # Viewer MUST be blocked from saving edits, restoring revisions, deleting, or managing collaborators
        with self.assertRaises(ProjectStoreError) as v_save:
            m.save_workspace_project(
                m.SaveProjectRequest(
                    project=_sample_project_payload(project_id="shared-combustor", title="Combustor Study", velocity=99.0)
                ),
                req_colleague,
            )
        self._assert_http_error(v_save, 403, "PROJECT_WRITE_FORBIDDEN")

        with self.assertRaises(ProjectStoreError) as v_rest:
            m.restore_workspace_project_revision("shared-combustor", rev1_id, req_colleague)
        self._assert_http_error(v_rest, 403, "PROJECT_WRITE_FORBIDDEN")

        with self.assertRaises(ProjectStoreError) as v_del:
            m.delete_workspace_project("shared-combustor", req_colleague)
        self._assert_http_error(v_del, 403, "PROJECT_OWNER_REQUIRED")

        with self.assertRaises(ProjectStoreError) as v_esc:
            m.invite_workspace_project_collaborator(
                "shared-combustor",
                m.ProjectCollaboratorInviteRequest(email="eng2_a@alpha-aero.io", role="editor"),
                req_colleague,
            )
        self._assert_http_error(v_esc, 403, "COLLABORATOR_FORBIDDEN")

        # Owner upgrades colleague to EDITOR
        inv_e = m.invite_workspace_project_collaborator(
            "shared-combustor",
            m.ProjectCollaboratorInviteRequest(email="eng2_a@alpha-aero.io", role="editor"),
            req_owner,
        )
        self.assertEqual(inv_e["collaborator"]["role"], "editor")

        # Editor can now save Rev #2 and restore Rev #1 as Rev #3
        saved_v2 = m.save_workspace_project(
            m.SaveProjectRequest(
                project=_sample_project_payload(project_id="shared-combustor", title="Combustor Study", velocity=25.0),
                commit_message="Editor mesh velocity update",
            ),
            req_colleague,
        )
        self.assertEqual(saved_v2["revision"]["revision_number"], 2)
        self.assertEqual(saved_v2["project"]["serverAccessRole"], "editor")

        restored_v3 = m.restore_workspace_project_revision("shared-combustor", rev1_id, req_colleague)
        self.assertEqual(restored_v3["revision"]["revision_number"], 3)
        self.assertEqual(restored_v3["project"]["simulationInputs"]["inletVelocity"], 10.0)

        # Editor STILL cannot delete project or manage collaborators
        with self.assertRaises(ProjectStoreError) as e_del:
            m.delete_workspace_project("shared-combustor", req_colleague)
        self._assert_http_error(e_del, 403, "PROJECT_OWNER_REQUIRED")

        with self.assertRaises(ProjectStoreError) as e_inv:
            m.remove_workspace_project_collaborator("shared-combustor", "eng2_a@alpha-aero.io", req_colleague)
        self._assert_http_error(e_inv, 403, "COLLABORATOR_FORBIDDEN")

        # Owner revokes colleague -> colleague immediately loses access
        revoked = m.remove_workspace_project_collaborator("shared-combustor", "eng2_a@alpha-aero.io", req_owner)
        self.assertTrue(revoked["removed"])
        self.assertEqual(revoked["collaborators"], [])
        self.assertEqual(m.list_workspace_projects(req_colleague)["projects"], [])
        with self.assertRaises(ProjectStoreError) as after_ctx:
            m.get_workspace_project("shared-combustor", req_colleague)
        self._assert_http_error(after_ctx, 404, "PROJECT_NOT_FOUND")


if __name__ == "__main__":
    unittest.main()
