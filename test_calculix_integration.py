import os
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

    @unittest.skipIf(os.name == "nt", "POSIX colon-delimited LD_LIBRARY_PATH (runs on Linux/CI)")
    def test_openfoam_env_includes_mpi_and_dummy_libs_without_duplicates(self):
        with tempfile.TemporaryDirectory() as tmpdir:
            wm_dir = Path(tmpdir) / "openfoam2406"
            plat_bin = wm_dir / "platforms" / "linux64GccDPInt32Opt" / "bin"
            plat_lib = wm_dir / "platforms" / "linux64GccDPInt32Opt" / "lib"
            mpi_dir = plat_lib / "sys-openmpi"
            dummy_dir = plat_lib / "dummy"
            ext_lib = Path(tmpdir) / "ThirdParty" / "lib"
            for d in (plat_bin, mpi_dir, dummy_dir, ext_lib):
                d.mkdir(parents=True, exist_ok=True)

            base_env = {
                "WM_PROJECT_DIR": str(wm_dir),
                "FOAM_EXT_LIBBIN": str(ext_lib),
                "LD_LIBRARY_PATH": f"{plat_lib}:/custom/existing/lib:/custom/existing/lib",
                "PATH": "/usr/bin:/bin",
            }
            with patch.dict("os.environ", base_env, clear=True):
                env = universal_dispatcher._openfoam_env()

            ld_entries = [p for p in env.get("LD_LIBRARY_PATH", "").split(":") if p]
            self.assertEqual(len(ld_entries), len(set(ld_entries)))
            self.assertIn(str(mpi_dir), ld_entries)
            self.assertIn(str(plat_lib), ld_entries)
            self.assertIn(str(ext_lib), ld_entries)
            self.assertIn(str(dummy_dir), ld_entries)
            self.assertIn("/custom/existing/lib", ld_entries)
            # MPI subdir must take precedence over dummy fallback
            self.assertLess(ld_entries.index(str(mpi_dir)), ld_entries.index(str(dummy_dir)))

            # When MPI dir is absent, dummy must still be present
            shutil.rmtree(mpi_dir)
            with patch.dict("os.environ", {"WM_PROJECT_DIR": str(wm_dir), "PATH": "/usr/bin"}, clear=True):
                env_dummy = universal_dispatcher._openfoam_env()
            ld_dummy = [p for p in env_dummy.get("LD_LIBRARY_PATH", "").split(":") if p]
            self.assertNotIn(str(mpi_dir), ld_dummy)
            self.assertIn(str(dummy_dir), ld_dummy)
            self.assertIn(str(plat_lib), ld_dummy)

    def test_c3d20r_quadratic_mesh_cards_face_nodes_and_vtk(self):
        length, height, depth = 1.0, 0.08, 0.05
        nx, ny, nz = 2, 2, 1
        nodes, node_coords, elements, elem_conn, top_layer_elem_ids = (
            universal_dispatcher._generate_calculix_structured_box_mesh(
                length, height, depth, nx, ny, nz, elem_type="C3D20R"
            )
        )

        # 18 corner nodes + (12 X-edges + 12 Y-edges + 9 Z-edges) = 51 unique nodes
        self.assertEqual(len(nodes), (nx + 1) * (ny + 1) * (nz + 1))
        self.assertEqual(len(node_coords), 51)
        self.assertEqual(len(elements), nx * ny * nz)
        self.assertEqual(top_layer_elem_ids, [3, 4])

        # Verify each C3D20R element has 20 unique nodes, exact midpoints, and <= 16 entries per line
        inp_lines = ["*NODE"]
        for nid in sorted(node_coords):
            inp_lines.append("%d,%.15g,%.15g,%.15g" % (nid, *node_coords[nid]))
        inp_lines.append("*ELEMENT,TYPE=C3D20R,ELSET=SOLID")

        edge_pairs = (
            (0, 1), (1, 2), (2, 3), (3, 0),
            (4, 5), (5, 6), (6, 7), (7, 4),
            (0, 4), (1, 5), (2, 6), (3, 7),
        )
        for elem_tup in elements:
            self.assertEqual(len(elem_tup), 21)
            nids = elem_tup[1:]
            self.assertEqual(len(set(nids)), 20)
            for idx, (a, b) in enumerate(edge_pairs, start=8):
                ax, ay, az = node_coords[nids[a]]
                bx, by, bz = node_coords[nids[b]]
                mx, my, mz = node_coords[nids[idx]]
                self.assertAlmostEqual(mx, 0.5 * (ax + bx), places=12)
                self.assertAlmostEqual(my, 0.5 * (ay + by), places=12)
                self.assertAlmostEqual(mz, 0.5 * (az + bz), places=12)

            formatted = universal_dispatcher._ccx_elem_line(elem_tup)
            lines = formatted.splitlines()
            self.assertEqual(len(lines), 2)
            self.assertTrue(lines[0].endswith(","))
            for line in lines:
                entries = [tok for tok in line.split(",") if tok.strip() != ""]
                self.assertLessEqual(len(entries), 16)
            inp_lines.append(formatted.rstrip("\n"))

        # Verify fixed xmin face includes both corner nodes (6) and mid-edge nodes (7) = 13
        tol = 1e-9 * max(length, height, depth, 1.0)
        xmin_nodes = [nid for nid, (x, _, _) in node_coords.items() if abs(x) < tol]
        corner_xmin_nodes = [nid for (i, _, _), nid in nodes.items() if i == 0]
        self.assertEqual(len(corner_xmin_nodes), 6)
        self.assertEqual(len(xmin_nodes), 13)
        self.assertGreater(len(xmin_nodes), len(corner_xmin_nodes))

        # Verify round-trip .inp parsing and VTK surface extraction for C3D20R
        parsed_nodes, parsed_elems = universal_dispatcher._parse_calculix_inp_mesh("\n".join(inp_lines) + "\n")
        self.assertEqual(len(parsed_nodes), 51)
        self.assertEqual(len(parsed_elems), 4)
        for eid, (etype, conn) in parsed_elems.items():
            self.assertEqual(etype, "C3D20R")
            self.assertEqual(len(conn), 20)
            self.assertEqual(conn, elem_conn[eid][1])

        vtk = universal_dispatcher._build_calculix_vtk_from_results(
            parsed_nodes,
            parsed_elems,
            disps=[{"node": 1, "components": {"x": 0.0, "y": -0.001, "z": 0.0}, "magnitude": 0.001}],
            stresses=[{"element": eid, "von_mises": 5.0e7} for eid in parsed_elems],
            temps=[],
        )
        self.assertIsInstance(vtk, dict)
        self.assertEqual(vtk["node_count"], 51)
        expected_surface_tris = 2 * (2 * nx * ny + 2 * nx * nz + 2 * ny * nz)
        self.assertEqual(vtk["triangle_count"], expected_surface_tris)

        # When real CalculiX (ccx) binary is installed, verify live C3D20R + *DLOAD P5 cantilever deck & accuracy
        if shutil.which("ccx"):
            E_mod = 200.0e9
            force_n = 10000.0
            case = {
                "simulation_type": "Structural_Static",
                "width_x": length,
                "height_y": height,
                "depth_z": depth,
                "mesh_size": 0.04,
                "element_order": 2,
                "support_type": "cantilever",
                "material": {"young_modulus": E_mod, "poisson_ratio": 0.3, "density": 7850.0},
                "force_n": force_n,
                "parallel_cores": 1,
            }
            job_dir = Path("test-jobs") / uuid.uuid4().hex
            job_dir.mkdir(parents=True)
            try:
                with patch.dict("os.environ", {"NASEER_JOB_DIR": str(job_dir)}):
                    result = universal_dispatcher.call_calculix_solver(case)
                inp_files = list(job_dir.rglob("model.inp"))
                self.assertTrue(inp_files)
                deck_text = inp_files[0].read_text(encoding="utf-8")
            finally:
                shutil.rmtree(job_dir.parent, ignore_errors=True)

            self.assertIn("*ELEMENT,TYPE=C3D20R,ELSET=SOLID", deck_text)
            self.assertIn("*ELSET,ELSET=TOP_LOAD_ELEMS", deck_text)
            self.assertIn("*DLOAD\nTOP_LOAD_ELEMS,P5,200000", deck_text)
            # Check Euler-Bernoulli cantilever tip deflection w = q*L^4 / (8*E*I)
            I_beam = (depth * (height ** 3)) / 12.0
            w_exact = (force_n / length) * (length ** 4) / (8.0 * E_mod * I_beam)
            w_sim = float(result["integrals"]["max_displacement_m"])
            self.assertLessEqual(abs(w_sim - w_exact) / w_exact, 0.05)


if __name__ == "__main__":
    unittest.main()

