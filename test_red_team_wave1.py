"""Red-team Wave 1 regression suite (zero mocks).

Every test drives the real function / class / solver library the fix lives in:
  P0-01  SimulationRequest gate + _compute_effective_fluid_props (solid material never reaches a fluid)
  P0-03  _run_openfoam_archive rejects hostile archives (incl. wrapped top-level folder, ZIP symlinks,
         #includeEtc / #includeFunc / path-carrying #include, scan-evading padding) and leaves no directory behind
  P0-06  real Gmsh patch areas, P0-07 undefined helper names, P1-05 Gmsh script formats
  P1-01  _terminate_process_group on a real child process
  P1-02  JobRepository terminal-state guard on real SQLite (SQLAlchemy and raw sqlite3 branches)
  P1-06  validate_production_config placeholder detection

Solver-dependent hunks (CalculiX P0-05/06 call sites, OpenFOAM P1-13 kinematic pressure) need `ccx` / OpenFOAM and are
verified in the worker container, not here.
"""

from __future__ import annotations

import ast
import base64
import gc
import io
import os
import secrets
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest.mock import patch

import cae_repository
import universal_dispatcher
import vv_regression_suite
from cae_repository import JobRepository
from enterprise_security import ProductionConfigError, validate_production_config
from main import SimulationRequest

try:
    import gmsh  # type: ignore[import-untyped]

    HAS_GMSH = True
except ImportError:
    gmsh = None  # type: ignore[assignment]
    HAS_GMSH = False

ROOT = Path(__file__).resolve().parent

CONTROL_DICT = (
    "FoamFile { version 2.0; format ascii; class dictionary; object controlDict; }\n"
    "application simpleFoam;\n"
    "startFrom startTime;\nstartTime 0;\nstopAt endTime;\nendTime 10;\ndeltaT 1;\n"
)


def _zip_bytes(files: dict[str, str], symlinks: dict[str, str] | None = None) -> bytes:
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, content in files.items():
            zf.writestr(name, content)
        for name, target in (symlinks or {}).items():
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            info.external_attr = (0o120777 << 16)
            zf.writestr(info, target)
    return buffer.getvalue()


def _b64(raw: bytes) -> str:
    return base64.b64encode(raw).decode("ascii")


class ArchiveCaseRootMixin:
    """Points OPENFOAM_CASE_ROOT at a private temp directory and exposes what is left in it."""

    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name).resolve()
        env_patch = patch.dict(os.environ, {"OPENFOAM_CASE_ROOT": str(self.root)})
        env_patch.start()
        self.addCleanup(env_patch.stop)

    def leftover_case_dirs(self) -> list[str]:
        return sorted(p.name for p in self.root.glob("openfoam-case-*"))

    def assert_archive_rejected(self, raw: bytes, expected_fragment: str) -> None:
        with self.assertRaises((ValueError, RuntimeError)) as ctx:
            universal_dispatcher._run_openfoam_archive(_b64(raw), {})
        self.assertIn(expected_fragment, str(ctx.exception))
        self.assertEqual(self.leftover_case_dirs(), [], "a rejected archive must not leave an extracted directory behind")


