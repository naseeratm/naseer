"""
NASEER Universal CAE Studio — Real OpenFOAM v2406 Adjoint Optimization Engine
=============================================================================
Directive 11: Real `adjointOptimisationFoam` topology & sensitivity engine.

STRICT ZERO-MOCK POLICY:
  - Probes the real `adjointOptimisationFoam` binary in PATH and OpenFOAM v2406
    installation directories.
  - Raises `AdjointSolverError(503, "ADJOINT_SOLVER_UNAVAILABLE", ...)` whenever
    the solver binary is missing — NEVER fabricates adjoint sensitivity maps or
    fake objective reductions.
  - Generates valid OpenFOAM v2406 `system/optimisationDict`, `0/{U,p,Ua,pa}`,
    and mesh/solver dictionaries, executes `blockMesh` -> `checkMesh` ->
    `adjointOptimisationFoam` -> `foamToVTK -latestTime` with `shell=False`,
    and parses real `postProcessing/` objective histories and residuals.
"""

from __future__ import annotations

import glob
import math
import os
import re
import shutil
import subprocess
import time
import uuid
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Tuple


class AdjointSolverError(Exception):
    """Typed exception for OpenFOAM adjointOptimisationFoam errors."""

    def __init__(self, status_code: int, code: str, detail: str) -> None:
        super().__init__(detail)
        self.status_code = int(status_code)
        self.code = str(code)
        self.detail = str(detail)


def _openfoam_adjoint_env() -> Dict[str, str]:
    env = dict(os.environ)
    extra_bins: List[str] = []
    for pattern in (
        "/usr/lib/openfoam/openfoam*/platforms/*/bin",
        "/opt/openfoam*/platforms/*/bin",
        "/usr/local/openfoam*/platforms/*/bin",
    ):
        for matched in sorted(glob.glob(pattern)):
            if os.path.isdir(matched):
                extra_bins.append(matched)
    if extra_bins:
        current = env.get("PATH", "")
        env["PATH"] = os.pathsep.join(extra_bins + ([current] if current else []))
    return env


def _find_openfoam_binary(binary_name: str, env: Optional[Mapping[str, str]] = None) -> Optional[str]:
    search_path = (env or _openfoam_adjoint_env()).get("PATH")
    found = shutil.which(binary_name, path=search_path)
    if found:
        return found
    for pattern in (
        f"/usr/lib/openfoam/openfoam*/platforms/*/bin/{binary_name}",
        f"/opt/openfoam*/platforms/*/bin/{binary_name}",
    ):
        matches = sorted(glob.glob(pattern))
        if matches and os.access(matches[-1], os.X_OK):
            return matches[-1]
    return None


def probe_adjoint_capability() -> Dict[str, Any]:
    """Live probe of OpenFOAM v2406 `adjointOptimisationFoam` binary availability."""
    env = _openfoam_adjoint_env()
    resolved = _find_openfoam_binary("adjointOptimisationFoam", env=env)
    if not resolved:
        return {
            "openfoam_adjoint_optimisation": {
                "available": False,
                "path": None,
                "version": None,
            },
            "adjoint_optimisation_ready": False,
        }

    version_text = "OpenFOAM adjointOptimisationFoam"
    try:
        proc = subprocess.run(
            [resolved, "-help"],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=6,
            env=env,
            shell=False,
        )
        for line in (proc.stdout or "").splitlines():
            stripped = line.strip()
            if "OpenFOAM" in stripped or "Build" in stripped or "Usage:" in stripped:
                version_text = stripped[:160]
                if "OpenFOAM" in stripped:
                    break
    except Exception:
        pass

    return {
        "openfoam_adjoint_optimisation": {
            "available": True,
            "path": resolved,
            "version": version_text,
        },
        "adjoint_optimisation_ready": True,
    }


def _safe_float(raw: Any, default: float, *, low: float, high: float) -> float:
    try:
        val = float(raw)
        if not math.isfinite(val):
            return default
        return max(low, min(high, val))
    except (TypeError, ValueError):
        return default


