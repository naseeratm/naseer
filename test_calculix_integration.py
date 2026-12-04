import tempfile
import unittest
import shutil
import uuid
from pathlib import Path
from unittest.mock import patch

import universal_dispatcher


class CalculixIntegrationTests(unittest.TestCase):
    def test_configurable_model_and_normalized_results(self):
        # 1. Verify .dat result parsers directly on canonical CalculiX output (zero mock)
        sample_dat = (
            " displacements for set ALL\n"
            "     1     0.0001E+00  0.0002E+00  0.0003E+00\n"
            " stresses for element 1\n"
            "     1  1.0000E+08  2.0000E+08  3.0000E+08  1.0000E+07  2.0000E+07  3.0000E+07\n"
            " forces for set ALL\n"
            "     1  -1.0000E+02  2.0000E+02  3.0000E+02\n"
        )
        with tempfile.TemporaryDirectory() as tmpdir:
            dat_path = Path(tmpdir) / "model.dat"
            dat_path.write_text(sample_dat, encoding="utf-8")

            disps = universal_dispatcher._parse_calculix_dat_displacements(dat_path)
            stresses = universal_dispatcher._parse_calculix_dat_stress(dat_path)
            reactions = universal_dispatcher._parse_calculix_dat_reactions(dat_path)

        self.assertEqual(len(disps), 1)
        self.assertEqual(disps[0]["node"], 1)
        self.assertAlmostEqual(disps[0]["magnitude"], 0.0003741657386773941)
        self.assertEqual(len(stresses), 1)
        self.assertEqual(stresses[0]["element"], 1)
        self.assertGreater(stresses[0]["von_mises"], 0)
        self.assertEqual(len(reactions), 1)
        self.assertEqual(reactions[0]["node"], 1)

        # 2. When real CalculiX (ccx) binary is installed, execute end-to-end axial tension benchmark
        if shutil.which("ccx"):
            length_x = 2.0
            length_y = 1.0
            length_z = 0.5
            young_modulus = 200000.0
            axial_force = 1000.0
            case = {
                "simulation_type": "structural_static",
                "geometry": {
                    "dimensions": {"length_x": length_x, "length_y": length_y, "length_z": length_z},
                    "divisions": {"x": 2, "y": 1, "z": 1},
                },
                "material": {"young_modulus": young_modulus, "poisson_ratio": 0.3, "density": 7850e-12},
                "constraints": [{"face": "xmin", "dof": [1, 2, 3], "value": 0}],
                "loads": [{"face": "xmax", "direction": "x", "components": [axial_force, 0.0, 0.0], "value": axial_force}],
            }
            job_dir = Path("test-jobs") / uuid.uuid4().hex
            job_dir.mkdir(parents=True)
            try:
                with patch.dict("os.environ", {"NASEER_JOB_DIR": str(job_dir)}):
                    result = universal_dispatcher.call_calculix_solver(case)
            finally:
                shutil.rmtree(job_dir.parent, ignore_errors=True)

            self.assertEqual(result["solver"], "CalculiX")
            self.assertTrue(result["displacements"])
            mags = [float(d["magnitude"]) for d in result["displacements"]]
            self.assertLess(min(mags), 1e-8)  # constrained xmin face nodes near 0.0
            expected_delta = (axial_force * length_x) / (young_modulus * (length_y * length_z))
            tip_ux = max(float(d["components"]["x"]) for d in result["displacements"])
            rel_err = abs(tip_ux - expected_delta) / expected_delta
            self.assertLessEqual(rel_err, 0.05)
            self.assertTrue(result["stress"])
            self.assertGreater(max(float(s["von_mises"]) for s in result["stress"]), 0.0)
            self.assertTrue(result["reactions"])

    def test_parser_is_empty_when_dat_is_missing(self):
        self.assertEqual(universal_dispatcher._parse_calculix_dat_displacements(Path("missing.dat")), [])

    def test_inp_mesh_vtk_extraction_produces_3d_surface(self):
        inp = (
            "*NODE\n"
            "1, 0.0, 0.0, 0.0\n"
            "2, 1.0, 0.0, 0.0\n"
            "3, 0.0, 1.0, 0.0\n"
            "4, 0.0, 0.0, 1.0\n"
            "*ELEMENT, TYPE=C3D4, ELSET=EALL\n"
            "1, 1, 2, 3, 4\n"
        )
        nodes, elems = universal_dispatcher._parse_calculix_inp_mesh(inp)
        self.assertEqual(len(nodes), 4)
        self.assertEqual(len(elems), 1)
        vtk = universal_dispatcher._build_calculix_vtk_from_results(
            nodes,
            elems,
            disps=[{"node": 2, "components": {"x": 0.001, "y": 0.0, "z": 0.0}, "magnitude": 0.001}],
            stresses=[{"element": 1, "von_mises": 1.5e7}],
            temps=[],
        )
        self.assertIsInstance(vtk, dict)
        self.assertEqual(vtk["node_count"], 4)
        self.assertEqual(vtk["triangle_count"], 4)
        self.assertIn("von_mises", vtk["scalars"])
        self.assertIn("displacement", vtk["vectors"])

    def test_buckling_requires_explicit_compressive_load(self):
        job_dir = Path("test-jobs") / uuid.uuid4().hex
        job_dir.mkdir(parents=True)
        try:
            with patch.dict("os.environ", {"NASEER_JOB_DIR": str(job_dir)}), \
                patch.object(universal_dispatcher.shutil, "which", return_value="ccx"):
                with self.assertRaisesRegex(ValueError, "explicit compressive load"):
                    universal_dispatcher.call_calculix_solver({"simulation_type": "Structural_Buckling"})
        finally:
            shutil.rmtree(job_dir.parent, ignore_errors=True)


if __name__ == "__main__":
    unittest.main()