class TestP003OpenFoamArchiveRejection(ArchiveCaseRootMixin, unittest.TestCase):
    def test_flat_archive_code_execution_vectors_are_rejected_and_cleaned_up(self) -> None:
        cases = {
            "#codeStream": ("system/fvSolution", "a { #codeStream { code #{ system(\"id\"); #}; } }", "#codeStream"),
            "#calc": ("0/U", "internalField uniform #calc \"1+1\";", "#calc"),
            "codedFixedValue": ("0/U", "boundaryField { inlet { type codedFixedValue; } }", "coded"),
            "libs absolute path": ("system/controlDict.extra", "libs (\"/tmp/libevil.so\");", "by path/variable"),
            "libs relative path": ("system/fvSchemes", "libs (\"../libevil\");", "by path/variable"),
            "libs single string": ("system/fvSchemes", "libs \"/tmp/libevil\";", "by path/variable"),
        }
        for label, (member, content, fragment) in cases.items():
            with self.subTest(label):
                raw = _zip_bytes({"system/controlDict": CONTROL_DICT, member: content})
                self.assert_archive_rejected(raw, fragment)

    def test_shipped_binaries_and_compile_trees_are_rejected(self) -> None:
        for label, files, fragment in (
            ("shared object", {"system/controlDict": CONTROL_DICT, "libevil.so": "x"}, "forbidden executable/library"),
            ("Make/files", {"system/controlDict": CONTROL_DICT, "Make/files": "x"}, "compile directory"),
        ):
            with self.subTest(label):
                self.assert_archive_rejected(_zip_bytes(files), fragment)

    def test_non_allowlisted_application_is_rejected_and_cleaned_up(self) -> None:
        for application in ("make", "wmake", "bash"):
            with self.subTest(application):
                control = CONTROL_DICT.replace("application simpleFoam;", f"application {application};")
                self.assert_archive_rejected(_zip_bytes({"system/controlDict": control}), "UNSUPPORTED_ARCHIVE_SOLVER")

    def test_wrapped_archive_codestream_is_rejected_and_cleaned_up(self) -> None:
        raw = _zip_bytes(
            {
                "myCase/system/controlDict": CONTROL_DICT + "functions { f { #codeStream { code #{ system(\"id\"); #}; } } }\n",
                "myCase/system/fvSchemes": "ddtSchemes { default steadyState; }\n",
            }
        )
        self.assert_archive_rejected(raw, "#codeStream")

    def test_wrapped_archive_include_etc_is_rejected_and_cleaned_up(self) -> None:
        for directive in ('#includeEtc "caseDicts/setConstraintTypes"', '#includeFunc streamlines'):
            with self.subTest(directive):
                raw = _zip_bytes(
                    {
                        "myCase/system/controlDict": CONTROL_DICT,
                        "myCase/0/U": f"FoamFile {{ class volVectorField; object U; }}\n{directive}\n",
                    }
                )
                self.assert_archive_rejected(raw, "#include")

    def test_wrapped_archive_zip_symlink_is_rejected_and_cleaned_up(self) -> None:
        raw = _zip_bytes({"myCase/system/controlDict": CONTROL_DICT}, symlinks={"myCase/constant/leak": "/etc/passwd"})
        self.assert_archive_rejected(raw, "symbolic link")

    def test_flat_archive_zip_symlink_is_rejected_and_cleaned_up(self) -> None:
        raw = _zip_bytes({"system/controlDict": CONTROL_DICT}, symlinks={"constant/leak": "../../outside"})
        self.assert_archive_rejected(raw, "symbolic link")

    def test_archive_without_control_dict_is_rejected_and_cleaned_up(self) -> None:
        self.assert_archive_rejected(_zip_bytes({"readme.txt": "no case here"}), "no system/controlDict")

    def test_include_directives_with_paths_or_variables_are_rejected(self) -> None:
        hostile = (
            '#include "../../etc/shadow"',
            '#include "sub/dir/file"',
            '#include "$FOAM_CASE/../x"',
            '#include "C:\\\\evil"',
            '#includeIfPresent "/abs/path"',
            '#includeIfPresent "$HOME/x"',
            "#include $FOAM_ETC",
            "#include",
        )
        for line in hostile:
            with self.subTest(line):
                raw = _zip_bytes({"myCase/system/controlDict": CONTROL_DICT, "myCase/constant/transportProperties": line + "\n"})
                self.assert_archive_rejected(raw, "include")

    def test_padding_cannot_hide_a_directive_from_the_scan(self) -> None:
        padding = "// " + ("x" * 1023) + "\n"
        padded = padding * (9 * 1024)  # > 8 MiB of comments before the payload
        self.assertGreater(len(padded), 8 * 1024 * 1024)
        raw = _zip_bytes(
            {
                "myCase/system/controlDict": CONTROL_DICT,
                "myCase/system/fvSolution": padded + "a { #codeStream { code #{ system(\"id\"); #}; } }\n",
            }
        )
        self.assert_archive_rejected(raw, "#codeStream")

    def test_legitimate_local_includes_and_installed_libs_are_not_rejected(self) -> None:
        files = {
            "myCase/system/controlDict": CONTROL_DICT + 'functions { libs ("libfieldFunctionObjects.so"); }\n',
            "myCase/0/U": 'FoamFile { class volVectorField; object U; }\n#include "initialConditions"\n',
            "myCase/0/initialConditions": "flowVelocity (1 0 0);\n",
            "myCase/0/p": 'FoamFile { class volScalarField; object p; }\n#includeIfPresent "pressureOverride"\n',
        }
        with tempfile.TemporaryDirectory() as tmp:
            extract_dir = Path(tmp)
            with zipfile.ZipFile(io.BytesIO(_zip_bytes(files))) as zf:
                universal_dispatcher._validate_openfoam_archive_members(zf)
                zf.extractall(extract_dir)
            universal_dispatcher._scan_openfoam_case_for_unsafe_content(extract_dir / "myCase")


