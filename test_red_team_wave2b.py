"""Zero-mock regression suite for Red-Team Wave 2b physics & solver integrity fixes."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from pydantic import ValidationError

import main as main_app
import universal_dispatcher as ud
from backend import precice_coupling, vv_metrics

ROOT = Path(__file__).resolve().parent


class TestWave2bPhysicsHardening(unittest.TestCase):
    def test_01_w2b_multiphase_vof_requires_fluid_props_and_drops_steel_defaults(self) -> None:
        with self.assertRaises(ValidationError) as ctx:
            main_app.SimulationRequest(simulation_type="Multiphase_VOF")
        self.assertIn("fluid_density", str(ctx.exception))
        self.assertIn("dynamic_viscosity", str(ctx.exception))

        req = main_app.SimulationRequest(
            simulation_type="Multiphase_VOF",
            fluid_density=998.2,
            dynamic_viscosity=0.001002,
        )
        payload = req.to_solver_payload()
        self.assertNotIn("density", payload)
        self.assertNotIn("thermal_conductivity_k", payload)
        self.assertNotIn("specific_heat", payload)
        self.assertAlmostEqual(payload["fluid_properties"]["density"], 998.2)
        self.assertAlmostEqual(payload["fluid_properties"]["dynamic_viscosity"], 0.001002)

    def test_02_p1_19_vv_metrics_structural_divisions_match_dispatcher_geometry(self) -> None:
        # Without explicit dimensions, preserves legacy default divisions (2x2x2)
        no_dims = {"mesh_size": 0.1}
        self.assertEqual(
            vv_metrics.refine_payload("Structural_Static", no_dims, 1.0)["mesh"]["divisions"],
            {"x": 2, "y": 2, "z": 2},
        )

        # With explicit geometry + mesh_size, matches universal_dispatcher formula
        with_dims = {"width_x": 1.0, "height_y": 0.4, "depth_z": 0.2, "mesh_size": 0.1}
        self.assertEqual(
            vv_metrics.refine_payload("Structural_Static", with_dims, 2.0)["mesh"]["divisions"],
            {"x": 5, "y": 2, "z": 1},
        )
        self.assertEqual(
            vv_metrics.refine_payload("Structural_Static", with_dims, 1.0)["mesh"]["divisions"],
            {"x": 10, "y": 4, "z": 2},
        )
        self.assertEqual(
            vv_metrics.refine_payload("Structural_Static", with_dims, 0.5)["mesh"]["divisions"],
            {"x": 20, "y": 8, "z": 4},
        )

    def test_03_p1_21_calculix_dat_keeps_only_latest_time_increment(self) -> None:
        dat_content = (
            " forces (fx,fy,fz) for set SUP_FIX and time  0.5000000E+00\n\n"
            "        1  0.000000E+00  5.000000E+02  0.000000E+00\n"
            "        2  0.000000E+00  5.000000E+02  0.000000E+00\n\n"
            " forces (fx,fy,fz) for set SUP_FIX and time  0.1000000E+01\n\n"
            "        1  0.000000E+00  1.000000E+03  0.000000E+00\n"
            "        2  0.000000E+00  1.000000E+03  0.000000E+00\n\n"
            " forces (fx,fy,fz) for set SUP_EXTRA and time  0.1000000E+01\n\n"
            "        3  0.000000E+00  2.500000E+02  0.000000E+00\n"
        )
        with tempfile.TemporaryDirectory() as td:
            dat_path = Path(td) / "model.dat"
            dat_path.write_text(dat_content, encoding="utf-8")
            reactions = ud._parse_calculix_dat_reactions(dat_path)
            self.assertEqual(len(reactions), 3)
            self.assertAlmostEqual(sum(r["fy"] for r in reactions), 2250.0, places=6)

    def test_04_p2_24_capped_surface_vtk_keeps_all_triangle_indices_in_bounds(self) -> None:
        flat_coords = []
        for i in range(50):
            flat_coords.extend([float(i), float(i * 2), float(i * 3)])
        tris = []
        patches = []
        for t in range(25):
            v0, v1, v2 = (t * 2) % 50, (t * 2 + 1) % 50, (49 - t) % 50
            tris.extend([v0, v1, v2])
            patches.append(t % 3)

        out = ud._build_capped_surface_vtk(
            flat_coords,
            tris,
            patches,
            patches=[{"id": 0}],
            bounds={"min": [0, 0, 0], "max": [49, 98, 147]},
            total_nodes=50,
            total_triangles=25,
            max_points=12,
            max_tris=20,
        )
        self.assertTrue(out["truncated"])
        n_out_pts = len(out["points"]) // 3
        self.assertLessEqual(n_out_pts, 12)
        self.assertGreater(len(out["triangles"]), 0)
        self.assertEqual(len(out["triangles"]) % 3, 0)
        for idx in out["triangles"]:
            self.assertGreaterEqual(idx, 0)
            self.assertLess(idx, n_out_pts)
        # Verify first triangle coordinates survived remapping identically
        for corner_idx, orig_v in enumerate(tris[:3]):
            new_v = out["triangles"][corner_idx]
            self.assertEqual(
                out["points"][3 * new_v : 3 * new_v + 3],
                flat_coords[3 * orig_v : 3 * orig_v + 3],
            )

    def test_05_p1_04_honest_convergence_for_calculix_elmer_and_cht(self) -> None:
        self.assertFalse(ud._assess_calculix_convergence("*ERROR in something\n", True)["converged"])
        self.assertFalse(ud._assess_calculix_convergence("too many cutbacks", True)["converged"])
        self.assertTrue(ud._assess_calculix_convergence("Job finished\n", True)["converged"])
        self.assertIsNone(ud._assess_calculix_convergence("Completed silently\n", True)["converged"])
        self.assertFalse(ud._assess_calculix_convergence("Job finished\n", False)["converged"])

        self.assertFalse(ud._assess_elmer_convergence("ERROR:: did not converge\n")["converged"])
        self.assertTrue(ud._assess_elmer_convergence("ELMER SOLVER: ALL DONE\n")["converged"])
        self.assertIsNone(ud._assess_elmer_convergence("no marker\n")["converged"])

        self.assertFalse(precice_coupling._assess_cht_convergence("FOAM FATAL ERROR\n", {})["converged"])
        self.assertFalse(precice_coupling._assess_cht_convergence("running", {"T": {"values": [0.5, 0.2]}})["converged"])
        self.assertTrue(precice_coupling._assess_cht_convergence("running", {"T": {"values": [0.1, 1e-4]}})["converged"])
        self.assertTrue(precice_coupling._assess_cht_convergence("SIMPLE solution converged in 40 iterations", {})["converged"])
        self.assertIsNone(precice_coupling._assess_cht_convergence("running", {})["converged"])

    def test_06_w2a_p1_18_p1_20_p2_11_p2_12_p2_13_invariants(self) -> None:
        ud_src = (ROOT / "universal_dispatcher.py").read_text(encoding="utf-8")
        # W2-A: Strict loads validation (no silent continue on invalid loads)
        self.assertIn("must be a mapping object", ud_src)
        self.assertIn("non-finite force component", ud_src)
        # P1-20: No fabricated 293.15 K fallback for missing thermal nodes
        self.assertNotIn("node_temp_map.get(nid, 293.15)", ud_src)
        self.assertNotIn("node_temp_map.get(n, 293.15)", ud_src)

        pc_src = (ROOT / "backend/precice_coupling.py").read_text(encoding="utf-8")
        # P1-18: No silent +60 K temperature override, supports gravity_y=0.0 and fluid_properties
        self.assertNotIn("if abs(t_solid_bottom - t_inlet) < 1.0:", pc_src)
        self.assertIn("raw_gy is not None", pc_src)
        self.assertIn('data.get("fluid_properties")', pc_src)
        # P2-11: Unconverged FSI time windows raise RuntimeError instead of fake SOLVED_REALTIME
        self.assertIn("if tw > 0 and cw < tw:", pc_src)

        opt_src = (ROOT / "backend/design_optimizer.py").read_text(encoding="utf-8")
        # P2-12: Adjoint trial feasibility & verification derived from real result
        self.assertIn("has_real_obj = final_obj is not None", opt_src)
        self.assertIn("verified_by_docker=verified_flag", opt_src)

        sur_src = (ROOT / "backend/physics_ai_surrogate.py").read_text(encoding="utf-8")
        # P2-13: Client-supplied sample outputs never merged into training targets
        self.assertIn("merged_out = dict(extracted_out)", sur_src)
        self.assertNotIn("{**item_outputs, **extracted_out}", sur_src)


if __name__ == "__main__":
    unittest.main()