def _safe_int(raw: Any, default: int, *, low: int, high: int) -> int:
    try:
        val = int(round(float(raw)))
        return max(low, min(high, val))
    except (TypeError, ValueError):
        return default


def generate_optimisation_dict(
    *,
    objective_type: str = "PtLoss",
    manager_mode: str = "singleRun",
    n_primal_iters: int = 120,
    n_adjoint_iters: int = 120,
    n_design_cycles: int = 3,
    turbulence_model: str = "laminar",
    step_size: float = 0.05,
) -> str:
    """
    Generate a clean, syntactically valid OpenFOAM v2406 `system/optimisationDict`.

    Supports:
      - `manager_mode="singleRun"` (exact primal + adjoint sensitivity map)
      - `manager_mode="steadyOptimisation"` (multi-cycle topology/sensitivity updates)
      - `objective_type="PtLoss"` (total pressure loss between inlet & outlet)
      - `objective_type="drag"` (force drag on obstacle/duct walls)
    """
    obj_clean = "drag" if str(objective_type).strip().lower() in ("drag", "force", "cd") else "PtLoss"
    mode_clean = (
        "steadyOptimisation"
        if str(manager_mode).strip() in ("steadyOptimisation", "topology", "multi_cycle")
        else "singleRun"
    )
    n_primal = _safe_int(n_primal_iters, 120, low=10, high=5000)
    n_adjoint = _safe_int(n_adjoint_iters, 120, low=10, high=5000)
    n_cycles = _safe_int(n_design_cycles, 3, low=1, high=50)
    eta = _safe_float(step_size, 0.05, low=1e-4, high=1.0)
    is_laminar = str(turbulence_model or "laminar").strip().lower() in ("laminar", "none", "")

    if obj_clean == "drag":
        objective_block = """                    drag
                    {
                        type            force;
                        patches         (walls);
                        forceDirection  (1 0 0);
                        Aref            1.0;
                        rhoInf          1.0;
                        UInf            1.0;
                        lRef            1.0;
                        weight          1.0;
                    }"""
    else:
        objective_block = """                    PtLoss
                    {
                        type            PtLoss;
                        patches         (inlet outlet);
                        weight          1.0;
                    }"""

    sens_block = """                sensitivities
                {
                    type            surface;
                    patches         (walls);
                    includeSurfaceArea true;
                    includeObjective   true;
                    writeAllSurfaceFiles true;
                }"""

    manager_extra = (
        f"""    nDesignCycles   {n_cycles};
    updateMethod
    {{
        method          steepestDescent;
        eta             {eta:.6g};
    }}"""
        if mode_clean == "steadyOptimisation"
        else ""
    )

    turb_flag = "false" if is_laminar else "true"

    return f"""/*--------------------------------*- C++ -*----------------------------------*\\
| =========                 |                                                 |
| \\\\      /  F ield         | OpenFOAM: The Open Source CFD Toolbox           |
|  \\\\    /   O peration     | Version:  v2406                                 |
|   \\\\  /    A nd           | Website:  www.openfoam.com                      |
|    \\\\/     M anipulation  |                                                 |
\\*---------------------------------------------------------------------------*/
FoamFile
{{
    version     2.0;
    format      ascii;
    class       dictionary;
    location    "system";
    object      optimisationDict;
}}
// * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * * //

optimisationManager {mode_clean};

optimisation
{{
    designVariables
    {{
        type            topO;
    }}
{manager_extra}
    primalSolvers
    {{
        p1
        {{
            type            incompressiblePrimalSolver;
            solver          simple;
            active          true;
            nIters          {n_primal};
            solutionControls
            {{
                nIters      {n_primal};
                residualControl
                {{
                    p       1e-5;
                    U       1e-5;
                }}
            }}
        }}
    }}

    adjointManagers
    {{
        am1
        {{
            primalSolver    p1;
            adjointSolvers
            {{
                as1
                {{
                    type            incompressibleAdjointSolver;
                    solver          adjointSimple;
                    active          true;
                    isMaster        true;
                    useSolverNameForFields false;
                    ATCModel        standard;
                    includeTurbulence {turb_flag};
                    nIters          {n_adjoint};
                    solutionControls
                    {{
                        nIters      {n_adjoint};
                        residualControl
                        {{
                            pa      1e-5;
                            Ua      1e-5;
                        }}
                    }}
                    objectives
                    {{
                        type        incompressible;
                        objectiveNames
                        {{
{objective_block}
                        }}
                    }}
{sens_block}
                }}
            }}
        }}
    }}
}}

// ************************************************************************* //
"""