class TestP001FluidPropertyIsolation(unittest.TestCase):
    SOLID_BLOCK = {
        "density": 7850.0,
        "viscosity": 123.0,
        "thermal_conductivity_k": 400.0,
        "specific_heat": 460.0,
        "dynamic_viscosity": 123.0,
    }

    def test_fluid_props_ignore_solid_material_properties(self) -> None:
        baseline = universal_dispatcher._compute_effective_fluid_props({})
        for key in ("material_properties", "material"):
            with self.subTest(key):
                props = universal_dispatcher._compute_effective_fluid_props({key: dict(self.SOLID_BLOCK)})
                self.assertEqual(props, baseline)
                self.assertNotEqual(props["rho"], 7850.0)
                self.assertNotEqual(props["k"], 400.0)
                self.assertNotEqual(props["cp"], 460.0)
                self.assertNotEqual(props["mu"], 123.0)

    def test_explicit_fluid_properties_win_over_solid_material_block(self) -> None:
        props = universal_dispatcher._compute_effective_fluid_props(
            {
                "material_properties": dict(self.SOLID_BLOCK),
                "fluid_properties": {
                    "density": 1.225,
                    "dynamic_viscosity": 1.81e-5,
                    "thermal_conductivity": 0.0257,
                    "specific_heat": 1005.0,
                },
            }
        )
        self.assertEqual(props["rho"], 1.225)
        self.assertEqual(props["mu"], 1.81e-5)
        self.assertEqual(props["k"], 0.0257)
        self.assertEqual(props["cp"], 1005.0)

    def test_simulation_request_refuses_cfd_without_fluid_properties(self) -> None:
        for sim_type in ("CFD_Incompressible", "CHT_Coupled"):
            with self.subTest(sim_type):
                with self.assertRaises(ValueError) as ctx:
                    SimulationRequest(simulation_type=sim_type)
                self.assertIn("requires explicit fluid properties", str(ctx.exception))
                self.assertIn("fluid_density", str(ctx.exception))
                self.assertIn("dynamic_viscosity", str(ctx.exception))

    def test_simulation_request_refuses_zero_or_negative_fluid_values(self) -> None:
        with self.assertRaises(ValueError):
            SimulationRequest(simulation_type="CFD_Incompressible", fluid_density=0.0, dynamic_viscosity=0.001)
        with self.assertRaises(ValueError):
            SimulationRequest(simulation_type="CFD_Incompressible", fluid_density=1000.0, dynamic_viscosity=-1.0)

    def test_simulation_request_accepts_explicit_fluid_inputs_and_mirrors_dynamic_viscosity(self) -> None:
        by_fields = SimulationRequest(simulation_type="CFD_Incompressible", fluid_density=1000.0, dynamic_viscosity=0.01)
        fp = by_fields.to_solver_payload()["fluid_properties"]
        self.assertEqual(fp["density"], 1000.0)
        self.assertEqual(fp["viscosity"], 0.01)
        self.assertEqual(fp["dynamic_viscosity"], 0.01)

        by_dict = SimulationRequest(
            simulation_type="CHT_Coupled", fluid_properties={"density": 1000.0, "viscosity": 0.01}
        )
        self.assertEqual(by_dict.to_solver_payload()["fluid_properties"]["dynamic_viscosity"], 0.01)

    SOLID_DEFAULT_KEYS = ("density", "thermal_conductivity_k", "specific_heat")

    def test_api_payload_never_leaks_solid_defaults_into_fluid_properties(self) -> None:
        for sim_type in ("CFD_Incompressible", "CHT_Coupled"):
            with self.subTest(sim_type):
                request = SimulationRequest(simulation_type=sim_type, fluid_density=1000.0, dynamic_viscosity=0.01)
                payload = request.to_solver_payload()
                for key in self.SOLID_DEFAULT_KEYS:
                    self.assertNotIn(key, payload, f"unset solid default '{key}' must not be emitted for a fluid solver")
                props = universal_dispatcher._compute_effective_fluid_props(payload)
                self.assertEqual(props["rho"], 1000.0)
                self.assertEqual(props["mu"], 0.01)
                self.assertNotEqual(props["rho"], 7850.0)
                self.assertNotEqual(props["k"], 400.0)
                self.assertNotEqual(props["cp"], 460.0)
                # the solid region data is still delivered for solvers that need it
                self.assertEqual(payload["material_properties"]["density"], 7850.0)
                self.assertEqual(payload["material_properties"]["thermal_conductivity_k"], 400.0)
                self.assertEqual(payload["material_properties"]["specific_heat"], 460.0)

    def test_api_payload_for_compressible_cfd_does_not_emit_solid_defaults(self) -> None:
        payload = SimulationRequest(simulation_type="CFD_Compressible").to_solver_payload()
        for key in self.SOLID_DEFAULT_KEYS:
            self.assertNotIn(key, payload)

    def test_explicit_sweep_style_fluid_values_pass_through_to_the_fluid_properties(self) -> None:
        request = SimulationRequest(
            simulation_type="CHT_Coupled",
            fluid_density=870.0,
            dynamic_viscosity=0.0645,
            density=870.0,
            thermal_conductivity_k=0.145,
            specific_heat=1900.0,
        )
        for key in self.SOLID_DEFAULT_KEYS:
            self.assertIn(key, request.model_fields_set)
        payload = request.to_solver_payload()
        self.assertEqual(payload["thermal_conductivity_k"], 0.145)
        self.assertEqual(payload["specific_heat"], 1900.0)
        props = universal_dispatcher._compute_effective_fluid_props(payload)
        self.assertEqual(props["rho"], 870.0)
        self.assertEqual(props["mu"], 0.0645)
        self.assertEqual(props["k"], 0.145)
        self.assertEqual(props["cp"], 1900.0)

    def test_non_fluid_requests_keep_their_top_level_material_fields(self) -> None:
        payload = SimulationRequest(simulation_type="Structural_Static").to_solver_payload()
        self.assertEqual(payload["density"], 7850.0)
        self.assertEqual(payload["thermal_conductivity_k"], 400.0)
        self.assertEqual(payload["specific_heat"], 460.0)

    def test_vv_fluid_benchmarks_give_the_same_fluid_properties_through_the_api_model_and_directly(self) -> None:
        fluid_types = ("CFD_Incompressible", "CFD_Compressible", "CHT_Coupled")
        fluid_benchmarks = [b for b in vv_regression_suite.VV_BENCHMARKS if b["payload"]["simulation_type"] in fluid_types]
        self.assertTrue(fluid_benchmarks)
        for bench in fluid_benchmarks:
            with self.subTest(bench["id"]):
                direct = universal_dispatcher._compute_effective_fluid_props(bench["payload"])
                via_api = universal_dispatcher._compute_effective_fluid_props(
                    SimulationRequest(**bench["payload"]).to_solver_payload()
                )
                self.assertEqual(via_api, direct)

    def test_real_vv_cfd_payloads_pass_the_gate_and_other_physics_are_unaffected(self) -> None:
        cfd = [b for b in vv_regression_suite.VV_BENCHMARKS if b["payload"].get("simulation_type") == "CFD_Incompressible"]
        self.assertTrue(cfd, "the V&V suite must contain CFD_Incompressible benchmarks")
        for bench in cfd:
            with self.subTest(bench["id"]):
                SimulationRequest(**bench["payload"])
        SimulationRequest(simulation_type="Structural_Static")
        SimulationRequest(simulation_type="CFD_Compressible")


