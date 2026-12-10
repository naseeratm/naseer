import os, unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
import main as main_app

ROOT = Path(__file__).resolve().parent

class TestWave3FrontendAndRelease(unittest.TestCase):
    def test_01_cidr_trusted_proxy_extracts_real_client_ip(self) -> None:
        with patch.dict(os.environ, {"NASEER_TRUSTED_PROXIES": "127.0.0.1,172.16.0.0/12"}, clear=False):
            req_caddy = SimpleNamespace(
                headers={"x-forwarded-for": "127.0.0.1, 198.51.100.42"},
                client=SimpleNamespace(host="172.18.0.5"),
            )
            self.assertEqual(main_app._extract_client_ip(req_caddy), "198.51.100.42")
            req_untrusted = SimpleNamespace(
                headers={"x-forwarded-for": "127.0.0.1"},
                client=SimpleNamespace(host="203.0.113.9"),
            )
            self.assertEqual(main_app._extract_client_ip(req_untrusted), "203.0.113.9")

    def test_02_frontend_sanitizers_auth_headers_and_safe_links(self) -> None:
        self.assertTrue((ROOT / "src/utils/htmlSanitizer.ts").is_file())
        self.assertIn("sanitizeReportHtml(reportHtml)", (ROOT / "src/components/ThesisReportTab.tsx").read_text("utf-8"))
        self.assertIn("sanitizeSvgMarkup(svg)", (ROOT / "src/components/MeshStudyTab.tsx").read_text("utf-8"))
        self.assertIn("sanitizeSvgMarkup(svg)", (ROOT / "src/components/ValidationTab.tsx").read_text("utf-8"))
        self.assertIn("withEnterpriseAuthHeaders()", (ROOT / "src/components/StudioHeader.tsx").read_text("utf-8"))
        exp = (ROOT / "src/utils/exporter.ts").read_text("utf-8")
        self.assertIn('rel="noopener noreferrer"', exp)
        self.assertIn("esc(verificationUrl)", exp)

    def test_03_csp_header_and_production_release_configs(self) -> None:
        srv = (ROOT / "server.ts").read_text("utf-8")
        self.assertIn("Content-Security-Policy", srv)
        self.assertIn("frame-ancestors 'none'", srv)
        env_prod = (ROOT / ".env.production.example").read_text("utf-8")
        dc_prod = (ROOT / "docker-compose.production.yml").read_text("utf-8")
        for key in ("NASEER_ADMIN_PASSCODE", "NASEER_TRUSTED_PROXIES", "postgresql+psycopg://"):
            self.assertIn(key, env_prod)
            self.assertIn(key, dc_prod)
        self.assertNotIn("psycopg2", env_prod)

if __name__ == "__main__":
    unittest.main()
