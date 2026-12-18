"""Phase 3 Operational Resilience, Orphan Reaper, Storage Pruning & 3-Pool Cluster Tests."""

from __future__ import annotations

import contextlib
import os
import sqlite3
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

import yaml

from cae_repository import JobRepository
from enterprise_security import EnterpriseSecurityService
from object_storage import ObjectStorageService

try:
    from fastapi.testclient import TestClient
    import main as main_app_module

    HAS_TESTCLIENT = True
except Exception:  # pragma: no cover
    TestClient = None
    main_app_module = None
    HAS_TESTCLIENT = False


class Phase3OpsResilienceTests(unittest.TestCase):
    def test_01_reap_stale_jobs_utc_and_workspace_isolation(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir, contextlib.ExitStack() as es:
            db_path = Path(tmpdir) / "phase3_reaper.db"
            repo = JobRepository(f"sqlite:///{db_path.as_posix()}")
            es.callback(repo.engine.dispose)

            repo.create("job-stale-a", {"project_id": "p1", "workspace_id": "ws-a", "case_id": "c1", "status": "RUNNING", "progress": 35})
            repo.create("job-fresh-a", {"project_id": "p1", "workspace_id": "ws-a", "case_id": "c2", "status": "RUNNING", "progress": 10})
            repo.create("job-done-a", {"project_id": "p1", "workspace_id": "ws-a", "case_id": "c3", "status": "COMPLETED", "progress": 100})
            repo.create("job-stale-b", {"project_id": "p2", "workspace_id": "ws-b", "case_id": "c4", "status": "QUEUED", "progress": 0})

            old_ts = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
            conn = sqlite3.connect(db_path)
            try:
                conn.execute(
                    "UPDATE cae_jobs SET created_at = ?, updated_at = ? WHERE id IN ('job-stale-a', 'job-done-a', 'job-stale-b')",
                    (old_ts, old_ts),
                )
                conn.commit()
            finally:
                conn.close()

            preview = repo.reap_stale_jobs(older_than_seconds=1800, workspace_id="ws-a", dry_run=True)
            self.assertEqual(preview["reaped_count"], 1)
            self.assertEqual(preview["task_ids"], ["job-stale-a"])
            self.assertEqual(repo.get("job-stale-a")["status"], "RUNNING")

            applied = repo.reap_stale_jobs(older_than_seconds=1800, workspace_id="ws-a", dry_run=False)
            self.assertEqual(applied["reaped_count"], 1)
            self.assertEqual(applied["task_ids"], ["job-stale-a"])
            self.assertEqual(repo.get("job-stale-a")["status"], "FAILED")
            self.assertIsNotNone(repo.get("job-stale-a")["completed_at"])
            self.assertEqual(repo.get("job-fresh-a")["status"], "RUNNING")
            self.assertEqual(repo.get("job-done-a")["status"], "COMPLETED")
            self.assertEqual(repo.get("job-stale-b")["status"], "QUEUED")

    def test_02_api_reap_stale_and_storage_prune_rbac_and_audit(self) -> None:
        if not (HAS_TESTCLIENT and main_app_module is not None):
            self.skipTest("FastAPI TestClient not available")

        with tempfile.TemporaryDirectory() as tmpdir, contextlib.ExitStack() as es:
            db_path = Path(tmpdir) / "phase3_api.db"
            archive_dir = Path(tmpdir) / "archives"
            archive_dir.mkdir(parents=True, exist_ok=True)

            repo = JobRepository(f"sqlite:///{db_path.as_posix()}")
            es.callback(repo.engine.dispose)
            sec = EnterpriseSecurityService(repo.engine)
            _, tok = sec.bootstrap_admin(
                email="admin@phase3.io",
                full_name="Phase3 Admin",
                password="StrongPass!Phase3",
                workspace_name="Phase3WS",
            )
            actor = sec.resolve_actor(f"Bearer {tok}")
            ws_id = actor["workspace_id"]
            headers = {"Authorization": f"Bearer {tok}"}

            # Seed one stale job + one fresh job in caller workspace
            repo.create("t-orphan", {"project_id": "p1", "workspace_id": ws_id, "case_id": "c1", "status": "RUNNING", "progress": 25})
            repo.create("t-fresh", {"project_id": "p1", "workspace_id": ws_id, "case_id": "c2", "status": "RUNNING", "progress": 5})
            old_ts = (datetime.now(timezone.utc) - timedelta(hours=3)).isoformat()
            conn = sqlite3.connect(db_path)
            try:
                conn.execute("UPDATE cae_jobs SET created_at = ?, updated_at = ? WHERE id = 't-orphan'", (old_ts, old_ts))
                conn.commit()
            finally:
                conn.close()

            # Seed local archives: one old owned, one fresh owned, one old foreign
            old_owned = archive_dir / "t-orphan_20250101.zip"
            fresh_owned = archive_dir / "t-fresh_20261218.zip"
            old_foreign = archive_dir / "foreign-task_20250101.zip"
            old_owned.write_bytes(b"PK\x03\x04" + b"x" * 256)
            fresh_owned.write_bytes(b"PK\x03\x04" + b"y" * 128)
            old_foreign.write_bytes(b"PK\x03\x04" + b"z" * 128)
            old_mtime = time.time() - (45 * 86400)
            os.utime(old_owned, (old_mtime, old_mtime))
            os.utime(old_foreign, (old_mtime, old_mtime))

            storage = ObjectStorageService(local_archive_dir=str(archive_dir))

            with (
                patch.object(main_app_module, "job_repository", repo),
                patch.object(main_app_module, "security_service", sec),
                patch.object(main_app_module, "object_storage", storage),
                patch.dict(
                    os.environ,
                    {
                        "NASEER_RATE_LIMIT_ENABLED": "0",
                        "NASEER_AUTH_MODE": "enforced",
                        "NASEER_S3_BUCKET": "",
                    },
                ),
            ):
                client = TestClient(main_app_module.app)

                # Unauthenticated requests must be rejected
                self.assertEqual(client.post("/api/jobs/reap-stale", json={"older_than_seconds": 1800}).status_code, 401)
                self.assertEqual(client.post("/api/enterprise/storage/prune", json={"max_age_days": 30}).status_code, 401)

                # Reap stale jobs (dry run then execute)
                r_dry = client.post("/api/jobs/reap-stale", json={"older_than_seconds": 1800, "dry_run": True}, headers=headers)
                self.assertEqual(r_dry.status_code, 200)
                self.assertEqual(r_dry.json()["task_ids"], ["t-orphan"])

                r_exec = client.post("/api/jobs/reap-stale", json={"older_than_seconds": 1800, "dry_run": False}, headers=headers)
                self.assertEqual(r_exec.status_code, 200)
                self.assertEqual(r_exec.json()["reaped_count"], 1)
                self.assertEqual(repo.get("t-orphan")["status"], "FAILED")
                self.assertEqual(repo.get("t-fresh")["status"], "RUNNING")

                # Prune old archives (dry run then execute)
                p_dry = client.post("/api/enterprise/storage/prune", json={"max_age_days": 30, "dry_run": True}, headers=headers)
                self.assertEqual(p_dry.status_code, 200)
                self.assertEqual(p_dry.json()["pruned_archives"], ["t-orphan_20250101.zip"])
                self.assertTrue(old_owned.exists())

                p_exec = client.post("/api/enterprise/storage/prune", json={"max_age_days": 30, "dry_run": False}, headers=headers)
                self.assertEqual(p_exec.status_code, 200)
                self.assertEqual(p_exec.json()["pruned_count"], 1)
                self.assertEqual(p_exec.json()["freed_bytes"], 260)
                self.assertFalse(old_owned.exists())
                self.assertTrue(fresh_owned.exists())
                self.assertTrue(old_foreign.exists())

                actions = {entry["action"] for entry in sec.list_audit_logs(limit=20, workspace_id=ws_id)}
                self.assertIn("simulation.reap_stale", actions)
                self.assertIn("storage.prune_archives", actions)

    def test_03_cluster_compose_aligns_with_three_isolated_pools(self) -> None:
        compose = yaml.safe_load(Path("docker-compose.cluster.yml").read_text(encoding="utf-8"))
        services = compose["services"]
        expected = {
            "worker-fast": ("queue_fast", "fast@%h"),
            "worker": ("queue_standard,celery", "standard@%h"),
            "worker-heavy": ("queue_heavy", "heavy@%h"),
        }
        for svc_name, (queue_arg, node_arg) in expected.items():
            self.assertIn(svc_name, services, f"Missing service {svc_name} in docker-compose.cluster.yml")
            svc = services[svc_name]
            cmd = svc["command"]
            self.assertIn("-Ofair", cmd)
            self.assertIn("--prefetch-multiplier=1", cmd)
            self.assertIn(queue_arg, cmd)
            self.assertIn(node_arg, cmd)
            self.assertIn("mem_limit", svc)
            self.assertIn("cpus", svc)
            self.assertIn("shm_size", svc)


if __name__ == "__main__":
    unittest.main()
