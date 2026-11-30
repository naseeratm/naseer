import tempfile
import time
import unittest
from pathlib import Path

from enterprise_security import EnterpriseSecurityService, SecurityError
from universal_dispatcher import (
    _apply_openfoam_temperature_curve,
    _build_calculix_material_cards,
)


class Directive11HardeningAndCurvesTests(unittest.TestCase):
    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.db_path = str(Path(self._tmp.name) / "test_enterprise_d11.db")
        self.sec = EnterpriseSecurityService(sqlite_path=self.db_path)

    def tearDown(self):
        self._tmp.cleanup()

    def test_express_proxy_forwards_materials_route(self):
        server_ts = Path("server.ts").read_text(encoding="utf-8")
        self.assertIn("'/api/materials'", server_ts)
        self.assertIn("proxyToFastApi", server_ts)

    def test_calculix_tabular_plasticity_and_temperature_curves_with_injection_guard(self):
        payload = {
            "material": {
                "name": "Ti-6Al-4V Custom",
                "stressStrainCurve": [
                    {"strain": 0.008, "stressMPa": 880},
                    {"strain": 0.050, "stressMPa": 960},
                    {"strain": 0.120, "stressMPa": 1030},
                    # Malicious solver deck injection row MUST be silently discarded
                    {"strain": "0.2\n*SYSTEM\nrm -rf /", "stressMPa": 1100},
                    {"strain": float("nan"), "stressMPa": 1200},
                ],
                "temperatureCurve": [
                    {"tempK": 300, "k": 6.7, "cp": 526},
                    {"tempK": 700, "k": 11.4, "cp": 610},
                    {"tempK": "bad\n*STEP", "k": 999},
                ],
            }
        }
        cards, meta = _build_calculix_material_cards(
            payload,
            mat_name="TI64",
            E=1.14e11,
            nu=0.34,
            density=4430.0,
            k_cond=6.7,
            cp_solid=526.0,
            alpha_exp=8.6e-6,
            is_thermal_only=False,
            is_coupled_ts=True,
        )
        joined = "\n".join(cards)
        self.assertTrue(meta["requires_nlgeom"])
        self.assertEqual(meta["material_model"], "tabular_plastic")
        self.assertEqual(meta["tabular_plasticity_points"], 3)
        self.assertEqual(meta["temperature_curve_k_points"], 2)
        self.assertEqual(meta["temperature_curve_cp_points"], 2)
        self.assertIn("*PLASTIC\n8.8e+08,0\n9.6e+08,0.042\n1.03e+09,0.112", joined)
        self.assertIn("*CONDUCTIVITY\n6.7,300\n11.4,700", joined)
        self.assertIn("*SPECIFIC HEAT\n526,300\n610,700", joined)
        self.assertNotIn("*SYSTEM", joined)
        self.assertNotIn("*STEP", joined)

    def test_openfoam_temperature_curve_interpolation(self):
        fluid = {"rho": 998.0, "mu": 1.0e-3, "nu": 1.0e-6, "cp": 4182.0, "prandtl": 7.0, "beta": 2.1e-4}
        payload = {
            "material": {
                "name": "Thermal Oil f(T)",
                "temperatureCurve": [
                    {"tempK": 300, "density": 880.0, "viscosity": 0.040, "cp": 1900.0, "k": 0.14},
                    {"tempK": 400, "density": 820.0, "viscosity": 0.010, "cp": 2100.0, "k": 0.12},
                    {"tempK": "inf", "density": 9999.0},
                ],
            }
        }
        res = _apply_openfoam_temperature_curve(payload, fluid, 350.0)
        self.assertTrue(res["applied"])
        self.assertEqual(res["points_count"], 2)
        self.assertAlmostEqual(fluid["rho"], 850.0, places=5)
        self.assertAlmostEqual(fluid["mu"], 0.025, places=6)
        self.assertAlmostEqual(fluid["cp"], 2000.0, places=5)
        self.assertAlmostEqual(fluid["k"], 0.13, places=5)
        self.assertAlmostEqual(fluid["nu"], 0.025 / 850.0, places=8)
        self.assertAlmostEqual(fluid["prandtl"], (2000.0 * 0.025) / 0.13, places=4)

    def test_login_rate_limiting_429_and_reset_on_success(self):
        self.sec.max_login_failures = 3
        self.sec.bootstrap_admin(
            email="admin@factory.io",
            full_name="Factory Admin",
            password="CorrectPassword123!",
            workspace_name="Factory A",
            ip_address="10.0.0.10",
        )
        for _ in range(3):
            with self.assertRaises(SecurityError) as ctx:
                self.sec.authenticate("admin@factory.io", "WrongPassword999!", ip_address="10.0.0.10")
            self.assertEqual(ctx.exception.status_code, 401)

        # 4th attempt MUST be blocked with HTTP 429 even if password is correct
        with self.assertRaises(SecurityError) as ctx429:
            self.sec.authenticate("admin@factory.io", "CorrectPassword123!", ip_address="10.0.0.10")
        self.assertEqual(ctx429.exception.status_code, 429)

        # Different IP still succeeds cleanly
        user, token = self.sec.authenticate("admin@factory.io", "CorrectPassword123!", ip_address="10.0.0.11")
        self.assertEqual(user["email"], "admin@factory.io")
        self.assertTrue(len(token) > 20)

        audit_actions = [entry["action"] for entry in self.sec.list_audit_logs(limit=20)]
        self.assertIn("auth.rate_limited", audit_actions)

    def test_logout_revokes_jwt_immediately(self):
        _, token = self.sec.bootstrap_admin(
            email="lead@turbine.io",
            full_name="Lead Engineer",
            password="StrongPassword2026!",
            workspace_name="Turbine Corp",
        )
        actor = self.sec.verify_access_token(token)
        self.assertTrue(actor["authenticated"])
        self.assertTrue(bool(actor.get("jti")))

        rev = self.sec.revoke_token(f"Bearer {token}", ip_address="192.168.1.5")
        self.assertTrue(rev["revoked"])

        # Replaying the exact same JWT MUST fail with HTTP 401
        with self.assertRaises(SecurityError) as ctx:
            self.sec.verify_access_token(token)
        self.assertEqual(ctx.exception.status_code, 401)

        audit_actions = [entry["action"] for entry in self.sec.list_audit_logs(limit=10)]
        self.assertIn("auth.logout", audit_actions)

    def test_admin_password_reset_tenant_isolation_and_token_invalidation(self):
        admin, admin_token = self.sec.bootstrap_admin(
            email="admin@plant-a.io",
            full_name="Plant A Admin",
            password="AdminPassword2026!",
            workspace_name="Plant A",
        )
        admin_actor = self.sec.verify_access_token(admin_token)
        eng = self.sec.create_user(
            email="eng@plant-a.io",
            full_name="Engineer A",
            password="OldEngPassword123!",
            role="engineer",
            actor=admin_actor,
        )
        _, eng_old_token = self.sec.authenticate("eng@plant-a.io", "OldEngPassword123!")
        self.assertEqual(self.sec.verify_access_token(eng_old_token)["email"], "eng@plant-a.io")

        # Non-admin CANNOT reset password (HTTP 403)
        eng_actor = self.sec.verify_access_token(eng_old_token)
        with self.assertRaises(SecurityError) as ctx403:
            self.sec.admin_reset_password(
                user_id=eng["id"],
                new_password="HijackedPassword99!",
                actor=eng_actor,
            )
        self.assertEqual(ctx403.exception.status_code, 403)

        # Admin from a DIFFERENT workspace CANNOT reset Plant A's engineer (HTTP 404)
        foreign_admin = {
            "sub": "usr-foreign",
            "email": "admin@plant-b.io",
            "role": "admin",
            "workspace_id": "ws-plant-b",
            "authenticated": True,
        }
        with self.assertRaises(SecurityError) as ctx404:
            self.sec.admin_reset_password(
                user_id=eng["id"],
                new_password="CrossTenantHack99!",
                actor=foreign_admin,
            )
        self.assertEqual(ctx404.exception.status_code, 404)

        # Same-workspace Admin resets password cleanly
        reset_res = self.sec.admin_reset_password(
            user_id=eng["id"],
            new_password="NewSecurePassword789!",
            actor=admin_actor,
            ip_address="10.1.1.2",
        )
        self.assertTrue(reset_res["password_reset"])
        self.assertTrue(reset_res["tokens_revoked"])

        # Pre-reset JWT MUST be rejected immediately (HTTP 401)
        with self.assertRaises(SecurityError) as ctx_old:
            self.sec.verify_access_token(eng_old_token)
        self.assertEqual(ctx_old.exception.status_code, 401)

        # Old password rejected, new password succeeds and yields a valid fresh JWT
        with self.assertRaises(SecurityError):
            self.sec.authenticate("eng@plant-a.io", "OldEngPassword123!")

        time.sleep(0.002)
        _, eng_new_token = self.sec.authenticate("eng@plant-a.io", "NewSecurePassword789!")
        self.assertEqual(self.sec.verify_access_token(eng_new_token)["email"], "eng@plant-a.io")


if __name__ == "__main__":
    unittest.main()