def build_openfoam_adjoint_case(case_dir: Path, config: Mapping[str, Any]) -> Dict[str, Any]:
    """
    Build a complete, valid OpenFOAM v2406 internal duct/channel case ready for
    `blockMesh` -> `checkMesh` -> `adjointOptimisationFoam` -> `foamToVTK`.
    """
    length_x = _safe_float(config.get("domain_length", config.get("width_x", 1.0)), 1.0, low=0.05, high=50.0)
    height_y = _safe_float(config.get("domain_height", config.get("height_y", 0.3)), 0.3, low=0.02, high=20.0)
    depth_z = _safe_float(config.get("domain_depth", config.get("depth_z", 0.05)), 0.05, low=0.005, high=10.0)
    inlet_velocity = _safe_float(config.get("inlet_velocity", config.get("velocity", 0.5)), 0.5, low=1e-3, high=100.0)
    kinematic_visc = _safe_float(config.get("kinematic_viscosity", config.get("nu", 1.5e-4)), 1.5e-4, low=1e-7, high=1.0)
    nx = _safe_int(config.get("nx", 40), 40, low=10, high=200)
    ny = _safe_int(config.get("ny", 20), 20, low=8, high=120)
    nz = _safe_int(config.get("nz", 1), 1, low=1, high=40)
    n_primal = _safe_int(config.get("n_primal_iters", 120), 120, low=10, high=3000)
    n_adjoint = _safe_int(config.get("n_adjoint_iters", 120), 120, low=10, high=3000)
    n_cycles = _safe_int(config.get("n_design_cycles", 3), 3, low=1, high=30)
    objective_type = str(config.get("objective_type") or "PtLoss")
    manager_mode = str(config.get("manager_mode") or "singleRun")
    step_size = _safe_float(config.get("step_size", 0.05), 0.05, low=1e-4, high=1.0)
    turbulence_model = str(config.get("turbulence_model") or "laminar")

    (case_dir / "0").mkdir(parents=True, exist_ok=True)
    (case_dir / "constant").mkdir(parents=True, exist_ok=True)
    (case_dir / "system").mkdir(parents=True, exist_ok=True)

    front_back_type = "empty" if nz == 1 else "wall"

    block_mesh = f"""FoamFile
{{
    version     2.0;
    format      ascii;
    class       dictionary;
    object      blockMeshDict;
}}
scale 1;
vertices
(
    (0 0 0)
    ({length_x:.6g} 0 0)
    ({length_x:.6g} {height_y:.6g} 0)
    (0 {height_y:.6g} 0)
    (0 0 {depth_z:.6g})
    ({length_x:.6g} 0 {depth_z:.6g})
    ({length_x:.6g} {height_y:.6g} {depth_z:.6g})
    (0 {height_y:.6g} {depth_z:.6g})
);
blocks
(
    hex (0 1 2 3 4 5 6 7) ({nx} {ny} {nz}) simpleGrading (1 1 1)
);
edges ( );
boundary
(
    inlet
    {{
        type patch;
        faces ( (0 4 7 3) );
    }}
    outlet
    {{
        type patch;
        faces ( (1 2 6 5) );
    }}
    walls
    {{
        type wall;
        faces
        (
            (0 1 5 4)
            (3 7 6 2)
        );
    }}
    frontAndBack
    {{
        type {front_back_type};
        faces
        (
            (0 3 2 1)
            (4 5 6 7)
        );
    }}
);
mergePatchPairs ( );
"""
    (case_dir / "system" / "blockMeshDict").write_text(block_mesh, encoding="utf-8")

    end_time = max(n_primal, n_adjoint)
    control_dict = f"""FoamFile
{{
    version     2.0;
    format      ascii;
    class       dictionary;
    location    "system";
    object      controlDict;
}}
application     adjointOptimisationFoam;
startFrom       startTime;
startTime       0;
stopAt          endTime;
endTime         {end_time};
deltaT          1;
writeControl    timeStep;
writeInterval   {end_time};
purgeWrite      2;
writeFormat     ascii;
writePrecision  6;
writeCompression off;
timeFormat      general;
timePrecision   6;
runTimeModifiable true;
"""
    (case_dir / "system" / "controlDict").write_text(control_dict, encoding="utf-8")

    fv_schemes = """FoamFile
{
    version     2.0;
    format      ascii;
    class       dictionary;
    location    "system";
    object      fvSchemes;
}
ddtSchemes { default steadyState; }
gradSchemes
{
    default         Gauss linear;
    grad(p)         Gauss linear;
    grad(pa)        Gauss linear;
    grad(U)         cellLimited Gauss linear 1;
    grad(Ua)        cellLimited Gauss linear 1;
}
divSchemes
{
    default         none;
    div(phi,U)      bounded Gauss linearUpwind grad(U);
    div(-phi,Ua)    bounded Gauss linearUpwind grad(Ua);
    div(phi,Ua)     bounded Gauss linearUpwind grad(Ua);
    div((nuEff*dev2(T(grad(U))))) Gauss linear;
    div((nuEff*dev2(T(grad(Ua))))) Gauss linear;
    div(yPhi,yWall) bounded Gauss upwind;
}
laplacianSchemes { default Gauss linear corrected; }
interpolationSchemes { default linear; }
snGradSchemes { default corrected; }
wallDist { method meshWave; }
"""
    (case_dir / "system" / "fvSchemes").write_text(fv_schemes, encoding="utf-8")

    fv_solution = """FoamFile
{
    version     2.0;
    format      ascii;
    class       dictionary;
    location    "system";
    object      fvSolution;
}
solvers
{
    p
    {
        solver          GAMG;
        tolerance       1e-7;
        relTol          0.05;
        smoother        GaussSeidel;
    }
    pa
    {
        solver          GAMG;
        tolerance       1e-7;
        relTol          0.05;
        smoother        GaussSeidel;
    }
    "(U|Ua)"
    {
        solver          smoothSolver;
        smoother        symGaussSeidel;
        tolerance       1e-7;
        relTol          0.05;
    }
}
SIMPLE
{
    nNonOrthogonalCorrectors 0;
    consistent      yes;
    pRefCell        0;
    pRefValue       0;
}
relaxationFactors
{
    fields
    {
        p               0.3;
        pa              0.3;
    }
    equations
    {
        U               0.7;
        Ua              0.7;
    }
}
"""
    (case_dir / "system" / "fvSolution").write_text(fv_solution, encoding="utf-8")

    opt_dict = generate_optimisation_dict(
        objective_type=objective_type,
        manager_mode=manager_mode,
        n_primal_iters=n_primal,
        n_adjoint_iters=n_adjoint,
        n_design_cycles=n_cycles,
        turbulence_model=turbulence_model,
        step_size=step_size,
    )
    (case_dir / "system" / "optimisationDict").write_text(opt_dict, encoding="utf-8")

    transport = f"""FoamFile
{{
    version     2.0;
    format      ascii;
    class       dictionary;
    location    "constant";
    object      transportProperties;
}}
transportModel  Newtonian;
nu              [0 2 -1 0 0 0 0] {kinematic_visc:.6g};
"""
    (case_dir / "constant" / "transportProperties").write_text(transport, encoding="utf-8")

    turb = """FoamFile
{
    version     2.0;
    format      ascii;
    class       dictionary;
    location    "constant";
    object      turbulenceProperties;
}
simulationType laminar;
"""
    (case_dir / "constant" / "turbulenceProperties").write_text(turb, encoding="utf-8")

    u_field = f"""FoamFile
{{
    version     2.0;
    format      ascii;
    class       volVectorField;
    object      U;
}}
dimensions      [0 1 -1 0 0 0 0];
internalField   uniform ({inlet_velocity:.6g} 0 0);
boundaryField
{{
    inlet           {{ type fixedValue; value uniform ({inlet_velocity:.6g} 0 0); }}
    outlet          {{ type zeroGradient; }}
    walls           {{ type noSlip; }}
    frontAndBack    {{ type {front_back_type}; }}
}}
"""
    p_field = f"""FoamFile
{{
    version     2.0;
    format      ascii;
    class       volScalarField;
    object      p;
}}
dimensions      [0 2 -2 0 0 0 0];
internalField   uniform 0;
boundaryField
{{
    inlet           {{ type zeroGradient; }}
    outlet          {{ type fixedValue; value uniform 0; }}
    walls           {{ type zeroGradient; }}
    frontAndBack    {{ type {front_back_type}; }}
}}
"""
    ua_field = f"""FoamFile
{{
    version     2.0;
    format      ascii;
    class       volVectorField;
    object      Ua;
}}
dimensions      [0 1 -1 0 0 0 0];
internalField   uniform (0 0 0);
boundaryField
{{
    inlet           {{ type adjointInletVelocity; value uniform (0 0 0); }}
    outlet          {{ type adjointOutletVelocity; value uniform (0 0 0); }}
    walls           {{ type adjointWallVelocity; value uniform (0 0 0); }}
    frontAndBack    {{ type {front_back_type}; }}
}}
"""
    pa_field = f"""FoamFile
{{
    version     2.0;
    format      ascii;
    class       volScalarField;
    object      pa;
}}
dimensions      [0 2 -2 0 0 0 0];
internalField   uniform 0;
boundaryField
{{
    inlet           {{ type zeroGradient; }}
    outlet          {{ type adjointOutletPressure; value uniform 0; }}
    walls           {{ type zeroGradient; }}
    frontAndBack    {{ type {front_back_type}; }}
}}
"""
    (case_dir / "0" / "U").write_text(u_field, encoding="utf-8")
    (case_dir / "0" / "p").write_text(p_field, encoding="utf-8")
    (case_dir / "0" / "Ua").write_text(ua_field, encoding="utf-8")
    (case_dir / "0" / "pa").write_text(pa_field, encoding="utf-8")

    return {
        "domain_length": length_x,
        "domain_height": height_y,
        "domain_depth": depth_z,
        "inlet_velocity": inlet_velocity,
        "kinematic_viscosity": kinematic_visc,
        "nx": nx,
        "ny": ny,
        "nz": nz,
        "objective_type": objective_type,
        "manager_mode": manager_mode,
        "n_primal_iters": n_primal,
        "n_adjoint_iters": n_adjoint,
        "n_design_cycles": n_cycles,
    }


