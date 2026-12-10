import ast, asyncio, io, os, sqlite3, subprocess, sys, tempfile, threading, time, unittest, zipfile
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from fastapi import HTTPException, UploadFile

import cae_repository, enterprise_security, main as main_app, universal_dispatcher as ud
from backend import design_optimizer, enterprise_saas_store, file_parser, physics_ai_surrogate, project_store
from cae_repository import JobRepository
from enterprise_security import EnterpriseSecurityService, SecurityError

ROOT = Path(__file__).resolve().parent


class TestWave2aHardening(unittest.TestCase):
    def test_01_sqlite_auto_close_wal_and_busy_timeout_all_6_stores(self) -> None:
        stores = (
            ("cae_repository.py", cae_repository, False),
            ("enterprise_security.py", enterprise_security, False),
            ("backend/design_optimizer.py", design_optimizer, True),
            ("backend/enterprise_saas_store.py", enterprise_saas_store, False),
            ("backend/physics_ai_surrogate.py", physics_ai_surrogate, False),
            ("backend/project_store.py", project_store, True),
        )
        for rel, mod, fk in stores:
            with self.subTest(store=rel):
                src = (ROOT / rel).read_text(encoding="utf-8")
                self.assertIn("_open_hardened_sqlite(", src)
                with tempfile.TemporaryDirectory() as td:
                    db = Path(td) / "s.db"
                    with mod._open_hardened_sqlite(str(db), foreign_keys=fk) as c:
                        self.assertEqual(str(c.execute("PRAGMA journal_mode;").fetchone()[0]).lower(), "wal")
                        self.assertEqual(int(c.execute("PRAGMA busy_timeout;").fetchone()[0]), 30000)
                        self.assertEqual(int(c.execute("PRAGMA foreign_keys;").fetchone()[0]), 1 if fk else 0)
                        c.execute("CREATE TABLE t (v TEXT)")
                        c.execute("INSERT INTO t VALUES ('ok')")
                    with self.assertRaises(sqlite3.ProgrammingError):
                        c.execute("SELECT 1")
                    dc = mod._open_hardened_sqlite(str(db), foreign_keys=fk)
                    try:
                        self.assertEqual(dc.execute("SELECT v FROM t").fetchone()["v"], "ok")
                    finally:
                        dc.close()

    def test_02_prod_bootstrap_requires_passcode_and_blocks_race(self) -> None:
        with tempfile.TemporaryDirectory() as td:
            repo = JobRepository(f"sqlite:///{(Path(td) / 'bp.db').as_posix()}")
            try:
                sec = EnterpriseSecurityService(repo.engine)
                for env_p in (
                    {"NASEER_ENV": "production", "NASEER_ADMIN_PASSCODE": ""},
                    {"NODE_ENV": "production", "NASEER_ADMIN_PASSCODE": ""},
                    {"NASEER_ENV": "production", "NASEER_ADMIN_PASSCODE": "CHANGE_ME_STRONG_123456"},
                ):
                    with patch.dict(os.environ, env_p, clear=False):
                        with self.assertRaises(SecurityError) as ex:
                            sec.bootstrap_admin(email="a@p.io", full_name="A", password="StrongPassword!2026", admin_passcode=env_p["NASEER_ADMIN_PASSCODE"])
                        self.assertEqual(ex.exception.status_code, 403)
                code = "X9#kP2!vL7$mQ4zW8r"
                with patch.dict(os.environ, {"NASEER_ENV": "production", "NASEER_ADMIN_PASSCODE": code}, clear=False):
                    u, tok = sec.bootstrap_admin(email="a@p.io", full_name="A", password="StrongPassword!2026", admin_passcode=code)
                    self.assertEqual(u["role"], "admin")
                    self.assertTrue(len(tok) > 20)
            finally:
                if repo.engine is not None:
                    repo.engine.dispose()

        for raw_mode in (False, True):
            with self.subTest(raw_sqlite=raw_mode), tempfile.TemporaryDirectory() as td:
                db = Path(td) / "race.db"
                repo = JobRepository(f"sqlite:///{db.as_posix()}")
                try:
                    sec = EnterpriseSecurityService(repo.engine)
                    if raw_mode:
                        if repo.engine is not None:
                            repo.engine.dispose()
                        sec._use_sqlalchemy, sec._sqlite_path = False, db
                        sec._init_sqlite_schema()
                        sec._ensure_default_workspace()
                    bar = threading.Barrier(8)
                    ok, c409, err = [], [], []
                    lk = threading.Lock()
                    def run(i: int) -> None:
                        bar.wait()
                        try:
                            u, _ = sec.bootstrap_admin(email=f"a{i}@r.io", full_name=f"A{i}", password="StrongPassword!2026")
                            with lk: ok.append(u["email"])
                        except SecurityError as e:
                            with lk: (c409 if e.status_code == 409 else err).append(e.status_code)
                        except Exception as e:
                            with lk: err.append(repr(e))
                    ts = [threading.Thread(target=run, args=(i,)) for i in range(8)]
                    for t in ts: t.start()
                    for t in ts: t.join(timeout=15)
                    self.assertEqual(err, [])
                    self.assertEqual(len(ok), 1)
                    self.assertEqual(len(c409), 7)
                finally:
                    if repo.engine is not None:
                        repo.engine.dispose()

    def test_03_xff_trusted_proxy_and_upload_quota(self) -> None:
        r_spoof = SimpleNamespace(headers={"x-forwarded-for": "127.0.0.1"}, client=SimpleNamespace(host="203.0.113.55"))
        self.assertEqual(main_app._extract_client_ip(r_spoof), "203.0.113.55")
        r_gw = SimpleNamespace(headers={"x-forwarded-for": "127.0.0.1, 198.51.100.77"}, client=SimpleNamespace(host="127.0.0.1"))
        self.assertEqual(main_app._extract_client_ip(r_gw), "198.51.100.77")
        self.assertIn("_extract_client_ip(http_request)", (ROOT / "main.py").read_text(encoding="utf-8"))

        with tempfile.TemporaryDirectory() as td:
            jdir, adir, db = Path(td) / "jobs", Path(td) / "arch", Path(td) / "q.db"
            adir.mkdir(parents=True)
            repo = JobRepository(f"sqlite:///{db.as_posix()}")
            try:
                sec = EnterpriseSecurityService(repo.engine)
                adm, tok = sec.bootstrap_admin(email="e@q.io", full_name="E", password="StrongPassword!2026")
                ws = adm["workspace_id"]
                class _DiskQuota:
                    def get_workspace_quota_status(self, w: str) -> dict:
                        u = main_app.object_storage.get_workspace_uploads_bytes(w)
                        return {"workspace_id": w, "quota_bytes": 2000, "used_bytes": u, "remaining_bytes": max(0, 2000 - u)}
                stl = b"solid b\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid b\n"
                s1, s2 = stl + b" " * 800, stl + b" " * 1600
                with (
                    patch.dict(os.environ, {"NASEER_JOB_DIR": str(jdir), "NASEER_AUTH_MODE": "enforced"}, clear=False),
                    patch.object(main_app, "security_service", sec),
                    patch.object(main_app, "project_store", _DiskQuota()),
                    patch.object(main_app.object_storage, "local_archive_dir", adir),
                ):
                    req = SimpleNamespace(headers={"authorization": f"Bearer {tok}"}, client=SimpleNamespace(host="127.0.0.1"))
                    r1 = asyncio.run(main_app.upload_model(req, file=UploadFile(filename="p1.stl", file=io.BytesIO(s1)), directives=""))
                    self.assertTrue(r1["success"])
                    self.assertEqual(main_app.object_storage.get_workspace_uploads_bytes(ws), len(s1))
                    with self.assertRaises(HTTPException) as over_exc:
                        asyncio.run(main_app.upload_model(req, file=UploadFile(filename="p2.stl", file=io.BytesIO(s2)), directives=""))
                    self.assertEqual(over_exc.exception.status_code, 413)
                    self.assertEqual(over_exc.exception.detail["code"], "WORKSPACE_QUOTA_EXCEEDED")
                    self.assertEqual(len(list((jdir / "uploads" / main_app._safe_workspace_segment(ws)).iterdir())), 1)
            finally:
                if repo.engine is not None:
                    repo.engine.dispose()

    def test_04_cad_confinement_calculix_injection_and_watchdog(self) -> None:
        tree = ast.parse((ROOT / "main.py").read_text(encoding="utf-8"), filename="main.py")
        calls = [n for n in ast.walk(tree) if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id == "_validate_request_cad_paths"]
        self.assertGreaterEqual(len(calls), 9)
        for n in calls:
            self.assertIn("workspace_id", {kw.arg for kw in n.keywords}, f"Missing workspace_id at main.py:{n.lineno}")

        with tempfile.TemporaryDirectory() as td:
            jdir = Path(td) / "jobs"
            (jdir / "uploads" / "ws-a").mkdir(parents=True)
            (jdir / "uploads" / "ws-b").mkdir(parents=True)
            own = jdir / "uploads" / "ws-a" / "ok.stl"; own.write_text("solid x\nendsolid x\n")
            oth = jdir / "uploads" / "ws-b" / "no.stl"; oth.write_text("solid x\nendsolid x\n")
            dbf = jdir / "cae.db"; dbf.write_bytes(b"SQLite")
            out = Path(td) / "ext.stl"; out.write_text("solid x\nendsolid x\n")
            with patch.dict(os.environ, {"NASEER_JOB_DIR": str(jdir)}, clear=False):
                self.assertEqual(ud._resolve_confined_worker_upload_path(str(own), workspace_id="ws-a"), own.resolve())
                for bad in (oth, dbf, out):
                    with self.assertRaises(ValueError):
                        ud._resolve_confined_worker_upload_path(str(bad), workspace_id="ws-a")

        self.assertEqual(ud._ccx_id_lines([1, 2, "3"]), "1,2,3\n")
        for h in (["1\n*INCLUDE,INPUT=/app/jobs/cae.db"], [0], [-2], [True]):
            with self.assertRaises(ValueError): ud._ccx_id_lines(h)
        ud._validate_calculix_inp_deck("*NODE\n1,0,0,0\n*STEP\n*STATIC\n*END STEP\n")
        for bd in ("*NODE\n*INCLUDE,INPUT=/etc/passwd\n", "*NODE\n*SYSTEM\nls\n", "*NODE\n*RESTART,READ\n"):
            with self.assertRaises(ValueError): ud._validate_calculix_inp_deck(bd)

        with tempfile.TemporaryDirectory() as td:
            t0 = time.monotonic()
            with self.assertRaises(subprocess.TimeoutExpired):
                ud._run_streaming_command([sys.executable, "-c", "import time; time.sleep(30)"], cwd=Path(td), timeout=1)
            self.assertLess(time.monotonic() - t0, 6.0)
            res = ud._run_streaming_command([sys.executable, "-c", "for i in range(5000): print(f'L{i}')"], cwd=Path(td), timeout=15)
            self.assertEqual(res.returncode, 0)
            ls = res.stdout.splitlines()
            self.assertLessEqual(len(ls), 4000)
            self.assertEqual(ls[-1], "L4999")

    def test_05_precice_zip_bomb_and_server_gateway(self) -> None:
        pc = (ROOT / "backend/precice_coupling.py").read_text(encoding="utf-8")
        popens = [n for n in ast.walk(ast.parse(pc)) if isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "Popen"]
        self.assertGreaterEqual(len(popens), 2)
        for n in popens: self.assertIn("start_new_session", {k.arg for k in n.keywords})
        self.assertIn("os.killpg(", pc)

        b1 = io.BytesIO()
        with zipfile.ZipFile(b1, "w") as z: z.writestr("../escape.stl", "solid x\nendsolid x\n")
        self.assertEqual(file_parser.parse_engineering_file(b1.getvalue(), "a.zip").get("status"), "error")
        b2 = io.BytesIO()
        with zipfile.ZipFile(b2, "w") as z:
            zi = zipfile.ZipInfo("ln.stl"); zi.external_attr = (0o120777 << 16); z.writestr(zi, "/etc/passwd")
        self.assertEqual(file_parser.parse_engineering_file(b2.getvalue(), "b.zip").get("status"), "error")
        b3 = io.BytesIO()
        with zipfile.ZipFile(b3, "w") as z:
            for i in range(505): z.writestr(f"f{i}.txt", "a")
        self.assertEqual(file_parser.parse_engineering_file(b3.getvalue(), "c.zip").get("status"), "error")

        st = (ROOT / "server.ts").read_text(encoding="utf-8")
        self.assertNotIn("upstream.arrayBuffer()", st)
        self.assertIn("upstream.body.getReader()", st)
        self.assertIn("PAYLOAD_TOO_LARGE", st)
        self.assertIn("req.socket?.remoteAddress", st)
        self.assertIn("process.env.NASEER_ENV === 'production' || process.env.NODE_ENV === 'production'", st)


if __name__ == "__main__":
    unittest.main()