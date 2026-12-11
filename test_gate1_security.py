import asyncio, os, unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from enterprise_security import SecurityError
import main as main_app

ROOT = Path(__file__).resolve().parent

class TestGate1SecurityClosure(unittest.TestCase):
    def test_01_cluster_status_and_deploy_pack_enforce_auth_in_enforced_mode(self) -> None:
        req = SimpleNamespace(headers={})
        with patch.dict(os.environ, {"NASEER_AUTH_MODE": "enforced"}, clear=False):
            with self.assertRaises(SecurityError) as ctx1:
                asyncio.run(main_app.cluster_status(req))
            self.assertEqual(getattr(ctx1.exception, "status_code", ctx1.exception.args[0]), 401)
            with self.assertRaises(SecurityError) as ctx2:
                main_app.download_enterprise_deploy_pack("enterprise-compose", req)
            self.assertEqual(getattr(ctx2.exception, "status_code", ctx2.exception.args[0]), 401)

    def test_02_express_gateway_protects_status_and_deploy_routes(self) -> None:
        srv = (ROOT / "server.ts").read_text("utf-8")
        for route, role in (
            ("'/api/implementation-checklist'", "'admin'"),
            ("'/api/cloud/status'", "'viewer'"),
            ("'/api/cluster/status'", "'viewer'"),
            ("'/api/cluster/compose-file'", "'admin'"),
            ("'/api/cluster/deploy-script'", "'admin'"),
        ):
            idx = srv.find(route)
            self.assertNotEqual(idx, -1, f"Missing route {route}")
            snippet = srv[idx:idx + 220]
            self.assertIn(f"verifyEnterpriseRole(req, res, {role})", snippet, f"Route {route} must enforce {role}")
        self.assertIn("authHeaders.Authorization = req.headers.authorization", srv)

    def test_03_vulnerable_xlsx_package_removed(self) -> None:
        pkg = (ROOT / "package.json").read_text("utf-8")
        self.assertNotIn('"xlsx"', pkg)
        self.assertTrue((ROOT / "src/utils/spreadsheetReader.ts").is_file())

if __name__ == "__main__":
    unittest.main()