def parse_adjoint_log_and_objectives(case_dir: Path, log_text: str) -> Dict[str, Any]:
    """Parse real primal/adjoint residuals and postProcessing objective histories."""
    primal_residuals: Dict[str, List[float]] = {}
    adjoint_residuals: Dict[str, List[float]] = {}
    res_pat = re.compile(
        r"Solving for\s+([A-Za-z0-9_]+),\s+Initial residual\s*=\s*([0-9eE+\-.]+)",
    )
    for field_name, val_str in res_pat.findall(log_text or ""):
        try:
            fv = float(val_str)
        except ValueError:
            continue
        if field_name in ("pa", "Ua", "Uax", "Uay", "Uaz"):
            adjoint_residuals.setdefault(field_name, []).append(fv)
        else:
            primal_residuals.setdefault(field_name, []).append(fv)

    objective_history: List[Dict[str, float]] = []
    # 1. Check postProcessing/ or optimisation/objective/ files written by adjointOptimisationFoam
    for candidate_root in (case_dir / "postProcessing", case_dir / "optimisation"):
        if not candidate_root.exists():
            continue
        for fpath in sorted(candidate_root.rglob("*")):
            if not fpath.is_file():
                continue
            if fpath.suffix.lower() in (".vtk", ".vtu", ".vtp", ".bin"):
                continue
            try:
                text = fpath.read_text(encoding="utf-8", errors="ignore")
            except Exception:
                continue
            for line in text.splitlines():
                stripped = line.strip()
                if not stripped or stripped.startswith("#"):
                    continue
                parts = stripped.split()
                if len(parts) >= 2:
                    try:
                        step = float(parts[0])
                        val = float(parts[1])
                        if math.isfinite(step) and math.isfinite(val):
                            objective_history.append({"cycle": step, "value": val})
                    except ValueError:
                        continue
            if objective_history:
                break
        if objective_history:
            break

    # 2. Also parse objective printouts directly from solver.log (e.g. "PtLoss = 0.1234")
    if not objective_history:
        obj_pat = re.compile(r"\b(?:PtLoss|drag|objective|J)\s*(?:=|:)\s*([+-]?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)", re.I)
        for idx, match in enumerate(obj_pat.finditer(log_text or ""), start=1):
            try:
                val = float(match.group(1))
                if math.isfinite(val):
                    objective_history.append({"cycle": float(idx), "value": val})
            except ValueError:
                continue

    initial_obj = objective_history[0]["value"] if objective_history else None
    final_obj = objective_history[-1]["value"] if objective_history else None
    improvement_pct: Optional[float] = None
    if initial_obj is not None and final_obj is not None and abs(initial_obj) > 1e-12:
        improvement_pct = round(((initial_obj - final_obj) / abs(initial_obj)) * 100.0, 4)

    return {
        "objective_history": objective_history[-200:],
        "initial_objective": initial_obj,
        "final_objective": final_obj,
        "improvement_pct": improvement_pct,
        "cycle_count": len(objective_history),
        "primal_final_residuals": {k: v[-1] for k, v in primal_residuals.items() if v},
        "adjoint_final_residuals": {k: v[-1] for k, v in adjoint_residuals.items() if v},
        "primal_iterations": max((len(v) for v in primal_residuals.values()), default=0),
        "adjoint_iterations": max((len(v) for v in adjoint_residuals.values()), default=0),
    }


