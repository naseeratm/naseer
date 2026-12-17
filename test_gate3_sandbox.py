import os
import unittest
from pathlib import Path
import universal_dispatcher as ud

ROOT = Path(__file__).resolve().parent


class TestGate3SandboxAndResourceHardening(unittest.TestCase):
    def test_01_dockerfiles_enforce_non_root_and_drop_sudo(self) -> None:
        api_df = (ROOT / "Dockerfile.api").read_text("utf-8")
        wrk_df = (ROOT / "Dockerfile.worker").read_text("utf-8")
        self.assertIn("USER naseer:naseer", api_df)
        self.assertIn("PYTHONDONTWRITEBYTECODE=1", api_df)
        self.assertIn("USER naseer:naseer", wrk_df)
        self.assertIn("PYTHONDONTWRITEBYTECODE=1", wrk_df)
        self.assertIn("apt-get purge -y --auto-remove sudo", wrk_df)

    def test_02_compose_files_enforce_airgap_caps_and_limits(self) -> None:
        for fname, internal_net in (
            ("docker-compose.yml", "cae_internal"),
            ("docker-compose.production.yml", "naseer_internal"),
        ):
            txt = (ROOT / fname).read_text("utf-8").replace("\r\n", "\n")
            self.assertNotIn("OMPI_ALLOW_RUN_AS_ROOT", txt, f"{fname} must not run OpenMPI as root")
            self.assertIn("no-new-privileges:true", txt)
            self.assertIn("cap_drop:\n      - ALL", txt)
            self.assertIn("pids_limit: 256", txt)
            self.assertIn("fsize: 2147483648", txt)
            self.assertIn("core: 0", txt)
            self.assertIn("jobs-init:", txt)
            self.assertIn(f"{internal_net}:\n    driver: bridge\n    internal: true", txt)

    def test_03_celery_recycling_and_solver_rlimit_hook(self) -> None:
        self.assertGreater(int(ud.celery_app.conf.worker_max_memory_per_child or 0), 0)
        self.assertGreater(int(ud.celery_app.conf.worker_max_tasks_per_child or 0), 0)
        self.assertTrue(callable(ud.get_solver_preexec_fn))
        fn = ud.get_solver_preexec_fn()
        if os.name == "posix":
            self.assertTrue(callable(fn))
        else:
            self.assertIsNone(fn)
        ud_src = (ROOT / "universal_dispatcher.py").read_text("utf-8")
        self.assertGreaterEqual(ud_src.count("preexec_fn=get_solver_preexec_fn()"), 6)


if __name__ == "__main__":
    unittest.main()