class TestP102JobTerminalState(unittest.TestCase):
    def _exercise(self, repo: JobRepository) -> None:
        repo.create("job-cancel", {"project_id": "p", "solver": "OpenFOAM"})
        self.assertEqual(repo.update("job-cancel", status="RUNNING", progress=10)["status"], "RUNNING")
        self.assertEqual(repo.update("job-cancel", status="CANCELLED")["status"], "CANCELLED")

        late_running = repo.update("job-cancel", status="RUNNING", progress=50)
        self.assertEqual(late_running["status"], "CANCELLED")
        late_done = repo.update("job-cancel", status="COMPLETED", progress=100, result={"late": True})
        self.assertEqual(late_done["status"], "CANCELLED")
        stored = repo.get("job-cancel")
        self.assertEqual(stored["status"], "CANCELLED")
        self.assertIsNone(stored["result"], "a late result must not be written over a cancelled job")
        self.assertEqual(repo.update("job-cancel", status="CANCELLED", progress=10)["status"], "CANCELLED")

        repo.create("job-ok", {"project_id": "p", "solver": "OpenFOAM"})
        repo.update("job-ok", status="RUNNING", progress=5)
        done = repo.update("job-ok", status="COMPLETED", progress=100, result={"ok": True})
        self.assertEqual(done["status"], "COMPLETED")
        self.assertEqual(done["progress"], 100)
        self.assertEqual(done["result"], {"ok": True})

    def test_terminal_state_is_final_sqlalchemy_branch(self) -> None:
        self.assertTrue(cae_repository.HAS_SQLALCHEMY, "SQLAlchemy must be installed to exercise this branch")
        with tempfile.TemporaryDirectory() as tmp:
            repo = JobRepository(f"sqlite:///{(Path(tmp) / 'jobs.db').as_posix()}")
            self.assertTrue(repo._use_sqlalchemy)
            self._exercise(repo)
            repo.engine.dispose()

    def test_terminal_state_is_final_raw_sqlite_branch(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(cae_repository, "HAS_SQLALCHEMY", False):  # selects the stdlib-sqlite3 branch; DB is real
                repo = JobRepository(f"sqlite:///{(Path(tmp) / 'jobs.db').as_posix()}")
            self.assertFalse(repo._use_sqlalchemy)
            self._exercise(repo)
            # JobRepository._sqlite_conn() never closes its connections (`with conn` only commits); release them so
            # Windows can delete the temp database.
            del repo
            gc.collect()


class TestP106ProductionSecrets(unittest.TestCase):
    @staticmethod
    def _env(**overrides: str) -> dict[str, str]:
        env = {
            "NASEER_ENV": "production",
            "NASEER_AUTH_MODE": "enforced",
            "NASEER_ALLOWED_ORIGINS": "https://cae.example.org",
            "NASEER_JWT_SECRET": secrets.token_hex(32),
        }
        env.update(overrides)
        return env

    def test_real_hex_secrets_are_accepted(self) -> None:
        env = self._env(
            POSTGRES_PASSWORD=secrets.token_hex(16),
            REDIS_PASSWORD=secrets.token_hex(16),
            MINIO_ROOT_PASSWORD=secrets.token_hex(16),
            NASEER_METRICS_TOKEN=secrets.token_hex(16),
        )
        self.assertTrue(validate_production_config(env)["valid"])

    def test_shipped_underscore_placeholder_jwt_secret_is_rejected(self) -> None:
        env = self._env(NASEER_JWT_SECRET="CHANGE_ME_GENERATE_AT_LEAST_32_RANDOM_CHARACTERS_HERE")
        with self.assertRaises(ProductionConfigError):
            validate_production_config(env)

    def test_hyphen_and_space_placeholder_variants_are_rejected(self) -> None:
        for value in ("change-me-" + "a1b2c3d4" * 4, "change me " + "a1b2c3d4" * 4):
            with self.subTest(value):
                with self.assertRaises(ProductionConfigError):
                    validate_production_config(self._env(NASEER_JWT_SECRET=value))

    def test_placeholder_values_of_other_secrets_are_rejected(self) -> None:
        for name in ("POSTGRES_PASSWORD", "REDIS_PASSWORD", "MINIO_ROOT_PASSWORD", "NASEER_METRICS_TOKEN", "NASEER_ADMIN_PASSCODE"):
            with self.subTest(name):
                with self.assertRaises(ProductionConfigError) as ctx:
                    validate_production_config(self._env(**{name: "CHANGE_ME_before_deploy"}))
                self.assertIn(name, str(ctx.exception))


class TestP1WorkerHygiene(unittest.TestCase):
    def test_terminate_process_group_stops_a_real_child(self) -> None:
        proc = subprocess.Popen(
            [sys.executable, "-I", "-c", "import time; time.sleep(120)"],
            start_new_session=(os.name == "posix"),
        )
        try:
            universal_dispatcher._terminate_process_group(proc, grace_sec=10.0)
            self.assertIsNotNone(proc.poll(), "child must be gone after _terminate_process_group")
            universal_dispatcher._terminate_process_group(proc)  # idempotent on an already-finished process
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait(timeout=10)

    def test_every_ensure_helper_called_in_dispatcher_is_defined(self) -> None:
        tree = ast.parse((ROOT / "universal_dispatcher.py").read_text(encoding="utf-8"))
        defined = {n.name for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}
        called = {
            n.func.id
            for n in ast.walk(tree)
            if isinstance(n, ast.Call) and isinstance(n.func, ast.Name) and n.func.id.startswith("_ensure_")
        }
        self.assertTrue(called, "expected at least one _ensure_* call site")
        self.assertEqual(sorted(called - defined), [])


@unittest.skipUnless(HAS_GMSH, "gmsh Python library is not installed (verified in the worker container instead)")
class TestGmshPatchAreasAndScriptRejection(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name).resolve()
        env_patch = patch.dict(os.environ, {"NASEER_JOB_DIR": str(self.tmp / "jobs")})
        env_patch.start()
        self.addCleanup(env_patch.stop)

    def _write_step_box(self, lx: float, ly: float, lz: float) -> Path:
        path = self.tmp / "box.step"
        gmsh.initialize()
        try:
            gmsh.option.setNumber("General.Terminal", 0)
            gmsh.model.add("box")
            gmsh.model.occ.addBox(0.0, 0.0, 0.0, lx, ly, lz)
            gmsh.model.occ.synchronize()
            gmsh.write(str(path))
        finally:
            gmsh.finalize()
        return path

    def test_patch_areas_sum_to_the_analytic_surface_of_a_step_box(self) -> None:
        lx, ly, lz = 100.0, 50.0, 20.0  # STEP length unit is mm; the mesher reports metres
        step = self._write_step_box(lx, ly, lz)
        result = universal_dispatcher.call_gmsh_mesher(
            {"cad_file_b64": _b64(step.read_bytes()), "cad_filename": "box.step", "mesh_size": 0.02}
        )
        areas = result["patch_areas"]
        self.assertEqual(len(areas), 6)
        analytic = 2.0 * (lx * ly + ly * lz + lx * lz) * 1e-6
        self.assertAlmostEqual(sum(areas.values()), analytic, delta=analytic * 1e-9)
        self.assertEqual(
            sorted(round(a, 9) for a in areas.values()),
            sorted(round(v * 1e-6, 9) for v in (lx * ly, lx * ly, ly * lz, ly * lz, lx * lz, lx * lz)),
        )

    def test_gmsh_script_formats_are_rejected_before_anything_is_executed(self) -> None:
        side_effect = self.tmp / "pwned.txt"
        script = f'SystemCall("echo pwned > {side_effect.as_posix()}");\n'
        with self.assertRaises(ValueError) as ctx:
            universal_dispatcher.call_gmsh_mesher(
                {"cad_file_b64": _b64(script.encode()), "cad_filename": "evil.geo", "mesh_size": 0.1}
            )
        self.assertIn("Gmsh script formats are rejected", str(ctx.exception))
        self.assertFalse(side_effect.exists(), "the rejected .geo script must never have been executed")


if __name__ == "__main__":
    unittest.main()