def _extract_adjoint_vtk_surface(case_dir: Path) -> Optional[Dict[str, Any]]:
    """Find any VTK file written by foamToVTK or adjoint sensitivity output and extract surface metadata."""
    vtk_dir = case_dir / "VTK"
    vtk_files: List[Path] = []
    if vtk_dir.exists():
        vtk_files.extend(sorted(vtk_dir.rglob("*.vtk")))
        vtk_files.extend(sorted(vtk_dir.rglob("*.vtu")))
        vtk_files.extend(sorted(vtk_dir.rglob("*.vtp")))
    if not vtk_files:
        return None
    latest = vtk_files[-1]
    return {
        "vtk_file": str(latest),
        "available_files": [str(p.relative_to(case_dir)) for p in vtk_files[:20]],
    }


def run_openfoam_adjoint_optimization(
    data: Mapping[str, Any],
    *,
    progress_callback: Optional[Callable[[int, str], None]] = None,
) -> Dict[str, Any]:
    """
    Execute a REAL OpenFOAM v2406 `adjointOptimisationFoam` run inside an isolated job directory.
    Strict Zero-Mock: raises `AdjointSolverError(503, "ADJOINT_SOLVER_UNAVAILABLE")` if binary is absent.
    """
    cap = probe_adjoint_capability()
    if not cap.get("adjoint_optimisation_ready"):
        raise AdjointSolverError(
            503,
            "ADJOINT_SOLVER_UNAVAILABLE",
            "OpenFOAM `adjointOptimisationFoam` binary is not available in this runtime. "
            "Run inside the NASEER OpenFOAM v2406 Docker worker container to execute real adjoint optimization.",
        )

    env = _openfoam_adjoint_env()
    adjoint_bin = str(cap["openfoam_adjoint_optimisation"]["path"])
    block_mesh_bin = _find_openfoam_binary("blockMesh", env=env)
    check_mesh_bin = _find_openfoam_binary("checkMesh", env=env)
    foam_to_vtk_bin = _find_openfoam_binary("foamToVTK", env=env)
    if not block_mesh_bin:
        raise AdjointSolverError(503, "BLOCKMESH_UNAVAILABLE", "OpenFOAM `blockMesh` binary not found.")

    base_dir = Path(os.getenv("NASEER_JOB_DIR", "/app/jobs" if Path("/app/jobs").exists() else "jobs"))
    run_id = str(data.get("task_id") or f"adjoint_{uuid.uuid4().hex[:12]}")
    case_dir = base_dir / f"adjoint_{run_id}"
    case_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.perf_counter()
    if progress_callback:
        progress_callback(10, "Generating OpenFOAM v2406 adjointOptimisationFoam case & optimisationDict")
    resolved_cfg = build_openfoam_adjoint_case(case_dir, data)

    logs: List[str] = []

    def _run_step(cmd: List[str], label: str, timeout_s: int) -> subprocess.CompletedProcess[str]:
        proc = subprocess.run(
            cmd,
            cwd=str(case_dir),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            timeout=timeout_s,
            shell=False,
        )
        logs.append(f"=== {label} (rc={proc.returncode}) ===\n{proc.stdout or ''}")
        return proc

    if progress_callback:
        progress_callback(25, "Running OpenFOAM blockMesh")
    bm = _run_step([block_mesh_bin], "blockMesh", timeout_s=120)
    if bm.returncode != 0:
        (case_dir / "solver.log").write_text("\n".join(logs), encoding="utf-8")
        raise AdjointSolverError(500, "BLOCKMESH_FAILED", f"blockMesh failed (rc={bm.returncode}).")

    if check_mesh_bin:
        if progress_callback:
            progress_callback(35, "Running OpenFOAM checkMesh quality verification")
        _run_step([check_mesh_bin], "checkMesh", timeout_s=120)

    if progress_callback:
        progress_callback(50, "Running OpenFOAM adjointOptimisationFoam primal + adjoint solver")
    adj = _run_step([adjoint_bin], "adjointOptimisationFoam", timeout_s=600)

    if foam_to_vtk_bin:
        if progress_callback:
            progress_callback(88, "Exporting adjoint sensitivity fields via foamToVTK -latestTime")
        _run_step([foam_to_vtk_bin, "-latestTime"], "foamToVTK", timeout_s=120)

    combined_log = "\n".join(logs)
    (case_dir / "solver.log").write_text(combined_log, encoding="utf-8")

    parsed = parse_adjoint_log_and_objectives(case_dir, combined_log)
    vtk_info = _extract_adjoint_vtk_surface(case_dir)
    elapsed_s = round(time.perf_counter() - t0, 3)

    if adj.returncode != 0:
        raise AdjointSolverError(
            500,
            "ADJOINT_SOLVER_FAILED",
            f"adjointOptimisationFoam exited with code {adj.returncode}. Inspect {case_dir / 'solver.log'}.",
        )

    if progress_callback:
        progress_callback(100, "OpenFOAM adjointOptimisationFoam completed")

    return {
        "status": "COMPLETED",
        "solver_engine": "OpenFOAM v2406 adjointOptimisationFoam",
        "physics_type": "adjoint_openfoam",
        "case_directory": str(case_dir),
        "config": resolved_cfg,
        "process_time": elapsed_s,
        "vtk_artifacts": vtk_info,
        **parsed,
    }
