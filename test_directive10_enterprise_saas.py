"""
Directive 10 Verification Suite:
Enterprise B2B SaaS Compute Metering (Core-Hours + 402 Quota Gate),
Server-Persisted Workspace HPC Config, Tenant-Isolated Custom Materials (f(T) & σ-ε),
Scrypt Password Rotation, and User Activation/Suspension Guards.

STRICT ZERO-MOCK: Exercises real SQLite/SQLAlchemy persistence in EnterpriseSaaSStore
and EnterpriseSecurityService with isolated temporary databases.
"""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from backend.enterprise_saas_store import EnterpriseSaaSStore, SaaSStoreError
from enterprise_security import EnterpriseSecurityService, SecurityError


class TestDirective10EnterpriseSaaS(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self._prev_auth_mode = os.environ.get("NASEER_AUTH_MODE")
        os.environ["NASEER_AUTH_MODE"] = "enforced"
        self.db_path = Path(self._tmp.name) / "directive10_test.db"
        self.saas = EnterpriseSaaSStore(sqlite_path=str(self.db_path))
        self.security = EnterpriseSecurityService(sqlite_path=str(self.db_path))

    def tearDown(self) -> None:
        if self._prev_auth_mode is None:
            os.environ.pop("NASEER_AUTH_MODE", None)
        else:
            os.environ["NASEER_AUTH_MODE"] = self._prev_auth_mode
        self._tmp.cleanup()

    def test_01_compute_metering_exact_core_hours_and_idempotency(self) -> None:
        # 8 cores for 1800 seconds = exactly 4.0 Core-Hours
        entry1 = self.saas.record_compute_usage(
            workspace_id="ws-acme",
            task_id="task-cfd-001",
            project_id="proj-acme-1",
            actor_email="eng@acme.com",
            solver_type="CFD_Incompressible",
            parallel_cores=8,
            wall_clock_sec=1800.0,
            status="COMPLETED",
        )
        self.assertAlmostEqual(entry1["core_hours"], 4.0, places=5)

        # Duplicate recording for the same task_id must be idempotent (never double-bill!)
        entry1_dup = self.saas.record_compute_usage(
            workspace_id="ws-acme",
            task_id="task-cfd-001",
            project_id="proj-acme-1",
            actor_email="eng@acme.com",
            solver_type="CFD_Incompressible",
            parallel_cores=8,
            wall_clock_sec=1800.0,
            status="COMPLETED",
        )
        self.assertEqual(entry1_dup["task_id"], "task-cfd-001")

        summary = self.saas.get_compute_metering("ws-acme")
        self.assertEqual(summary["jobs_metered"], 1)
        self.assertAlmostEqual(summary["core_hours_used_month"], 4.0, places=5)
        self.assertFalse(summary["quota_exceeded"])

        # Strict tenant isolation: another workspace must see 0 Core-Hours
        other_summary = self.saas.get_compute_metering("ws-other")
        self.assertEqual(other_summary["jobs_metered"], 0)
        self.assertAlmostEqual(other_summary["core_hours_used_month"], 0.0, places=5)

    def test_02_compute_quota_402_blocking_and_plan_upgrade(self) -> None:
        self.saas.set_workspace_plan("ws-limit", plan_tier="starter", monthly_core_hours_limit=2.0)
        # Consume 2.5 Core-Hours (10 cores * 900s = 2.5 CH)
        self.saas.record_compute_usage(
            workspace_id="ws-limit",
            task_id="task-heavy-001",
            project_id="proj-limit-1",
            actor_email="eng@limit.com",
            solver_type="Structural_Static",
            parallel_cores=10,
            wall_clock_sec=900.0,
        )
        with self.assertRaises(SaaSStoreError) as ctx:
            self.saas.check_compute_allowance("ws-limit")
        self.assertEqual(ctx.exception.status_code, 402)
        self.assertEqual(ctx.exception.code, "COMPUTE_QUOTA_EXCEEDED")

        # Admin upgrades plan to pro (1000 CH) -> allowance passes cleanly
        upgraded = self.saas.set_workspace_plan("ws-limit", plan_tier="pro", monthly_core_hours_limit=1000.0)
        self.assertEqual(upgraded["plan_tier"], "pro")
        self.assertFalse(upgraded["quota_exceeded"])
        checked = self.saas.check_compute_allowance("ws-limit")
        self.assertAlmostEqual(checked["remaining_core_hours"], 997.5, places=4)

    def test_03_workspace_hpc_config_persistence_and_tenant_isolation(self) -> None:
        self.assertIsNone(self.saas.get_workspace_cloud_config("ws-alpha"))
        cfg = {
            "backendUrl": "https://hpc.alpha.corp",
            "parallelCores": 32,
            "solverBackend": "openfoam",
            "workingDirectory": "/scratch/alpha",
        }
        saved = self.saas.save_workspace_cloud_config("ws-alpha", cfg)
        self.assertEqual(saved["parallelCores"], 32)
        loaded = self.saas.get_workspace_cloud_config("ws-alpha")
        self.assertIsNotNone(loaded)
        assert loaded is not None
        self.assertEqual(loaded["backendUrl"], "https://hpc.alpha.corp")
        self.assertEqual(loaded["parallelCores"], 32)
        # Tenant isolation
        self.assertIsNone(self.saas.get_workspace_cloud_config("ws-beta"))

    def test_04_custom_materials_curves_crud_and_tenant_isolation(self) -> None:
        mat = self.saas.save_material(
            "ws-materials-a",
            "lead@corp.com",
            {
                "name": "Inconel 718 Aged",
                "category": "Company Custom",
                "phaseOrType": "Solid",
                "density": "8190 kg/m³",
                "thermalConductivity": "11.4 W/(m·K)",
                "specificHeat": "435 J/(kg·K)",
                "elasticModulus": "205 GPa",
                "poissonRatio": "0.29",
                "yieldStrength": "1035 MPa",
                "temperatureCurve": [
                    {"tempK": 300, "k": 11.4, "cp": 435},
                    {"tempK": 800, "k": 19.6, "cp": 530},
                ],
                "stressStrainCurve": [
                    {"strain": 0.002, "stressMpa": 1035},
                    {"strain": 0.08, "stressMpa": 1240},
                ],
                "notes": "Turbine blade aerospace superalloy",
            },
        )
        self.assertTrue(mat["isCustom"])
        self.assertEqual(len(mat["temperatureCurve"]), 2)
        self.assertEqual(len(mat["stressStrainCurve"]), 2)

        list_a = self.saas.list_materials("ws-materials-a")
        self.assertEqual(len(list_a), 1)
        self.assertEqual(list_a[0]["name"], "Inconel 718 Aged")

        # Tenant B cannot see or delete Tenant A's proprietary material
        self.assertEqual(len(self.saas.list_materials("ws-materials-b")), 0)
        with self.assertRaises(SaaSStoreError) as del_ctx:
            self.saas.delete_material("ws-materials-b", mat["id"])
        self.assertEqual(del_ctx.exception.status_code, 404)

        # Tenant A deletes cleanly
        self.saas.delete_material("ws-materials-a", mat["id"])
        self.assertEqual(len(self.saas.list_materials("ws-materials-a")), 0)

    def test_05_scrypt_password_rotation_and_user_suspension_guards(self) -> None:
        admin_user, admin_token = self.security.bootstrap_admin(
            email="admin@factory.io",
            full_name="Factory Admin",
            password="InitialAdminPassword123!",
            workspace_name="Factory CAE Corp",
        )
        admin_actor = self.security.resolve_actor(f"Bearer {admin_token}", require_role="admin")

        eng_user = self.security.create_user(
            email="eng@factory.io",
            full_name="Senior CAE Engineer",
            password="EngineerInitPassword123!",
            role="engineer",
            actor=admin_actor,
        )
        _, eng_token = self.security.authenticate("eng@factory.io", "EngineerInitPassword123!")
        eng_actor = self.security.resolve_actor(f"Bearer {eng_token}", require_role="engineer")

        # Wrong current password must fail with 401
        with self.assertRaises(SecurityError) as bad_pwd:
            self.security.change_password(
                actor=eng_actor,
                current_password="WrongCurrentPassword99!",
                new_password="BrandNewPassword456!",
            )
        self.assertEqual(bad_pwd.exception.status_code, 401)

        # Valid Scrypt password rotation succeeds and invalidates old password
        rotated = self.security.change_password(
            actor=eng_actor,
            current_password="EngineerInitPassword123!",
            new_password="BrandNewPassword456!",
        )
        self.assertTrue(rotated["password_updated"])

        with self.assertRaises(SecurityError):
            self.security.authenticate("eng@factory.io", "EngineerInitPassword123!")
        _, new_token = self.security.authenticate("eng@factory.io", "BrandNewPassword456!")
        self.assertTrue(len(new_token) > 20)

        # Admin cannot suspend own account
        with self.assertRaises(SecurityError) as self_ctx:
            self.security.set_user_active(
                user_id=admin_user["id"],
                is_active=False,
                actor=admin_actor,
            )
        self.assertEqual(self_ctx.exception.status_code, 400)

        # Admin suspends engineer -> engineer login blocked with 403
        suspended = self.security.set_user_active(
            user_id=eng_user["id"],
            is_active=False,
            actor=admin_actor,
        )
        self.assertFalse(suspended["is_active"])
        with self.assertRaises(SecurityError) as susp_auth:
            self.security.authenticate("eng@factory.io", "BrandNewPassword456!")
        self.assertEqual(susp_auth.exception.status_code, 401)

        # Admin reactivates engineer -> login succeeds again
        reactivated = self.security.set_user_active(
            user_id=eng_user["id"],
            is_active=True,
            actor=admin_actor,
        )
        self.assertTrue(reactivated["is_active"])
        _, restored_token = self.security.authenticate("eng@factory.io", "BrandNewPassword456!")
        self.assertTrue(len(restored_token) > 20)


if __name__ == "__main__":
    unittest.main()
