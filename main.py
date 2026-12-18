import asyncio
import base64
import hmac
import io
import json
import math
import os
import shutil
import tempfile
import time
import uuid
import zipfile
from datetime import datetime, timezone
from enum import Enum
from json import JSONDecodeError
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional

try:
    import redis as redis_lib
except ImportError:
    redis_lib = None  # type: ignore[assignment]

import uvicorn
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile, status
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response, StreamingResponse
try:
    from fastapi.responses import FileResponse
except ImportError:
    FileResponse = Response  # type: ignore[assignment,misc]
from pydantic import BaseModel, ConfigDict, Field, ValidationInfo, field_validator, model_validator
try:
    from starlette.background import BackgroundTask
except ImportError:
    class BackgroundTask:  # type: ignore[no-redef]
        def __init__(self, func, *args, **kwargs):
            self.func = func
            self.args = args
            self.kwargs = kwargs

from backend.cad_occ import (
    HAS_GMSH,
    CadBackendUnavailableError,
    CadPreparationError,
    extract_fluid_volume,
    inspect_cad_assembly,
    prepare_multibody_assembly,
)
from backend.adjoint_optimizer import AdjointSolverError, probe_adjoint_capability
from backend.design_optimizer import DesignOptimizationService, HAS_OPTUNA, OptimizationError
from backend.file_parser import parse_engineering_file
from backend.enterprise_saas_store import EnterpriseSaaSStore, SaaSStoreError
from backend.physics_ai_surrogate import PhysicsAISurrogateService, SurrogateError
from backend.project_store import ProjectStoreError, ProjectStoreService
from backend.rate_limiter import (
    SlidingWindowRateLimiter,
    classify_rate_limit_bucket,
    is_rate_limit_enabled,
)
from backend.solver_diagnostics import DiagnosticsError, diagnose_job, sanitize_parameter_patch
from backend.volumetric_post import (
    HAS_PYVISTA,
    VolumetricBackendUnavailableError,
    VolumetricDataUnavailableError,
    compute_volumetric_isosurface,
    compute_volumetric_slice,
    compute_volumetric_streamlines,
    export_case_surface_binary,
    get_case_volume_metadata,
)
from backend.vv_metrics import KeyResultUnavailable, MeshStudyError, key_result_specs, resolve_key_result, run_mesh_study
from cae_repository import JobRepository
from enterprise_security import (
    EnterpriseSecurityService,
    ProductionConfigError,
    SecurityError,
    validate_production_config,
)
from object_storage import ObjectStorageError, ObjectStorageService
from universal_dispatcher import (
    REDIS_URL,
    WORKER_HEARTBEAT_PREFIX,
    call_gmsh_mesher,
    celery_app,
    classify_physics,
    compute_wall_clock_sec,
    execute_simulation,
    find_openfoam_checkpoints,
    preview_cad_geometry,
    probe_worker_capabilities,
    resume_openfoam_case,
    sample_node_telemetry,
)
from vv_regression_suite import (
    VV_BENCHMARK_BY_ID,
    generate_vv_certificate_markdown,
    list_vv_benchmarks,
    run_vv_suite,
)

job_repository = JobRepository()
security_service = EnterpriseSecurityService(job_repository.engine)
object_storage = ObjectStorageService()
project_store = ProjectStoreService(job_repository.engine, object_storage=object_storage)
saas_store = EnterpriseSaaSStore(job_repository.engine)
surrogate_service = PhysicsAISurrogateService(job_repository.engine, job_repository=job_repository)
optimization_service = DesignOptimizationService(
    job_repository.engine,
    job_repository=job_repository,
    surrogate_service=surrogate_service,
)

# Fail-fast production configuration safety guard (only active when NASEER_ENV=production)
validate_production_config()

from backend.preflight_gatekeeper import (
    QUEUE_FAST,
    QUEUE_HEAVY,
    QUEUE_STANDARD,
    PreflightRejectionError,
    enforce_preflight,
    evaluate_preflight,
    QueueBackpressureError,
    enforce_queue_backpressure,
    read_redis_queue_depths,
    resolve_static_task_queue,
)

app = FastAPI(title="NASEER Universal CAE Engine API")


def _resolve_allowed_origins() -> List[str]:
    configured = (os.getenv("NASEER_ALLOWED_ORIGINS") or "").strip()
    if configured:
        origins = [o.strip().rstrip("/") for o in configured.split(",") if o.strip() and o.strip() != "*"]
        if origins:
            return origins
    defaults = [
        "http://localhost:3000",
        "http://127.0.0.1:3000",
        "http://localhost:5173",
        "http://127.0.0.1:5173",
    ]
    app_url = (os.getenv("APP_URL") or "").strip().rstrip("/")
    if app_url and app_url.startswith(("http://", "https://")) and app_url not in defaults:
        defaults.append(app_url)
    return defaults


app.add_middleware(
    CORSMiddleware,
    allow_origins=_resolve_allowed_origins(),
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "Accept", "X-Requested-With"],
)


def _trusted_proxy_hosts() -> set[str]:
    hosts = {"127.0.0.1", "::1", "localhost"}
    raw = (os.getenv("NASEER_TRUSTED_PROXIES") or "").strip()
    if raw:
        for item in raw.split(","):
            cleaned = item.strip()
            if cleaned:
                hosts.add(cleaned)
    return hosts


def _is_trusted_proxy_peer(host: str, trusted_entries: set[str]) -> bool:
    import ipaddress as _ipaddress
    h = (host or "").strip()
    if not h:
        return False
    if h in trusted_entries:
        return True
    try:
        ip_obj = _ipaddress.ip_address(h)
    except ValueError:
        return False
    for entry in trusted_entries:
        if "/" not in entry:
            continue
        try:
            if ip_obj in _ipaddress.ip_network(entry, strict=False):
                return True
        except ValueError:
            continue
    return False


def _extract_client_ip(request: Request) -> str:
    peer = str(request.client.host).strip()[:64] if (request.client and request.client.host) else ""
    trusted = _trusted_proxy_hosts()
    if peer and _is_trusted_proxy_peer(peer, trusted):
        xff = (request.headers.get("x-forwarded-for") or "").strip()
        if xff:
            hops = [h.strip() for h in xff.split(",") if h.strip()]
            for hop in reversed(hops):
                if not _is_trusted_proxy_peer(hop, trusted):
                    return hop[:64]
            if hops:
                return hops[0][:64]
    if peer:
        return peer
    return "local"


def _rate_limiter_redis_factory() -> Optional[Any]:
    return _get_redis_client()


rate_limiter = SlidingWindowRateLimiter(redis_client_factory=_rate_limiter_redis_factory)


def _register_http_middleware(fn):
    """Register FastAPI HTTP middleware when real FastAPI is active (safe under bare-host test shims)."""
    if hasattr(app, "middleware"):
        return app.middleware("http")(fn)
    return fn


@_register_http_middleware
async def sliding_window_rate_limit_middleware(request: Request, call_next):
    """Commercial sliding-window rate limiter for auth, compute, and general API buckets."""
    if not is_rate_limit_enabled():
        return await call_next(request)

    bucket = classify_rate_limit_bucket(request.method, request.url.path)
    if bucket is None:
        return await call_next(request)

    client_key = _extract_client_ip(request)
    if bucket == "compute":
        auth_header = request.headers.get("authorization")
        if auth_header:
            try:
                actor = security_service.resolve_actor(auth_header, require_role="viewer")
                client_key = f"ws:{_actor_workspace(actor)}"
            except Exception:
                pass

    decision = rate_limiter.check(bucket, client_key)
    if not decision.allowed:
        return JSONResponse(
            status_code=getattr(status, "HTTP_429_TOO_MANY_REQUESTS", 429),
            headers={
                "Retry-After": str(decision.retry_after_sec),
                "X-RateLimit-Limit": str(decision.limit),
                "X-RateLimit-Remaining": "0",
            },
            content={
                "success": False,
                "code": "RATE_LIMIT_EXCEEDED",
                "error": f"Rate limit exceeded for '{decision.bucket}' bucket ({decision.limit} req/min). Retry in {decision.retry_after_sec}s.",
                "retry_after_sec": decision.retry_after_sec,
            },
        )

    response = await call_next(request)
    response.headers["X-RateLimit-Limit"] = str(decision.limit)
    response.headers["X-RateLimit-Remaining"] = str(decision.remaining)
    return response


@_register_http_middleware
async def commercial_security_headers_middleware(request: Request, call_next):
    """Attach standard commercial HTTP security headers on all API responses."""
    response = await call_next(request)
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "DENY")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
    env_mode = (os.getenv("NASEER_ENV") or "").strip().lower()
    forwarded_proto = (request.headers.get("x-forwarded-proto") or "").strip().lower()
    if env_mode == "production" or forwarded_proto == "https" or request.url.scheme == "https":
        response.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
    return response


# ---------------------------------------------------------
# 1. Pydantic Models for Input Validation
# ---------------------------------------------------------
class PhysicsType(str, Enum):
    CFD_INCOMPRESSIBLE = "CFD_Incompressible"
    CFD_COMPRESSIBLE = "CFD_Compressible"
    STRUCTURAL_STATIC = "Structural_Static"
    STRUCTURAL_DYNAMIC = "Structural_Dynamic"
    STRUCTURAL_BUCKLING = "Structural_Buckling"
    THERMAL_TRANSIENT = "Thermal_Transient"
    THERMAL_STEADY = "Thermal_Steady"
    THERMAL_RADIATION = "Thermal_Radiation"
    THERMAL_STRUCTURAL = "Thermal_Structural"
    CHT_COUPLED = "CHT_Coupled"
    CHT_MULTIREGION = "CHT_MultiRegion"
    FSI_2WAY = "FSI_2Way"
    MULTIPHASE_VOF = "Multiphase_VOF"
    ELECTROMAGNETIC = "Electromagnetic"
    ACOUSTICS = "Acoustics"
    MULTIPHYSICS = "Multiphysics"
    # UI studio canonical aliases
    CFD = "CFD"
    FEA = "FEA"
    THERMAL = "Thermal"


class ExecutionMode(str, Enum):
    DIRECT = "direct"
    CELERY = "celery"


class SimulationRequest(BaseModel):
    model_config = ConfigDict(extra="allow")

    simulation_type: PhysicsType
    execution_mode: ExecutionMode = ExecutionMode.CELERY
    velocity: Optional[float] = Field(default=1.0, description="Velocity in m/s")
    temperature: Optional[float] = Field(default=293.15, description="Temperature value")
    temperature_unit: Optional[str] = Field(default="K", pattern="^(K|C|F)$")
    pressure: Optional[float] = Field(default=101325.0, description="Absolute pressure in Pa")
    displacement: Optional[float] = Field(default=0.0, description="Structural displacement in meters")
    mesh_size: Optional[float] = Field(default=0.1, gt=0.0, description="Characteristic mesh size")
    width_x: Optional[float] = Field(default=1.0, description="Domain width in meters")
    height_y: Optional[float] = Field(default=0.4, description="Domain height in meters")
    depth_z: Optional[float] = Field(default=0.1, description="Domain depth in meters")

    # Material & thermal properties
    thermal_conductivity_k: Optional[float] = Field(default=400.0, description="Thermal conductivity in W/(m K)")
    young_modulus: Optional[float] = Field(default=210e9, description="Young's Modulus in Pa")
    poisson_ratio: Optional[float] = Field(default=0.3, description="Poisson's ratio")
    density: Optional[float] = Field(default=7850.0, description="Density in kg/m3")
    specific_heat: Optional[float] = Field(default=460.0, description="Specific heat capacity in J/(kg K)")
    thermal_expansion: Optional[float] = Field(default=1.2e-5, description="Thermal expansion coeff (1/K)")

    # Boundary temperatures
    bc_left_temp: Optional[float] = Field(default=373.15, description="Left edge (x = 0) temperature")
    bc_right_temp: Optional[float] = Field(default=293.15, description="Right edge (x = width) temperature")
    bc_top_temp: Optional[float] = Field(default=293.15, description="Top edge (y = height) temperature")
    bc_bottom_temp: Optional[float] = Field(default=293.15, description="Bottom edge (y = 0) temperature")

    # Extended CAE controls preserved for OpenFOAM / CalculiX / ElmerFEM / Gmsh
    turbulence_model: Optional[str] = Field(default="laminar")
    fluid_properties: Optional[Dict[str, Any]] = None
    fluid_density: Optional[float] = None
    dynamic_viscosity: Optional[float] = None
    time_mode: Optional[str] = Field(default="steady")
    time_step: Optional[float] = None
    end_time: Optional[float] = None
    gravity_enabled: Optional[bool] = False
    gravity_y: Optional[float] = Field(default=-9.81)
    discretization_scheme: Optional[str] = Field(default="second_order")
    relaxation_p: Optional[float] = None
    relaxation_u: Optional[float] = None
    relaxation_t: Optional[float] = None
    residual_target: Optional[float] = None
    heat_flux: Optional[float] = None
    convection_h: Optional[float] = None
    emissivity: Optional[float] = None
    ambient_temp_c: Optional[float] = None
    pressure_load_mpa: Optional[float] = None
    force_n: Optional[float] = None
    support_type: Optional[str] = Field(default="cantilever")
    nonlinear: Optional[bool] = False
    material_model: Optional[str] = Field(default="linear_elastic")
    yield_stress_pa: Optional[float] = None
    tangent_modulus_pa: Optional[float] = None
    hyper_c10_pa: Optional[float] = None
    hyper_d1_inv_pa: Optional[float] = None
    modes_count: Optional[int] = None
    contact_type: Optional[str] = Field(default="Bonded")
    friction_coeff: Optional[float] = None
    mrf_enabled: Optional[bool] = False
    mrf_omega_rad_s: Optional[float] = None
    mrf_radius: Optional[float] = None
    mrf_axis: Optional[Any] = None
    mrf_origin: Optional[List[float]] = None
    solver_iterations: Optional[int] = None
    parallel_cores: Optional[int] = Field(default=1, ge=1, le=64)
    element_order: Optional[int] = Field(default=1)
    inflation_layers: Optional[int] = None
    first_layer_height: Optional[float] = None
    growth_rate: Optional[float] = None
    boundary_markers: Optional[List[Dict[str, Any]]] = None
    boundary_patches: Optional[List[Dict[str, Any]]] = None
    region_box: Optional[Dict[str, Any]] = None
    cad_stl_b64: Optional[str] = None
    cad_file_b64: Optional[str] = None
    cad_filename: Optional[str] = None
    uploaded_file_path: Optional[str] = None
    prepared_cad_path: Optional[str] = None
    cad_unit_override: Optional[str] = None
    body_assignments: Optional[List[Dict[str, Any]]] = None
    inp_deck: Optional[str] = None
    openfoam_archive_b64: Optional[str] = None
    em_parameters: Optional[Dict[str, Any]] = None
    em_submode: Optional[str] = None
    electrical_conductivity: Optional[float] = None
    relative_permeability: Optional[float] = None
    relative_permittivity: Optional[float] = None
    current_density: Optional[float] = None
    allow_poor_mesh: Optional[bool] = Field(
        default=False,
        description="Explicitly allow OpenFOAM solver launch when checkMesh returns a FAIL verdict.",
    )
    # Directive 07: Adaptive Courant time-stepping & Multiphysics Coupling (preCICE 2-Way FSI / Multi-Region CHT)
    adaptive_time_stepping: Optional[bool] = Field(default=False)
    max_co: Optional[float] = Field(default=None, gt=0.0, le=10.0)
    max_alpha_co: Optional[float] = Field(default=None, gt=0.0, le=5.0)
    max_delta_t: Optional[float] = Field(default=None, gt=0.0)
    coupling_scheme: Optional[str] = Field(default=None, pattern="^(parallel-implicit|serial-implicit)$")
    coupling_max_iterations: Optional[int] = Field(default=None, ge=1, le=200)
    coupling_rel_tol: Optional[float] = Field(default=None, gt=0.0, lt=1.0)
    solid_thickness: Optional[float] = Field(default=None, gt=0.0)
    solid_conductivity_k: Optional[float] = Field(default=None, gt=0.0)

    @field_validator(
        "velocity", "pressure", "displacement", "temperature", "width_x", "height_y", "depth_z",
        "thermal_conductivity_k", "young_modulus", "poisson_ratio", "density",
        "bc_left_temp", "bc_right_temp", "bc_top_temp", "bc_bottom_temp",
        "yield_stress_pa", "tangent_modulus_pa", "hyper_c10_pa", "hyper_d1_inv_pa",
        "friction_coeff", "mrf_omega_rad_s", "mrf_radius",
        "max_co", "max_alpha_co", "max_delta_t", "coupling_rel_tol",
        "solid_thickness", "solid_conductivity_k",
    )
    @classmethod
    def validate_finite_numbers(cls, value: Optional[float], info: ValidationInfo) -> Optional[float]:
        if value is not None:
            if isinstance(value, bool) or math.isnan(value) or math.isinf(value):
                raise ValueError("Numeric fields must be finite numbers.")
            if info.field_name in ("width_x", "height_y", "depth_z", "mrf_radius") and value <= 0.0:
                raise ValueError(f"{info.field_name} must be strictly greater than 0 (meters).")
            if info.field_name in ("thermal_conductivity_k", "young_modulus", "density", "yield_stress_pa", "hyper_c10_pa") and value <= 0.0:
                raise ValueError(f"{info.field_name} must be strictly greater than 0.")
            if info.field_name in ("friction_coeff", "hyper_d1_inv_pa", "tangent_modulus_pa") and value < 0.0:
                raise ValueError(f"{info.field_name} must be non-negative.")
        return value

    @model_validator(mode="after")
    def normalize_and_validate_physics(self) -> "SimulationRequest":
        unit = self.temperature_unit

        def to_kelvin(value: float) -> float:
            if unit == "C":
                return value + 273.15
            if unit == "F":
                return (value - 32) * 5 / 9 + 273.15
            return value

        if self.temperature is not None:
            t_kelvin = to_kelvin(self.temperature)
            if t_kelvin < 50.0 or t_kelvin > 5000.0:
                raise ValueError(f"Normalized temperature ({t_kelvin:.2f} K) outside physical bounds [50K, 5000K].")
            self.temperature = t_kelvin

        for name in ("bc_left_temp", "bc_right_temp", "bc_top_temp", "bc_bottom_temp"):
            value = getattr(self, name)
            if value is None or name not in self.model_fields_set:
                continue
            t_kelvin = to_kelvin(value)
            if t_kelvin < 50.0 or t_kelvin > 5000.0:
                raise ValueError(f"{name} ({t_kelvin:.2f} K after normalization) outside physical bounds.")
            setattr(self, name, t_kelvin)
        self.temperature_unit = "K"

        if self.simulation_type == PhysicsType.CFD_COMPRESSIBLE:
            if self.pressure is None or self.pressure <= 0.0:
                raise ValueError("Compressible CFD requires a strictly positive absolute pressure (Pa).")

        if self.simulation_type in (PhysicsType.CFD_INCOMPRESSIBLE, PhysicsType.CHT_COUPLED, PhysicsType.MULTIPHASE_VOF):
            fluid_props = self.fluid_properties if isinstance(self.fluid_properties, dict) else {}

            def _is_positive(value: Any) -> bool:
                return (
                    isinstance(value, (int, float))
                    and not isinstance(value, bool)
                    and math.isfinite(value)
                    and value > 0.0
                )

            missing_fluid: List[str] = []
            if not (_is_positive(self.fluid_density) or _is_positive(fluid_props.get("density"))):
                missing_fluid.append("fluid_density (kg/m3)")
            if not (
                _is_positive(self.dynamic_viscosity)
                or _is_positive(fluid_props.get("dynamic_viscosity"))
                or _is_positive(fluid_props.get("viscosity"))
            ):
                missing_fluid.append("dynamic_viscosity (Pa s)")
            if missing_fluid:
                raise ValueError(
                    f"{self.simulation_type.value} requires explicit fluid properties: {', '.join(missing_fluid)}. "
                    "Refusing to fall back to solid-material defaults."
                )
        return self

    def to_solver_payload(self) -> dict:
        payload = self.model_dump(mode="json")

        def or_default(name: str, default: float) -> float:
            value = getattr(self, name)
            return value if value is not None else default

        width_x = or_default("width_x", 1.0)
        height_y = or_default("height_y", 0.4)
        depth_z = or_default("depth_z", 0.1)
        mesh_size = or_default("mesh_size", 0.1)
        conductivity = or_default("thermal_conductivity_k", 400.0)
        young = or_default("young_modulus", 210e9)
        poisson = or_default("poisson_ratio", 0.3)
        rho = or_default("density", 7850.0)
        cp_val = or_default("specific_heat", 460.0)
        alpha_val = or_default("thermal_expansion", 1.2e-5)

        payload.update({
            "width_x": width_x,
            "height_y": height_y,
            "depth_z": depth_z,
            "mesh_size": mesh_size,
        })
        payload["domain"] = {"width_x": width_x, "height_y": height_y, "depth_z": depth_z}
        payload["mesh_settings"] = {"mesh_size": mesh_size}
        payload["material_properties"] = {
            "thermal_conductivity_k": conductivity,
            "young_modulus": young,
            "poisson_ratio": poisson,
            "density": rho,
            "specific_heat": cp_val,
            "thermal_expansion": alpha_val,
        }
        payload["material"] = payload["material_properties"]

        # Fluid solvers read these top-level keys as *fluid* properties (_compute_effective_fluid_props). The field
        # defaults above are solid (steel) values, so for fluid types they are forwarded only when the caller set them.
        if self.simulation_type in (PhysicsType.CFD_INCOMPRESSIBLE, PhysicsType.CFD_COMPRESSIBLE, PhysicsType.CHT_COUPLED, PhysicsType.MULTIPHASE_VOF):
            for solid_default_key in ("density", "thermal_conductivity_k", "specific_heat"):
                if solid_default_key not in self.model_fields_set:
                    payload.pop(solid_default_key, None)

        fluid_props = dict(payload.get("fluid_properties") or {})
        if self.fluid_density is not None and self.fluid_density > 0:
            fluid_props.setdefault("density", self.fluid_density)
        if self.dynamic_viscosity is not None and self.dynamic_viscosity > 0:
            fluid_props.setdefault("viscosity", self.dynamic_viscosity)
        if "dynamic_viscosity" not in fluid_props and "viscosity" in fluid_props:
            fluid_props["dynamic_viscosity"] = fluid_props["viscosity"]
        if fluid_props:
            payload["fluid_properties"] = fluid_props

        def kelvin_to_celsius(name: str, default_kelvin: float) -> dict:
            return {"value": or_default(name, default_kelvin) - 273.15}

        extra_bcs = payload.get("boundary_conditions") if isinstance(payload.get("boundary_conditions"), dict) else {}
        payload["boundary_conditions"] = {
            **extra_bcs,
            "left_edge_x0": kelvin_to_celsius("bc_left_temp", 373.15),
            "right_edge_x1": kelvin_to_celsius("bc_right_temp", 293.15),
            "top_edge_y1": kelvin_to_celsius("bc_top_temp", 293.15),
            "bottom_edge_y0": kelvin_to_celsius("bc_bottom_temp", 293.15),
        }
        return payload


class MeshGenerateRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    width_x: float = Field(default=1.0, gt=0.0)
    height_y: float = Field(default=0.4, gt=0.0)
    depth_z: float = Field(default=0.2, gt=0.0)
    mesh_size: float = Field(default=0.05, gt=0.0)
    dimension: int = Field(default=3, ge=2, le=3)
    element_order: int = Field(default=1, ge=1, le=2)
    inflation_layers: int = Field(default=0, ge=0, le=30)
    first_layer_height: float = Field(default=0.002, gt=0.0)
    growth_rate: float = Field(default=1.2, ge=1.0, le=3.0)
    cad_stl_b64: Optional[str] = None
    cad_file_b64: Optional[str] = None
    cad_filename: Optional[str] = None
    uploaded_file_path: Optional[str] = None
    prepared_cad_path: Optional[str] = None
    cad_unit_override: Optional[str] = None
    body_assignments: Optional[List[Dict[str, Any]]] = None
    execution_mode: ExecutionMode = ExecutionMode.CELERY


class CadPreviewRequest(BaseModel):
    model_config = ConfigDict(extra="allow")
    cad_stl_b64: Optional[str] = None
    cad_file_b64: Optional[str] = None
    cad_filename: Optional[str] = None
    uploaded_file_path: Optional[str] = None
    prepared_cad_path: Optional[str] = None
    cad_unit_override: Optional[str] = None


class CadInspectRequest(BaseModel):
    cad_file_b64: Optional[str] = None
    cad_stl_b64: Optional[str] = None
    cad_filename: Optional[str] = Field(default=None, max_length=255)
    uploaded_file_path: Optional[str] = Field(default=None, max_length=512)
    prepared_cad_path: Optional[str] = Field(default=None, max_length=512)
    unit_override: Optional[str] = Field(default=None, max_length=16)


class CadExtractFluidRequest(BaseModel):
    cad_file_b64: Optional[str] = None
    cad_stl_b64: Optional[str] = None
    cad_filename: Optional[str] = Field(default=None, max_length=255)
    uploaded_file_path: Optional[str] = Field(default=None, max_length=512)
    prepared_cad_path: Optional[str] = Field(default=None, max_length=512)
    mode: str = Field(..., pattern="^(external_enclosure|internal_cavity)$")
    unit_override: Optional[str] = Field(default=None, max_length=16)
    upstream_mult: float = Field(default=3.0, gt=0.0, le=100.0)
    downstream_mult: float = Field(default=6.0, gt=0.0, le=200.0)
    lateral_mult: float = Field(default=2.5, gt=0.0, le=100.0)
    flow_axis: str = Field(default="x", pattern="^[xyzXYZ]$")
    keep_solids: bool = False
    seed_point: Optional[List[float]] = Field(default=None, min_length=3, max_length=3)


class CadPrepareAssemblyRequest(BaseModel):
    cad_file_b64: Optional[str] = None
    cad_stl_b64: Optional[str] = None
    cad_filename: Optional[str] = Field(default=None, max_length=255)
    uploaded_file_path: Optional[str] = Field(default=None, max_length=512)
    prepared_cad_path: Optional[str] = Field(default=None, max_length=512)
    unit_override: Optional[str] = Field(default=None, max_length=16)
    conformal_cht: bool = True
    body_assignments: List[Dict[str, Any]] = Field(default_factory=list)


class ParametricSweepRequest(SimulationRequest):
    sweep_parameter: str = Field(default="velocity")
    values: List[float] = Field(..., min_length=2, max_length=25)


class VolumetricSliceRequest(BaseModel):
    axis: str = Field(default="z", pattern="^[xyzXYZ]$")
    offset_ratio: float = Field(default=0.0, ge=-0.98, le=0.98)
    field: Optional[str] = Field(default=None, max_length=128)


class VolumetricStreamlinesRequest(BaseModel):
    vector_field: Optional[str] = Field(default=None, max_length=128)
    n_seeds: int = Field(default=80, ge=1, le=500)
    seed_origin: Optional[List[float]] = Field(default=None, min_length=3, max_length=3)
    seed_radius: Optional[float] = Field(default=None, gt=0.0)
    max_time: Optional[float] = Field(default=None, gt=0.0)


class VolumetricIsoSurfaceRequest(BaseModel):
    field: str = Field(..., min_length=1, max_length=128)
    iso_value: float = Field(...)


# ---------------------------------------------------------
# 2. Exception Handlers
# ---------------------------------------------------------
@app.exception_handler(JSONDecodeError)
async def json_decode_error_handler(request: Request, exc: JSONDecodeError):
    return JSONResponse(
        status_code=status.HTTP_400_BAD_REQUEST,
        content={"success": False, "code": "INVALID_JSON", "error": f"Malformed JSON request at line {exc.lineno}"},
    )


@app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    details = [
        {"loc": list(error.get("loc", ())), "msg": str(error.get("msg", "")), "type": str(error.get("type", ""))}
        for error in exc.errors()
    ]
    return JSONResponse(
        status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
        content={"success": False, "code": "INVALID_REQUEST", "details": details},
    )


@app.exception_handler(SecurityError)
async def security_error_handler(request: Request, exc: SecurityError):
    return JSONResponse(
        status_code=exc.status_code,
        content={
            "success": False,
            "code": getattr(exc, "code", "SECURITY_POLICY_VIOLATION"),
            "error": exc.detail,
        },
    )


@app.exception_handler(ObjectStorageError)
async def object_storage_error_handler(request: Request, exc: ObjectStorageError):
    return JSONResponse(
        status_code=exc.status_code,
        content={"success": False, "code": "OBJECT_STORAGE_ERROR", "error": exc.detail},
    )


@app.exception_handler(ProjectStoreError)
async def project_store_error_handler(request: Request, exc: ProjectStoreError):
    return JSONResponse(
        status_code=exc.status_code,
        content={"success": False, "code": exc.code, "error": exc.detail},
    )


@app.exception_handler(SaaSStoreError)
async def saas_store_error_handler(request: Request, exc: SaaSStoreError):
    return JSONResponse(
        status_code=exc.status_code,
        content={"success": False, "code": exc.code, "error": exc.message},
    )


@app.exception_handler(SurrogateError)
async def surrogate_error_handler(request: Request, exc: SurrogateError):
    return JSONResponse(
        status_code=exc.status_code,
        content={"success": False, "code": exc.code, "error": exc.detail},
    )


@app.exception_handler(OptimizationError)
async def optimization_error_handler(request: Request, exc: OptimizationError):
    return JSONResponse(
        status_code=exc.status_code,
        content={"success": False, "code": exc.code, "error": exc.detail},
    )


@app.exception_handler(AdjointSolverError)
async def adjoint_solver_error_handler(request: Request, exc: AdjointSolverError):
    return JSONResponse(
        status_code=exc.status_code,
        content={"success": False, "code": exc.code, "error": exc.detail},
    )


@app.exception_handler(PreflightRejectionError)
async def preflight_rejection_exception_handler(request: Request, exc: PreflightRejectionError):
    return JSONResponse(status_code=exc.status_code, content=exc.to_response_body())


@app.exception_handler(QueueBackpressureError)
async def queue_backpressure_exception_handler(request: Request, exc: QueueBackpressureError):
    return JSONResponse(status_code=exc.status_code, content=exc.to_response_body(), headers={"Retry-After": str(exc.retry_after_seconds)})


_BACKPRESSURE_REDIS_SKIP_UNTIL: float = 0.0


def _check_queue_backpressure(queue: str, *, incoming_count: int = 1) -> Dict[str, Any]:
    global _BACKPRESSURE_REDIS_SKIP_UNTIL
    import time as _bp_t
    client = _get_redis_client()
    if client is None:
        return {"enforced": False, "queue": queue, "depth": 0}
    is_real = redis_lib is not None and isinstance(client, redis_lib.Redis)
    now = _bp_t.monotonic()
    if is_real and now < _BACKPRESSURE_REDIS_SKIP_UNTIL:
        try: client.close()
        except Exception: pass
        return {"enforced": False, "queue": queue, "depth": 0}
    try:
        res = enforce_queue_backpressure(queue, client, incoming_count=incoming_count)
        if is_real and not res.get("enforced") and os.getenv("NASEER_BACKPRESSURE_ENFORCE", "1").strip().lower() not in {"0", "false", "no", "off"}:
            _BACKPRESSURE_REDIS_SKIP_UNTIL = now + 5.0
        return res
    finally:
        try: client.close()
        except Exception: pass


def _dispatch_celery_task(task_name: str, *, args=None, kwargs=None, task_id=None, queue=None):
    target_queue = queue or resolve_static_task_queue(task_name)
    sk = {}
    if args is not None: sk["args"] = args
    if kwargs is not None: sk["kwargs"] = kwargs
    if task_id is not None: sk["task_id"] = task_id
    try:
        return celery_app.send_task(task_name, queue=target_queue, **sk)
    except TypeError as exc:
        if "queue" not in str(exc): raise
        return celery_app.send_task(task_name, **sk)


@app.exception_handler(DiagnosticsError)
async def diagnostics_error_handler(request: Request, exc: DiagnosticsError):
    return JSONResponse(
        status_code=exc.status_code,
        content={"success": False, "code": exc.code, "error": exc.detail},
    )


def _actor_workspace(actor: Dict[str, Any]) -> str:
    return str(actor.get("workspace_id") or "ws-default").strip() or "ws-default"


def _repo_get_job(task_id: str, workspace_id: Optional[str] = None) -> Optional[Dict[str, Any]]:
    try:
        return job_repository.get(task_id, workspace_id=workspace_id)
    except TypeError:
        job = job_repository.get(task_id)
        if job and workspace_id is not None:
            job_ws = str(job.get("workspace_id") or (job.get("payload") or {}).get("workspace_id") or "ws-default")
            if job_ws != workspace_id:
                return None
        return job


# ---------------------------------------------------------
# 3. API Routes (Unified Port 8000 Authority)
# ---------------------------------------------------------
def _get_redis_client() -> Optional[Any]:
    """Create a short-timeout Redis client for non-blocking worker heartbeat reads."""
    if redis_lib is None:
        return None
    try:
        return redis_lib.Redis.from_url(
            REDIS_URL,
            socket_connect_timeout=1.0,
            socket_timeout=1.0,
            decode_responses=True,
        )
    except Exception:
        return None


def _merge_worker_solvers(
    heartbeat_solvers_list: List[Dict[str, Any]],
    fallback_solvers: Dict[str, Any],
) -> Dict[str, Any]:
    """Merge solver capability maps from live worker heartbeats without fabricating missing binaries."""
    if not heartbeat_solvers_list:
        return fallback_solvers
    merged: Dict[str, Any] = {}
    for solvers_map in heartbeat_solvers_list:
        if not isinstance(solvers_map, dict):
            continue
        for key, entry in solvers_map.items():
            prev = merged.get(key)
            entry_avail = bool(entry.get("available")) if isinstance(entry, dict) else bool(entry)
            prev_avail = bool(prev.get("available")) if isinstance(prev, dict) else bool(prev)
            if key not in merged or (entry_avail and not prev_avail):
                merged[key] = entry
    return merged or fallback_solvers


def _inspect_celery_cluster() -> Dict[str, Any]:
    """Read live worker heartbeats directly from Redis (<20ms) with fast inspect fallback only when empty."""
    local_solvers = probe_worker_capabilities()
    host_cores = os.cpu_count() or 1
    mpi_cores_per_worker = max(1, int(os.getenv("NASEER_MPI_CORES_PER_WORKER", str(min(host_cores, 4)))))
    redis_ok = False
    workers_online = 0
    worker_names: List[str] = []
    workers_detail: List[Dict[str, Any]] = []
    active_tasks_count = 0
    queued_tasks_count = 0
    total_cluster_cores = 0
    worker_solvers = local_solvers
    heartbeat_solvers_list: List[Dict[str, Any]] = []
    queue_telemetry = read_redis_queue_depths(None)

    # 1. Fast non-blocking path: read naseer:worker:heartbeat:* keys directly from Redis
    client = _get_redis_client()
    if client is not None:
        try:
            client.ping()
            redis_ok = True
            queue_telemetry = read_redis_queue_depths(client)
            pattern = f"{WORKER_HEARTBEAT_PREFIX}*"
            raw_keys = list(client.scan_iter(match=pattern)) if hasattr(client, "scan_iter") else list(client.keys(pattern))
            raw_keys = sorted(str(k) for k in raw_keys)
            raw_values: List[Optional[str]] = []
            if raw_keys:
                if hasattr(client, "mget"):
                    raw_values = list(client.mget(raw_keys))
                else:
                    raw_values = [client.get(k) for k in raw_keys]

            for key_name, raw_val in zip(raw_keys, raw_values):
                if not raw_val:
                    continue
                try:
                    hb = json.loads(raw_val) if isinstance(raw_val, str) else raw_val
                except Exception:
                    continue
                if not isinstance(hb, dict):
                    continue
                w_name = str(hb.get("name") or key_name[len(WORKER_HEARTBEAT_PREFIX):])
                concurrency = max(1, int(hb.get("concurrency") or 1))
                node_cores = max(concurrency, int(hb.get("mpi_cores") or mpi_cores_per_worker))
                n_active = max(0, int(hb.get("active_tasks") or 0))
                n_queued = max(0, int(hb.get("queued_tasks") or 0))
                worker_names.append(w_name)
                active_tasks_count += n_active
                queued_tasks_count += n_queued
                total_cluster_cores += node_cores
                workers_detail.append({
                    "name": w_name,
                    "status": str(hb.get("status") or "ONLINE"),
                    "pid": hb.get("pid"),
                    "concurrency": concurrency,
                    "mpi_cores": node_cores,
                    "active_tasks": n_active,
                    "queued_tasks": n_queued,
                    "updated_at_utc": hb.get("updated_at_utc"),
                })
                if isinstance(hb.get("solvers"), dict) and hb["solvers"]:
                    heartbeat_solvers_list.append(hb["solvers"])

            workers_online = len(workers_detail)
            if heartbeat_solvers_list:
                worker_solvers = _merge_worker_solvers(heartbeat_solvers_list, local_solvers)
        except Exception:
            redis_ok = False
        finally:
            try:
                client.close()
            except Exception:
                pass

    # 2. Fast fallback ONLY when no Redis worker heartbeat keys exist yet
    if workers_online == 0:
        try:
            if not redis_ok:
                conn = celery_app.connection_for_read()
                conn.ensure_connection(max_retries=1)
                conn.close()
                redis_ok = True
            inspector = celery_app.control.inspect(timeout=1.0)
            ping_res = inspector.ping() or {}
            if isinstance(ping_res, dict) and ping_res:
                worker_names = sorted(ping_res.keys())
                workers_online = len(worker_names)
                stats_res = inspector.stats() or {}
                active_res = inspector.active() or {}
                reserved_res = inspector.reserved() or {}

                for w_name in worker_names:
                    w_stats = stats_res.get(w_name, {}) if isinstance(stats_res, dict) else {}
                    pool_info = w_stats.get("pool", {}) if isinstance(w_stats, dict) else {}
                    concurrency = int(pool_info.get("max-concurrency") or 1)
                    w_active = active_res.get(w_name, []) if isinstance(active_res, dict) else []
                    w_reserved = reserved_res.get(w_name, []) if isinstance(reserved_res, dict) else []
                    n_active = len(w_active) if isinstance(w_active, list) else 0
                    n_queued = len(w_reserved) if isinstance(w_reserved, list) else 0
                    active_tasks_count += n_active
                    queued_tasks_count += n_queued
                    node_cores = max(concurrency, mpi_cores_per_worker)
                    total_cluster_cores += node_cores
                    workers_detail.append({
                        "name": w_name,
                        "status": "ONLINE",
                        "pid": w_stats.get("pid"),
                        "concurrency": concurrency,
                        "mpi_cores": node_cores,
                        "active_tasks": n_active,
                        "queued_tasks": n_queued,
                    })
        except Exception:
            if not redis_ok:
                redis_ok = False

    if total_cluster_cores == 0:
        total_cluster_cores = host_cores

    return {
        "status": "ONLINE" if redis_ok and workers_online > 0 else ("API_ONLY_NO_WORKER" if redis_ok else "DEGRADED"),
        "service": "NASEER_CAE_API",
        "port": 8000,
        "redis": redis_ok,
        "workers_online": workers_online,
        "worker_names": worker_names,
        "workers": workers_detail,
        "total_cluster_cores": total_cluster_cores,
        "host_cpu_cores": host_cores,
        "mpi_cores_per_worker": mpi_cores_per_worker,
        "active_tasks_count": active_tasks_count,
        "queued_tasks_count": queued_tasks_count,
        "queues": queue_telemetry,
        "solvers": worker_solvers,
        "adjoint_optimisation_ready": bool(
            worker_solvers.get("adjoint_optimisation_ready")
            or (
                isinstance(worker_solvers.get("openfoam_adjoint_optimisation"), dict)
                and worker_solvers["openfoam_adjoint_optimisation"].get("available")
            )
        ),
        "optuna_available": bool(
            HAS_OPTUNA
            or (
                isinstance(worker_solvers.get("optuna"), dict)
                and worker_solvers["optuna"].get("available")
            )
        ),
    }


@app.get("/api/health")
async def health_check():
    """Live probe of container solvers (from worker container if online), Redis broker, and active Celery workers."""
    return _inspect_celery_cluster()


def _check_database_connectivity() -> bool:
    """Execute a real SELECT 1 probe against the active PostgreSQL or SQLite database."""
    try:
        if getattr(job_repository, "_use_sqlalchemy", False) and job_repository.engine is not None:
            from sqlalchemy import text as sa_text

            with job_repository.engine.connect() as conn:
                row = conn.execute(sa_text("SELECT 1")).scalar()
                return row == 1
        conn = job_repository._sqlite_conn()
        try:
            row = conn.execute("SELECT 1").fetchone()
            return bool(row and row[0] == 1)
        finally:
            conn.close()
    except Exception:
        return False


def _collect_real_db_metrics() -> Dict[str, Any]:
    """Query strictly real counts from PostgreSQL/SQLite tables for Prometheus exposition."""
    job_counts: Dict[str, int] = {}
    projects_total = 0
    surrogates_total = 0
    opt_studies_total = 0

    try:
        if getattr(job_repository, "_use_sqlalchemy", False) and job_repository.engine is not None:
            from sqlalchemy import text as sa_text

            with job_repository.engine.connect() as conn:
                for st_row in conn.execute(sa_text("SELECT status, COUNT(*) FROM cae_jobs GROUP BY status")).fetchall():
                    status_key = str(st_row[0] or "UNKNOWN").upper()
                    job_counts[status_key] = int(st_row[1] or 0)
                _ALLOWED_COUNT_TABLES = frozenset({"cae_projects", "cae_surrogate_models", "cae_optimization_studies"})
                for table_name, target in (
                    ("cae_projects", "projects"),
                    ("cae_surrogate_models", "surrogates"),
                    ("cae_optimization_studies", "opt_studies"),
                ):
                    if table_name not in _ALLOWED_COUNT_TABLES:
                        continue
                    try:
                        cnt = int(conn.execute(sa_text(f"SELECT COUNT(*) FROM {table_name}")).scalar() or 0)
                    except Exception:
                        cnt = 0
                    if target == "projects":
                        projects_total = cnt
                    elif target == "surrogates":
                        surrogates_total = cnt
                    else:
                        opt_studies_total = cnt
        else:
            conn = job_repository._sqlite_conn()
            try:
                for st_row in conn.execute("SELECT status, COUNT(*) FROM cae_jobs GROUP BY status").fetchall():
                    status_key = str(st_row[0] or "UNKNOWN").upper()
                    job_counts[status_key] = int(st_row[1] or 0)
                for table_name, target in (
                    ("cae_projects", "projects"),
                    ("cae_surrogate_models", "surrogates"),
                    ("cae_optimization_studies", "opt_studies"),
                ):
                    try:
                        row = conn.execute(f"SELECT COUNT(*) FROM {table_name}").fetchone()
                        cnt = int(row[0] or 0) if row else 0
                    except Exception:
                        cnt = 0
                    if target == "projects":
                        projects_total = cnt
                    elif target == "surrogates":
                        surrogates_total = cnt
                    else:
                        opt_studies_total = cnt
            finally:
                conn.close()
    except Exception:
        pass

    return {
        "job_counts": job_counts,
        "projects_total": projects_total,
        "surrogates_total": surrogates_total,
        "opt_studies_total": opt_studies_total,
    }


def _prom_escape(label_val: str) -> str:
    return str(label_val).replace("\\", "\\\\").replace('"', '\\"').replace("\n", "\\n")


@app.get("/api/health/ready")
async def readiness_probe():
    """Production Kubernetes/Docker readiness probe verifying DB, Redis, and >=1 online worker."""
    db_ok = _check_database_connectivity()
    cluster = _inspect_celery_cluster()
    redis_ok = bool(cluster.get("redis"))
    workers_online = int(cluster.get("workers_online") or 0)
    workers_ok = workers_online >= 1

    failing: List[str] = []
    if not db_ok:
        failing.append("database")
    if not redis_ok:
        failing.append("redis")
    if not workers_ok:
        failing.append("workers")

    ready = len(failing) == 0
    payload = {
        "ready": ready,
        "status": "READY" if ready else "DEGRADED",
        "checks": {
            "database": db_ok,
            "redis": redis_ok,
            "workers": workers_ok,
        },
        "workers_online": workers_online,
        "failing_components": failing,
    }
    return JSONResponse(
        status_code=getattr(status, "HTTP_200_OK", 200) if ready else getattr(status, "HTTP_503_SERVICE_UNAVAILABLE", 503),
        content=payload,
    )


@app.get("/api/metrics")
async def prometheus_metrics(http_request: Request):
    """Real-time Prometheus text exposition format (0.0.4) backed by live DB and worker heartbeats."""
    configured_token = (os.getenv("NASEER_METRICS_TOKEN") or "").strip()
    if configured_token:
        auth_header = (http_request.headers.get("authorization") or "").strip()
        bearer = auth_header[7:].strip() if auth_header.lower().startswith("bearer ") else ""
        header_token = (http_request.headers.get("x-metrics-token") or "").strip()
        supplied = bearer or header_token
        if not supplied or not hmac.compare_digest(supplied, configured_token):
            raise HTTPException(
                status_code=getattr(status, "HTTP_401_UNAUTHORIZED", 401),
                detail={"success": False, "code": "METRICS_UNAUTHORIZED", "error": "Invalid or missing metrics token."},
            )
    else:
        auth_mode = (os.getenv("NASEER_AUTH_MODE") or "local_open").strip().lower()
        client_ip = _extract_client_ip(http_request)
        is_internal_scrape = client_ip in {"127.0.0.1", "::1", "localhost", "testclient"} or client_ip.startswith(
            ("10.", "172.", "192.168.")
        )
        if auth_mode == "enforced" and not is_internal_scrape:
            security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")

    cluster = _inspect_celery_cluster()
    counts = _collect_real_db_metrics()
    workers_online = int(cluster.get("workers_online") or 0)
    total_cores = int(cluster.get("total_cluster_cores") or 0)
    solvers = cluster.get("solvers") if isinstance(cluster.get("solvers"), dict) else {}

    lines: List[str] = [
        "# HELP naseer_workers_online Number of online Celery CAE solver workers reporting heartbeats.",
        "# TYPE naseer_workers_online gauge",
        f"naseer_workers_online {workers_online}",
        "# HELP naseer_cluster_mpi_cores Total available MPI CPU cores across online solver workers.",
        "# TYPE naseer_cluster_mpi_cores gauge",
        f"naseer_cluster_mpi_cores {total_cores}",
        "# HELP naseer_jobs_total Total persisted CAE simulation jobs by status.",
        "# TYPE naseer_jobs_total gauge",
    ]
    job_counts: Dict[str, int] = counts["job_counts"]
    for st_name in sorted(set(["QUEUED", "RUNNING", "COMPLETED", "FAILED", "CANCELLED"]) | set(job_counts.keys())):
        lines.append(f'naseer_jobs_total{{status="{_prom_escape(st_name)}"}} {int(job_counts.get(st_name, 0))}')

    q_info = cluster.get("queues") if isinstance(cluster.get("queues"), dict) else read_redis_queue_depths(None)
    lines.extend(["# HELP naseer_queue_depth Pending tasks per Celery queue.", "# TYPE naseer_queue_depth gauge"])
    for q_name in (QUEUE_FAST, QUEUE_STANDARD, QUEUE_HEAVY):
        lines.append('naseer_queue_depth{queue="' + q_name + '"} ' + str(int((q_info.get("depths") or {}).get(q_name, 0))))
    lines.extend(["# HELP naseer_queue_limit Backpressure limit per Celery queue.", "# TYPE naseer_queue_limit gauge"])
    for q_name in (QUEUE_FAST, QUEUE_STANDARD, QUEUE_HEAVY):
        lines.append('naseer_queue_limit{queue="' + q_name + '"} ' + str(int((q_info.get("limits") or {}).get(q_name, 0))))

    lines.extend([
        "# HELP naseer_projects_total Total persisted workspace CAE projects.",
        "# TYPE naseer_projects_total gauge",
        f"naseer_projects_total {int(counts['projects_total'])}",
        "# HELP naseer_surrogate_models_total Total trained Physics-AI surrogate models.",
        "# TYPE naseer_surrogate_models_total gauge",
        f"naseer_surrogate_models_total {int(counts['surrogates_total'])}",
        "# HELP naseer_optimization_studies_total Total Bayesian/Adjoint design optimization studies.",
        "# TYPE naseer_optimization_studies_total gauge",
        f"naseer_optimization_studies_total {int(counts['opt_studies_total'])}",
        "# HELP naseer_solver_ready Availability flag (1=ready, 0=unavailable) per native CAE solver.",
        "# TYPE naseer_solver_ready gauge",
    ])
    for solver_name, info in sorted(solvers.items()):
        if isinstance(info, dict) and "available" in info:
            ready_val = 1 if info.get("available") else 0
            lines.append(f'naseer_solver_ready{{solver="{_prom_escape(solver_name)}"}} {ready_val}')
        elif isinstance(info, bool):
            lines.append(f'naseer_solver_ready{{solver="{_prom_escape(solver_name)}"}} {1 if info else 0}')

    return Response(
        content="\n".join(lines) + "\n",
        media_type="text/plain; version=0.0.4; charset=utf-8",
    )


@app.get("/api/cluster/status")
async def cluster_status(http_request: Request):
    """Detailed HPC cluster telemetry for multi-worker scaling and live node monitoring."""
    security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    return _inspect_celery_cluster()


@app.get("/api/cluster/compose-file")
async def download_cluster_compose_file(http_request: Request):
    """Serve the multi-worker HPC Docker Compose blueprint (Admin-only, production Caddy-compatible)."""
    security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    app_root = Path(__file__).resolve().parent
    compose_path = (app_root / "docker-compose.cluster.yml").resolve()
    if compose_path.parent != app_root or not compose_path.is_file():
        raise HTTPException(status_code=404, detail="docker-compose.cluster.yml not found on server")
    return Response(
        content=compose_path.read_text(encoding="utf-8"),
        media_type="text/yaml; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="docker-compose.cluster.yml"'},
    )


@app.get("/api/cluster/deploy-script")
async def download_cluster_deploy_script(http_request: Request):
    """Serve the Ubuntu HPC cluster deployment script (Admin-only, production Caddy-compatible)."""
    security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    app_root = Path(__file__).resolve().parent
    script_path = (app_root / "deploy-hpc-cluster.sh").resolve()
    if script_path.parent != app_root or not script_path.is_file():
        raise HTTPException(status_code=404, detail="deploy-hpc-cluster.sh not found on server")
    return Response(
        content=script_path.read_text(encoding="utf-8"),
        media_type="text/x-shellscript; charset=utf-8",
        headers={"Content-Disposition": 'attachment; filename="deploy-hpc-cluster.sh"'},
    )


@app.get("/api/cloud/status")
async def get_cloud_status(http_request: Request):
    """Native authenticated FastAPI cloud/cluster status (production Caddy-compatible, Zero-Mock)."""
    security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    cluster = _inspect_celery_cluster()
    solvers = cluster.get("solvers") if isinstance(cluster, dict) and isinstance(cluster.get("solvers"), dict) else {}
    solvers_ready = sorted(
        name
        for name, info in solvers.items()
        if (isinstance(info, dict) and bool(info.get("available"))) or (isinstance(info, bool) and info)
    )
    telemetry = sample_node_telemetry()
    mem_total_gb = round(float(telemetry.get("memory_total_mb") or 0.0) / 1024.0, 2)
    mem_used_mb = float(telemetry.get("memory_used_mb") or 0.0)
    mem_free_gb = round(max(0.0, float(telemetry.get("memory_total_mb") or 0.0) - mem_used_mb) / 1024.0, 2)
    backend_url = f"{http_request.url.scheme}://{http_request.url.netloc}" if http_request.url.netloc else "http://127.0.0.1:8000"
    return {
        "success": True,
        "status": "online" if cluster.get("status") in ("ONLINE", "API_ONLY_NO_WORKER") else str(cluster.get("status") or "degraded").lower(),
        "backend_url": backend_url,
        "backendUrl": backend_url,
        "isLocal": "127.0.0.1" in backend_url or "localhost" in backend_url,
        "pythonConnected": True,
        "pythonDetails": cluster,
        "workers_online": int(cluster.get("workers_online") or 0),
        "total_cluster_cores": int(cluster.get("total_cluster_cores") or os.cpu_count() or 1),
        "solvers_ready": solvers_ready,
        "auth_mode": security_service.auth_mode(),
        "optuna_available": bool(cluster.get("optuna_available")),
        "system": {
            "platform": os.name,
            "cpuCount": int(telemetry.get("cpu_cores") or os.cpu_count() or 1),
            "totalMemoryGb": mem_total_gb,
            "freeMemoryGb": mem_free_gb,
            "usedMemoryPercent": int(round(float(telemetry.get("memory_percent") or 0.0))),
        },
    }


@app.get("/api/implementation-checklist")
async def get_implementation_checklist(http_request: Request, format: str = "json"):
    """Return an honest, live-probed production readiness checklist (Zero-Mock)."""
    security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    cluster = _inspect_celery_cluster()
    db_ok = _check_database_connectivity()
    solvers = cluster.get("solvers") if isinstance(cluster.get("solvers"), dict) else {}

    def _is_avail(key: str) -> bool:
        entry = solvers.get(key)
        return bool(entry.get("available")) if isinstance(entry, dict) else bool(entry)

    checks = [
        {"id": "database", "label": "PostgreSQL / SQLite Repository", "ready": db_ok, "detail": "SELECT 1 verified" if db_ok else "Unreachable"},
        {"id": "redis", "label": "Redis Celery Broker & Heartbeats", "ready": bool(cluster.get("redis")), "detail": f"workers_online={cluster.get('workers_online', 0)}"},
        {"id": "openfoam", "label": "OpenFOAM CFD/CHT/VOF Engine", "ready": _is_avail("openfoam"), "detail": str((solvers.get("openfoam") or {}).get("version") or "not detected")},
        {"id": "calculix", "label": "CalculiX Structural/Thermal FEA Engine", "ready": _is_avail("calculix"), "detail": str((solvers.get("calculix") or {}).get("version") or "not detected")},
        {"id": "elmer", "label": "ElmerFEM EM/Acoustics Engine", "ready": _is_avail("elmer"), "detail": str((solvers.get("elmer") or {}).get("version") or "not detected")},
        {"id": "gmsh", "label": "Gmsh / OpenCASCADE CAD & Mesher", "ready": _is_avail("gmsh"), "detail": str((solvers.get("gmsh") or {}).get("version") or "not detected")},
        {"id": "fsi_2way", "label": "preCICE 2-Way FSI Coupling", "ready": bool(solvers.get("fsi_2way_ready")), "detail": "ready" if solvers.get("fsi_2way_ready") else "not detected"},
        {"id": "adjoint", "label": "OpenFOAM adjointOptimisationFoam", "ready": bool(cluster.get("adjoint_optimisation_ready")), "detail": "ready" if cluster.get("adjoint_optimisation_ready") else "not detected"},
        {"id": "optuna", "label": "Optuna Bayesian Optimizer", "ready": bool(cluster.get("optuna_available")), "detail": str((solvers.get("optuna") or {}).get("version") or ("local" if HAS_OPTUNA else "not detected"))},
        {"id": "auth", "label": "Enterprise Auth & RBAC", "ready": True, "detail": f"mode={security_service.auth_mode()}"},
        {"id": "rate_limiter", "label": "Sliding-Window Rate Limiter", "ready": is_rate_limit_enabled(), "detail": "enabled" if is_rate_limit_enabled() else "disabled"},
        {"id": "object_storage", "label": "Case Archive Storage", "ready": bool(object_storage.status().get("reachable")), "detail": str(object_storage.status().get("backend", "local"))},
    ]
    ready_count = sum(1 for item in checks if item["ready"])
    generated_at = datetime.now(timezone.utc).isoformat()

    md_lines = [
        "# NASEER Universal CAE Studio — Live Verification Checklist",
        f"Generated (UTC): {generated_at}",
        f"Cluster Status: {cluster.get('status')} | Workers Online: {cluster.get('workers_online', 0)} | Auth Mode: {security_service.auth_mode()}",
        "",
        "| Check | Status | Live Probed Evidence |",
        "|---|---|---|",
    ]
    for item in checks:
        md_lines.append(f"| {item['label']} | {'PASS' if item['ready'] else 'NOT READY'} | {item['detail']} |")
    markdown_text = "\n".join(md_lines) + "\n"

    accept = (http_request.headers.get("accept") or "").lower()
    if format.lower() in {"md", "markdown"} or ("text/markdown" in accept and "application/json" not in accept):
        return Response(
            content=markdown_text,
            media_type="text/markdown; charset=utf-8",
            headers={"Content-Disposition": 'attachment; filename="NASEER_IMPLEMENTATION_PLAN_AND_VERIFICATION_CHECKLIST.md"'},
        )

    return {
        "success": True,
        "generated_at": generated_at,
        "cluster_status": cluster.get("status"),
        "workers_online": int(cluster.get("workers_online") or 0),
        "auth_mode": security_service.auth_mode(),
        "summary": {"ready": ready_count, "total": len(checks)},
        "checks": checks,
        "markdown": markdown_text,
    }


def _safe_workspace_segment(workspace_id: str) -> str:
    cleaned = "".join(ch if (ch.isalnum() or ch in ("-", "_")) else "_" for ch in str(workspace_id or "ws-default").strip())
    return cleaned[:64] or "ws-default"


@app.post("/api/upload-model")
async def upload_model(http_request: Request, file: UploadFile = File(...), directives: str = Form(default="")):
    """Parse uploaded CAD/mesh/script (.stl, .step, .inp, .zip, .mac, .csv) and persist strictly inside tenant workspace."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    safe_ws = _safe_workspace_segment(ws_id)

    try:
        max_upload_mb = max(1, int(os.getenv("NASEER_MAX_UPLOAD_MB", "250")))
    except ValueError:
        max_upload_mb = 250
    max_upload_bytes = max_upload_mb * 1024 * 1024

    upload_dir = Path(os.getenv("NASEER_JOB_DIR", "/app/jobs" if Path("/app/jobs").exists() else "jobs")) / "uploads" / safe_ws
    upload_dir.mkdir(parents=True, exist_ok=True)
    safe_name = Path(file.filename or "model.stl").name
    stored_path = (upload_dir / f"{uuid.uuid4().hex[:10]}_{safe_name}").resolve()
    if not stored_path.is_relative_to(upload_dir.resolve()):
        raise HTTPException(status_code=400, detail="Invalid upload filename")

    remaining_quota: Optional[int] = None
    if "project_store" in globals() and hasattr(project_store, "get_workspace_quota_status"):
        try:
            q_info = project_store.get_workspace_quota_status(ws_id)
            if isinstance(q_info, dict) and q_info.get("remaining_bytes") is not None:
                remaining_quota = int(q_info["remaining_bytes"])
        except Exception:
            remaining_quota = None

    total_bytes = 0
    chunk_size = 1024 * 1024
    try:
        with stored_path.open("wb") as out_fh:
            while True:
                chunk = await file.read(chunk_size)
                if not chunk:
                    break
                total_bytes += len(chunk)
                if total_bytes > max_upload_bytes:
                    raise HTTPException(
                        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                        detail={
                            "success": False,
                            "code": "UPLOAD_TOO_LARGE",
                            "error": f"Uploaded file exceeds maximum allowed size of {max_upload_mb} MB.",
                        },
                    )
                if remaining_quota is not None and total_bytes > remaining_quota:
                    raise HTTPException(
                        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                        detail={
                            "success": False,
                            "code": "WORKSPACE_QUOTA_EXCEEDED",
                            "error": f"Upload exceeds remaining workspace storage quota ({remaining_quota} bytes remaining).",
                        },
                    )
                out_fh.write(chunk)
        if total_bytes == 0:
            raise HTTPException(status_code=400, detail="Uploaded file is empty")
    except Exception:
        try:
            stored_path.unlink(missing_ok=True)
        except OSError:
            pass
        raise

    raw = stored_path.read_bytes()
    parsed = await asyncio.to_thread(parse_engineering_file, raw, safe_name)
    return {
        "success": True,
        "workspace_id": ws_id,
        "upload_id": stored_path.stem,
        "uploaded_file_path": str(stored_path),
        "filename": safe_name,
        "size_bytes": len(raw),
        "directives": directives,
        **parsed,
    }


@app.post("/api/preflight-estimate")
def preflight_estimate_endpoint(payload: Dict[str, Any], http_request: Request):
    security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    return {"success": True, "preflight": evaluate_preflight(payload, action=str(payload.get("action") or "simulation"))}


@app.post("/api/run-simulation")
async def run_simulation(request: SimulationRequest, http_request: Request):
    actor = security_service.resolve_actor(
        http_request.headers.get("authorization"),
        require_role="engineer",
    )
    client_ip = http_request.client.host if http_request.client else "local"
    ws_id = _actor_workspace(actor)
    payload = request.to_solver_payload()
    _validate_request_cad_paths(payload, workspace_id=ws_id)
    physics_type = classify_physics(payload)

    saas_store.check_compute_allowance(ws_id)
    preflight = enforce_preflight({**payload, "physics_type": physics_type}, action="simulation")

    if payload["execution_mode"] == "celery":
        _check_queue_backpressure(preflight["queue"])
        task_id = str(uuid.uuid4())
        try:
            job_repository.create(task_id, {**payload, "physics_type": physics_type, "workspace_id": ws_id, "queue": preflight["queue"], "preflight": preflight})
            _dispatch_celery_task("universal_dispatcher.run_simulation", args=[payload], kwargs={}, task_id=task_id, queue=preflight["queue"])
            security_service.record_audit(
                actor_email=actor["email"],
                actor_role=actor["role"],
                workspace_id=ws_id,
                action="simulation.submit",
                resource=f"job:{task_id}",
                status="allowed",
                detail={"physics_type": physics_type, "execution_mode": "celery"},
                ip_address=client_ip,
            )
            return JSONResponse(
                status_code=status.HTTP_202_ACCEPTED,
                content={"success": True, "task_id": task_id, "status": "QUEUED", "physics_type": physics_type},
            )
        except Exception as e:
            job_repository.update(task_id, status="FAILED", error=str(e))
            return JSONResponse(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                content={"success": False, "code": "BROKER_UNAVAILABLE", "error": str(e)},
            )
    else:
        direct_started = time.perf_counter()
        result = await asyncio.to_thread(execute_simulation, payload)
        direct_wall = max(0.0, time.perf_counter() - direct_started)
        security_service.record_audit(
            actor_email=actor["email"],
            actor_role=actor["role"],
            workspace_id=ws_id,
            action="simulation.run_direct",
            resource=f"physics:{physics_type}",
            status="allowed" if result.get("status") != "error" else "failed",
            detail={"physics_type": physics_type, "execution_mode": "direct"},
            ip_address=client_ip,
        )
        if result.get("status") == "error":
            return JSONResponse(
                status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
                content={"success": False, "code": "SIMULATION_FAILED", "error": result.get("error"), "result": result},
            )
        try:
            saas_store.record_compute_usage(
                workspace_id=ws_id,
                task_id=f"direct-{uuid.uuid4().hex[:12]}",
                project_id=payload.get("project_id"),
                actor_email=actor["email"],
                solver_type=str(physics_type),
                parallel_cores=int(payload.get("parallel_cores") or 1),
                wall_clock_sec=float(result.get("process_time") or direct_wall),
                status="COMPLETED",
            )
        except Exception:
            pass
        return {"success": True, "result": result}


_compute_wall_clock_sec = compute_wall_clock_sec


def _build_live_job_snapshot(task_id: str, workspace_id: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """Build a unified job snapshot merging persistent JobRepository state and live Celery task meta."""
    job = _repo_get_job(task_id, workspace_id=workspace_id)
    if not job:
        return None
    status_upper = str(job.get("status", "")).upper()
    job_wall = _compute_wall_clock_sec(
        job.get("created_at"),
        job.get("completed_at") if status_upper not in {"QUEUED", "RUNNING"} else None,
    )
    if job_wall is not None:
        job["wall_clock_sec"] = job_wall
        if status_upper == "COMPLETED":
            try:
                job_payload = job.get("payload") if isinstance(job.get("payload"), dict) else {}
                saas_store.record_compute_usage(
                    workspace_id=str(job.get("workspace_id") or workspace_id or "ws-default"),
                    task_id=task_id,
                    project_id=job.get("project_id") or job_payload.get("project_id"),
                    actor_email=str(job_payload.get("actor_email") or "worker@naseer.local"),
                    solver_type=str(job.get("physics_type") or job_payload.get("simulation_type") or "CFD"),
                    parallel_cores=int(job_payload.get("parallel_cores") or 1),
                    wall_clock_sec=float(job_wall),
                    status="COMPLETED",
                )
            except Exception:
                pass

    # Surface partial mesh-study levels / V&V results stored in JobRepository during RUNNING
    raw_res = job.get("result")
    if isinstance(raw_res, dict) and raw_res.get("partial"):
        if isinstance(raw_res.get("levels"), list):
            job["levels"] = raw_res["levels"]
        if isinstance(raw_res.get("results"), list):
            job["results"] = raw_res["results"]
        if isinstance(raw_res.get("status_message"), str):
            job["status_message"] = raw_res["status_message"]
        if isinstance(raw_res.get("completed_count"), int):
            job["completed_count"] = raw_res["completed_count"]
        if isinstance(raw_res.get("total_count"), int):
            job["total_count"] = raw_res["total_count"]

    if status_upper in {"QUEUED", "RUNNING"}:
        try:
            async_res = celery_app.AsyncResult(task_id)
            celery_state = str(getattr(async_res, "state", "") or "").upper()
            raw_info = getattr(async_res, "info", None)

            if celery_state in {"FAILURE", "REVOKED"}:
                target_status = "CANCELLED" if celery_state == "REVOKED" else "FAILED"
                if isinstance(raw_info, BaseException):
                    err_msg = f"{type(raw_info).__name__}: {raw_info}"
                elif isinstance(raw_info, dict):
                    err_msg = str(
                        raw_info.get("exc_message")
                        or raw_info.get("error")
                        or raw_info.get("message")
                        or raw_info
                    )
                elif raw_info not in (None, ""):
                    err_msg = str(raw_info)
                else:
                    err_msg = (
                        "Celery task was revoked before completion."
                        if celery_state == "REVOKED"
                        else "Celery worker task failed unexpectedly."
                    )

                existing_logs = list(job.get("logs") or [])
                sync_log = f"[{datetime.now(timezone.utc).isoformat()}] Celery state synced ({celery_state}): {err_msg}"
                if not existing_logs or existing_logs[-1] != sync_log:
                    existing_logs.append(sync_log)

                updated = job_repository.update(
                    task_id,
                    status=target_status,
                    logs=existing_logs,
                    error=err_msg,
                )
                if isinstance(updated, dict):
                    job = updated
                else:
                    job["status"] = target_status
                    job["error"] = err_msg
                    job["logs"] = existing_logs

                final_wall = _compute_wall_clock_sec(job.get("created_at"), job.get("completed_at"))
                if final_wall is not None:
                    job["wall_clock_sec"] = final_wall
                return job

            meta = raw_info if isinstance(raw_info, dict) else {}
            if meta:
                if isinstance(meta.get("progress"), (int, float)):
                    job["progress"] = max(int(job.get("progress") or 0), int(meta["progress"]))
                if isinstance(meta.get("logs"), list) and meta["logs"]:
                    job["logs"] = meta["logs"]
                if isinstance(meta.get("live_residuals"), dict) and meta["live_residuals"]:
                    job["live_residuals"] = meta["live_residuals"]
                if isinstance(meta.get("current_iteration"), int):
                    job["current_iteration"] = meta["current_iteration"]
                if isinstance(meta.get("status_message"), str):
                    job["status_message"] = meta["status_message"]
                if isinstance(meta.get("levels"), list):
                    job["levels"] = meta["levels"]
                if isinstance(meta.get("results"), list):
                    job["results"] = meta["results"]
                if isinstance(meta.get("completed_count"), int):
                    job["completed_count"] = meta["completed_count"]
                if isinstance(meta.get("total_count"), int):
                    job["total_count"] = meta["total_count"]
                if isinstance(meta.get("live_courant"), dict) and meta["live_courant"]:
                    job["live_courant"] = meta["live_courant"]
                if isinstance(meta.get("telemetry"), dict) and meta["telemetry"]:
                    tel = dict(meta["telemetry"])
                    if job_wall is not None:
                        tel["job_wall_clock_sec"] = job_wall
                    job["telemetry"] = tel
        except Exception:
            pass
    return job


def _summarize_job_record(raw_job: Dict[str, Any]) -> Dict[str, Any]:
    """Build a lightweight, zero-mock summary row from a persistent JobRepository record."""
    task_id = str(raw_job.get("task_id") or "")
    status_upper = str(raw_job.get("status") or "QUEUED").upper()
    job = _build_live_job_snapshot(task_id) if status_upper in {"QUEUED", "RUNNING"} and task_id else dict(raw_job)
    if job is None:
        job = dict(raw_job)

    status_upper = str(job.get("status") or "QUEUED").upper()
    payload = job.get("payload") if isinstance(job.get("payload"), dict) else {}
    res = job.get("result") if isinstance(job.get("result"), dict) else {}
    nested = res.get("data") if isinstance(res.get("data"), dict) else {}
    artifacts = res.get("artifacts") if isinstance(res.get("artifacts"), dict) else {}

    action = str(payload.get("action") or "simulation")
    physics_type = (
        res.get("physics_type")
        or payload.get("physics_type")
        or payload.get("simulation_type")
        or ("V&V_Suite" if action == "vv_suite" else ("Gmsh_3D" if action == "mesh_generate" else None))
    )
    solver = (
        job.get("solver")
        or res.get("solver")
        or res.get("recommended_solver")
        or nested.get("solver")
        or (res.get("study", {}).get("solver") if isinstance(res.get("study"), dict) else None)
        or ("Gmsh" if action == "mesh_generate" else ("V&V Suite" if action == "vv_suite" else ""))
    )

    wall_clock = job.get("wall_clock_sec")
    if wall_clock is None:
        wall_clock = _compute_wall_clock_sec(
            job.get("created_at"),
            job.get("completed_at") if status_upper not in {"QUEUED", "RUNNING"} else None,
        )

    summary_metrics: Dict[str, Any] = {}
    if action == "mesh_study":
        study = res.get("study") if isinstance(res.get("study"), dict) else None
        if study:
            kr = study.get("key_result") if isinstance(study.get("key_result"), dict) else {}
            summary_metrics = {
                "kind": "mesh_study",
                "key_result_label": kr.get("label") or kr.get("id"),
                "key_result_unit": kr.get("unit") or "",
                "gci_fine_percent": study.get("gci_fine_percent"),
                "observed_order": study.get("observed_order"),
                "convergence_type": study.get("convergence_type"),
                "grid_independent": study.get("grid_independent"),
                "levels_completed": len(study.get("levels") or []),
            }
        elif isinstance(job.get("levels"), list):
            summary_metrics = {
                "kind": "mesh_study",
                "levels_completed": len(job["levels"]),
                "total_levels": 3,
            }
    elif action == "vv_suite":
        report = res.get("report") if isinstance(res.get("report"), dict) else None
        if report:
            rep_sum = report.get("summary") if isinstance(report.get("summary"), dict) else {}
            summary_metrics = {
                "kind": "vv_suite",
                "overall_status": report.get("overall_status"),
                "passed": rep_sum.get("passed", 0),
                "failed": rep_sum.get("failed", 0),
                "skipped": rep_sum.get("skipped", 0),
                "total": rep_sum.get("total", 0),
            }
        elif isinstance(job.get("results"), list):
            partial = job["results"]
            summary_metrics = {
                "kind": "vv_suite",
                "passed": sum(1 for r in partial if isinstance(r, dict) and r.get("status") == "PASS"),
                "failed": sum(1 for r in partial if isinstance(r, dict) and r.get("status") == "FAIL"),
                "skipped": sum(1 for r in partial if isinstance(r, dict) and r.get("status") == "SKIPPED_NO_BINARY"),
                "completed_count": len(partial),
                "total": job.get("total_count") or len(partial),
            }
    elif action == "mesh_generate":
        if res:
            summary_metrics = {
                "kind": "mesh_generate",
                "nodes_count": res.get("nodes_count") or nested.get("nodes_count"),
                "elements_count": res.get("elements_count") or nested.get("elements_count"),
            }
    else:
        integrals = nested.get("integrals") if isinstance(nested.get("integrals"), dict) else {}
        metrics = nested.get("metrics") if isinstance(nested.get("metrics"), dict) else {}
        conv = res.get("convergence") if isinstance(res.get("convergence"), dict) else {}
        field_summary = nested.get("field_summary") if isinstance(nested.get("field_summary"), dict) else {}
        max_vel = (
            integrals.get("max_velocity_mps")
            or (metrics.get("max_velocity", {}).get("value") if isinstance(metrics.get("max_velocity"), dict) else None)
            or nested.get("max_velocity")
        )
        dp_val = (
            integrals.get("pressure_drop_pa")
            or (metrics.get("pressure_drop", {}).get("value") if isinstance(metrics.get("pressure_drop"), dict) else None)
            or nested.get("pressure_drop_pa")
        )
        vm_pa = integrals.get("max_von_mises_pa") or nested.get("max_von_mises_pa")
        disp_m = integrals.get("max_displacement_m") or nested.get("max_displacement_m")
        t_center = nested.get("center_temperature")
        t_max = nested.get("max_temperature") or nested.get("temperature_max") or integrals.get("max_temperature_k")
        nu_val = integrals.get("nusselt_number") or nested.get("nusselt_number")
        em_max = field_summary.get("max")
        em_unit = field_summary.get("unit")
        if any(v is not None for v in (max_vel, dp_val, vm_pa, disp_m, t_center, t_max, nu_val, em_max)):
            summary_metrics = {
                "kind": "simulation",
                "max_velocity_mps": max_vel,
                "pressure_drop_pa": dp_val,
                "max_von_mises_pa": vm_pa,
                "max_displacement_m": disp_m,
                "center_temperature": t_center,
                "max_temperature": t_max,
                "nusselt_number": nu_val,
                "em_peak": em_max,
                "em_unit": em_unit,
                "converged": conv.get("converged"),
            }

    case_dir = (
        res.get("case_directory")
        or artifacts.get("case_directory")
        or nested.get("case_directory")
    )

    return {
        "task_id": task_id,
        "project_id": str(job.get("project_id") or payload.get("project_id") or ""),
        "action": action,
        "physics_type": physics_type,
        "solver": solver,
        "status": status_upper,
        "progress": int(job.get("progress") or 0),
        "status_message": job.get("status_message"),
        "current_iteration": job.get("current_iteration"),
        "wall_clock_sec": wall_clock,
        "sweep_parameter": payload.get("sweep_parameter"),
        "sweep_value": payload.get("sweep_value"),
        "summary_metrics": summary_metrics,
        "has_case_archive": bool(isinstance(case_dir, str) and case_dir.strip()),
        "error": job.get("error"),
        "created_at": job.get("created_at"),
        "updated_at": job.get("updated_at"),
        "started_at": job.get("started_at"),
        "completed_at": job.get("completed_at"),
    }


@app.get("/api/jobs")
async def list_jobs(
    http_request: Request,
    project_id: Optional[str] = None,
    limit: int = 50,
):
    """List current and historical CAE jobs scoped strictly to the caller's workspace."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    safe_limit = max(1, min(int(limit), 200))
    clean_project_id = (project_id or "").strip() or None
    try:
        rows = job_repository.list(project_id=clean_project_id, workspace_id=ws_id)
    except TypeError:
        rows = job_repository.list()
        rows = [
            r for r in rows
            if str(r.get("workspace_id") or (r.get("payload") or {}).get("workspace_id") or "ws-default") == ws_id
        ]
        if clean_project_id:
            rows = [
                r for r in rows
                if str(r.get("project_id") or (r.get("payload") or {}).get("project_id") or "") == clean_project_id
            ]
    summarized = [_summarize_job_record(r) for r in rows[:safe_limit]]
    return {
        "success": True,
        "count": len(summarized),
        "project_id": clean_project_id,
        "workspace_id": ws_id,
        "jobs": summarized,
    }


@app.get("/api/jobs/{task_id}")
async def get_job_status(task_id: str, http_request: Request):
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    job = _build_live_job_snapshot(task_id, workspace_id=ws_id)
    if not job:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"success": False, "code": "JOB_NOT_FOUND", "error": f"Job {task_id} does not exist."},
        )
    return job


@app.get("/api/jobs/{task_id}/stream")
async def stream_job_status(task_id: str, http_request: Request, token: Optional[str] = None):
    """Server-Sent Events (SSE) live stream for simulation, mesh-study, and V&V Celery jobs."""
    auth_header = http_request.headers.get("authorization")
    if not auth_header and token and token.strip():
        auth_header = f"Bearer {token.strip()}"
    actor = security_service.resolve_actor(auth_header, require_role="viewer")
    ws_id = _actor_workspace(actor)

    initial_snapshot = _build_live_job_snapshot(task_id, workspace_id=ws_id)
    if not initial_snapshot:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"success": False, "code": "JOB_NOT_FOUND", "error": f"Job {task_id} does not exist."},
        )

    terminal_states = {"COMPLETED", "FAILED", "CANCELLED"}

    async def _event_generator():
        first = True
        while True:
            if await http_request.is_disconnected():
                break
            snapshot = initial_snapshot if first else _build_live_job_snapshot(task_id, workspace_id=ws_id)
            first = False
            if not snapshot:
                done_payload = json.dumps({"task_id": task_id, "status": "FAILED", "error": "Job no longer exists."})
                yield f"event: done\ndata: {done_payload}\n\n"
                break

            st = str(snapshot.get("status", "QUEUED")).upper()
            serialized = json.dumps(snapshot, ensure_ascii=False, default=str)
            if st in terminal_states:
                yield f"event: done\ndata: {serialized}\n\n"
                break
            yield f"event: progress\ndata: {serialized}\n\n"
            await asyncio.sleep(0.6)

    return StreamingResponse(
        _event_generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/api/telemetry/live")
def get_live_hpc_telemetry(http_request: Request):
    """Return real OS/Docker CPU load, memory usage, and workspace-scoped active job wall-clock time (Zero-Mock)."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    cluster = _inspect_celery_cluster()
    workers_online = int(cluster.get("workers_online", 0)) if isinstance(cluster, dict) else 0
    telemetry: Optional[Dict[str, Any]] = None
    source = "api_container"

    # Prefer live worker telemetry from active running job metadata scoped strictly to caller's workspace
    active_job_info: Optional[Dict[str, Any]] = None
    try:
        try:
            recent = job_repository.list(workspace_id=ws_id, limit=5)
        except TypeError:
            recent = [
                j
                for j in job_repository.list()
                if str(j.get("workspace_id") or (j.get("input") or {}).get("workspace_id") or "ws-default") == ws_id
            ][:5]
        for j in recent:
            st = str(j.get("status", "")).upper()
            if st in {"RUNNING", "QUEUED"}:
                tid = j.get("task_id")
                wall_sec = _compute_wall_clock_sec(j.get("created_at"), None)
                active_job_info = {
                    "task_id": tid,
                    "status": st,
                    "progress": j.get("progress", 0),
                    "created_at": j.get("created_at"),
                    "wall_clock_sec": wall_sec,
                    "physics_type": (j.get("input") or {}).get("physics_type") or (j.get("input") or {}).get("simulation_type"),
                }
                if tid:
                    try:
                        meta = celery_app.AsyncResult(tid).info
                        if isinstance(meta, dict):
                            if isinstance(meta.get("current_iteration"), int):
                                active_job_info["current_iteration"] = meta["current_iteration"]
                            if isinstance(meta.get("status_message"), str):
                                active_job_info["status_message"] = meta["status_message"]
                            if isinstance(meta.get("telemetry"), dict) and meta["telemetry"]:
                                telemetry = dict(meta["telemetry"])
                                source = "docker_worker_job"
                    except Exception:
                        pass
                break
    except Exception:
        pass

    if telemetry is None and workers_online > 0:
        try:
            task = _dispatch_celery_task("universal_dispatcher.sample_telemetry", queue=QUEUE_FAST)
            sampled = task.get(timeout=2.5)
            if isinstance(sampled, dict):
                telemetry = sampled
                source = "docker_worker"
        except Exception:
            telemetry = None

    if telemetry is None:
        telemetry = sample_node_telemetry()
        source = "api_container"

    return {
        "success": True,
        "source": source,
        "workers_online": workers_online,
        "total_cluster_cores": cluster.get("total_cluster_cores") if isinstance(cluster, dict) else telemetry.get("cpu_cores"),
        "telemetry": telemetry,
        "active_job": active_job_info,
        "queues": cluster.get("queues") if isinstance(cluster, dict) else read_redis_queue_depths(None),
    }


@app.post("/api/jobs/{task_id}/cancel")
async def cancel_job(task_id: str, http_request: Request):
    """Revoke running/queued Celery task and mark CANCELLED in SQLite repository."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    job = _repo_get_job(task_id, workspace_id=ws_id)
    if not job:
        raise HTTPException(status_code=404, detail={"success": False, "code": "JOB_NOT_FOUND", "error": f"Job {task_id} does not exist."})
    try:
        celery_app.control.revoke(task_id, terminate=True, signal="SIGTERM")
    except Exception:
        pass
    updated = job_repository.update(
        task_id,
        status="CANCELLED",
        progress=job.get("progress", 0),
        error="Cancelled by engineer",
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="simulation.cancel",
        resource=f"job:{task_id}",
        status="allowed",
        detail={},
        ip_address=client_ip,
    )
    return {"success": True, "task_id": task_id, "status": "CANCELLED", "job": updated}


class ReapStaleJobsRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    older_than_seconds: int = Field(default=1800, ge=60, le=604800)
    dry_run: bool = Field(default=False)


@app.post("/api/jobs/reap-stale")
async def reap_stale_jobs_route(body: ReapStaleJobsRequest, http_request: Request):
    """Reap stale non-terminal jobs in the current workspace (admin RBAC + audit ledger)."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    summary = job_repository.reap_stale_jobs(
        older_than_seconds=body.older_than_seconds,
        workspace_id=ws_id,
        dry_run=body.dry_run,
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="simulation.reap_stale",
        resource=f"workspace:{ws_id}",
        status="allowed",
        detail={"dry_run": body.dry_run, "older_than_seconds": body.older_than_seconds, "reaped_count": summary["reaped_count"]},
        ip_address=client_ip,
    )
    return {"success": True, **summary}


class JobResumeRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    extra_end_time: Optional[float] = Field(default=None, gt=0.0, le=1e6)
    extra_iterations: Optional[int] = Field(default=None, ge=1, le=50000)
    adaptive_time_stepping: Optional[bool] = None
    max_co: Optional[float] = Field(default=None, gt=0.0, le=10.0)
    max_delta_t: Optional[float] = Field(default=None, gt=0.0, le=1e4)
    execution_mode: ExecutionMode = ExecutionMode.CELERY


@app.post("/api/jobs/{task_id}/resume", status_code=status.HTTP_202_ACCEPTED)
async def resume_job(
    task_id: str,
    http_request: Request,
    resume_req: Optional[JobResumeRequest] = None,
):
    """Continue an OpenFOAM job from its latest numeric checkpoint (latestTime) without mutating the parent case."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"

    parent_job = _repo_get_job(task_id, workspace_id=ws_id)
    if not parent_job:
        raise HTTPException(
            status_code=404,
            detail={"success": False, "code": "JOB_NOT_FOUND", "error": f"Job {task_id} not found."},
        )

    case_dir = _resolve_confined_job_case_dir(task_id, workspace_id=ws_id)
    if not (case_dir / "system" / "controlDict").is_file():
        raise HTTPException(
            status_code=422,
            detail={
                "success": False,
                "code": "NO_CHECKPOINT_AVAILABLE",
                "error": "Job case directory does not contain an OpenFOAM system/controlDict checkpoint.",
            },
        )

    checkpoints = find_openfoam_checkpoints(case_dir)
    if not checkpoints:
        raise HTTPException(
            status_code=422,
            detail={
                "success": False,
                "code": "NO_CHECKPOINT_AVAILABLE",
                "error": "No numeric OpenFOAM checkpoint directory (> 0) found to resume from.",
            },
        )
    latest_time = checkpoints[-1][0]

    req = resume_req or JobResumeRequest()
    parent_payload = parent_job.get("payload") if isinstance(parent_job.get("payload"), dict) else {}
    resume_params: Dict[str, Any] = {
        "parent_task_id": task_id,
        "resumed_from_time": latest_time,
        "physics_type": parent_payload.get("physics_type") or parent_payload.get("simulation_type") or "CFD_Incompressible",
        "project_id": parent_payload.get("project_id") or parent_job.get("project_id") or "",
    }
    if req.extra_end_time is not None:
        resume_params["extra_end_time"] = req.extra_end_time
    if req.extra_iterations is not None:
        resume_params["extra_iterations"] = req.extra_iterations
    if req.adaptive_time_stepping is not None:
        resume_params["adaptive_time_stepping"] = req.adaptive_time_stepping
    if req.max_co is not None:
        resume_params["max_co"] = req.max_co
    if req.max_delta_t is not None:
        resume_params["max_delta_t"] = req.max_delta_t

    new_task_id = str(uuid.uuid4())
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=actor.get("workspace_id", "ws-default"),
        action="simulation.resume",
        resource=f"job:{task_id}",
        status="allowed",
        detail={
            "child_task_id": new_task_id,
            "resumed_from_time": latest_time,
            "extra_end_time": req.extra_end_time,
            "extra_iterations": req.extra_iterations,
            "adaptive_time_stepping": req.adaptive_time_stepping,
        },
        ip_address=client_ip,
    )

    if req.execution_mode == ExecutionMode.DIRECT:
        try:
            res = resume_openfoam_case(str(case_dir), resume_params)
        except ValueError as exc:
            raise HTTPException(
                status_code=422,
                detail={"success": False, "code": "NO_CHECKPOINT_AVAILABLE", "error": str(exc)},
            ) from exc
        except PermissionError as exc:
            raise HTTPException(
                status_code=403,
                detail={"success": False, "code": "INVALID_CASE_PATH", "error": str(exc)},
            ) from exc
        except Exception as exc:
            raise HTTPException(
                status_code=500,
                detail={"success": False, "code": "RESUME_FAILED", "error": str(exc)},
            ) from exc
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            content={
                "success": True,
                "task_id": new_task_id,
                "parent_task_id": task_id,
                "resumed_from_time": latest_time,
                "status": "COMPLETED",
                "result": res,
            },
        )

    child_record_payload = {
        **parent_payload,
        "workspace_id": ws_id,
        "action": "resume",
        "parent_task_id": task_id,
        "resumed_from_time": latest_time,
        "extra_end_time": req.extra_end_time,
        "extra_iterations": req.extra_iterations,
    }
    r_pf = evaluate_preflight(resume_params, action="resume")
    child_record_payload["queue"] = r_pf["queue"]
    child_record_payload["preflight"] = r_pf
    job_repository.create(new_task_id, child_record_payload)
    _dispatch_celery_task("universal_dispatcher.resume_simulation", args=[str(case_dir), resume_params], task_id=new_task_id, queue=r_pf["queue"])
    return {
        "success": True,
        "task_id": new_task_id,
        "parent_task_id": task_id,
        "resumed_from_time": latest_time,
        "status": "QUEUED",
        "message": f"Resuming OpenFOAM case from checkpoint t={latest_time} as job {new_task_id}.",
    }


class DiagnosticApplyFixRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    custom_patch: Optional[Dict[str, Any]] = None
    execution_mode: ExecutionMode = ExecutionMode.CELERY


def _allowed_job_storage_roots() -> List[Path]:
    return [
        Path(p).resolve()
        for p in (
            os.getenv("NASEER_JOB_DIR", ""),
            os.getenv("OPENFOAM_CASE_ROOT", ""),
            os.getenv("CAE_WORK_DIR", ""),
            "/app/jobs",
            "/shared_jobs",
            str(Path.cwd() / "jobs"),
        )
        if p
    ]


def _extract_optional_confined_case_dir(job: Dict[str, Any]) -> Optional[Path]:
    res = job.get("result") or {}
    if not isinstance(res, dict):
        return None
    nested = res.get("data") if isinstance(res.get("data"), dict) else {}
    artifacts = res.get("artifacts") if isinstance(res.get("artifacts"), dict) else {}
    case_dir_raw = (
        res.get("case_directory")
        or artifacts.get("case_directory")
        or nested.get("case_directory")
    )
    if not case_dir_raw or not isinstance(case_dir_raw, str):
        return None
    try:
        case_path = Path(case_dir_raw).resolve()
    except Exception:
        return None
    roots = _allowed_job_storage_roots()
    if not any(case_path == root or case_path.is_relative_to(root) for root in roots):
        return None
    return case_path if case_path.is_dir() else None


@app.get("/api/jobs/{task_id}/diagnostics")
async def get_job_diagnostics(task_id: str, http_request: Request):
    """Run evidence-backed closed-loop numerical diagnostics on a workspace job (Zero-Mock)."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    job = _repo_get_job(task_id, workspace_id=ws_id)
    if not job:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"success": False, "code": "JOB_NOT_FOUND", "error": f"Job {task_id} not found."},
        )
    case_dir = _extract_optional_confined_case_dir(job)
    return diagnose_job(job, case_dir=case_dir, allowed_roots=_allowed_job_storage_roots())


@app.post("/api/jobs/{task_id}/diagnostics/apply-fix", status_code=status.HTTP_202_ACCEPTED)
async def apply_job_diagnostic_fix(
    task_id: str,
    http_request: Request,
    fix_req: Optional[DiagnosticApplyFixRequest] = None,
):
    """Merge verified diagnostic parameter patches into the original job and dispatch a real re-run."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = _extract_client_ip(http_request)

    parent_job = _repo_get_job(task_id, workspace_id=ws_id)
    if not parent_job:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"success": False, "code": "JOB_NOT_FOUND", "error": f"Job {task_id} not found."},
        )

    saas_store.check_compute_allowance(ws_id)

    case_dir = _extract_optional_confined_case_dir(parent_job)
    diag = diagnose_job(parent_job, case_dir=case_dir, allowed_roots=_allowed_job_storage_roots())
    base_patch = sanitize_parameter_patch(diag.get("merged_patch") or {})
    override_patch = sanitize_parameter_patch(fix_req.custom_patch if fix_req else None)
    applied_patch = {**base_patch, **override_patch}

    if not applied_patch:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "success": False,
                "code": "NO_FIX_AVAILABLE",
                "error": "No automated parameter patch is required or provided for this job.",
            },
        )

    original_payload = parent_job.get("payload") or parent_job.get("input") or {}
    if not isinstance(original_payload, dict):
        original_payload = {}

    fix_codes = [str(item.get("code")) for item in (diag.get("issues") or []) if item.get("code")]
    exec_mode = fix_req.execution_mode.value if fix_req else "celery"
    merged_payload: Dict[str, Any] = {
        **original_payload,
        **applied_patch,
        "execution_mode": exec_mode,
        "parent_task_id": task_id,
        "diagnostic_fix_codes": fix_codes,
        "diagnostic_applied_patch": applied_patch,
        "workspace_id": ws_id,
        "actor_email": actor["email"],
    }
    _validate_request_cad_paths(merged_payload, workspace_id=ws_id)
    physics_type = classify_physics(merged_payload)
    merged_payload["physics_type"] = physics_type

    if exec_mode == "direct":
        result = execute_simulation(merged_payload)
        security_service.record_audit(
            actor_email=actor["email"],
            actor_role=actor["role"],
            workspace_id=ws_id,
            action="diagnostics.apply_fix",
            resource=f"job:{task_id}",
            status="allowed" if result.get("status") != "error" else "failed",
            detail={"parent_task_id": task_id, "applied_patch": applied_patch, "fix_codes": fix_codes, "mode": "direct"},
            ip_address=client_ip,
        )
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            content={
                "success": result.get("status") != "error",
                "parent_task_id": task_id,
                "applied_patch": applied_patch,
                "diagnostic_fix_codes": fix_codes,
                "status": "COMPLETED" if result.get("status") != "error" else "FAILED",
                "result": result,
            },
        )

    new_task_id = str(uuid.uuid4())
    try:
        rr_pf = enforce_preflight(merged_payload, action="simulation")
        merged_payload["queue"] = rr_pf["queue"]
        job_repository.create(new_task_id, merged_payload)
        _dispatch_celery_task("universal_dispatcher.run_simulation", args=[merged_payload], kwargs={}, task_id=new_task_id, queue=rr_pf["queue"])
    except Exception as exc:
        job_repository.update(new_task_id, status="FAILED", error=str(exc))
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"success": False, "code": "BROKER_UNAVAILABLE", "error": str(exc)},
        )

    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="diagnostics.apply_fix",
        resource=f"job:{new_task_id}",
        status="allowed",
        detail={"parent_task_id": task_id, "applied_patch": applied_patch, "fix_codes": fix_codes},
        ip_address=client_ip,
    )
    return JSONResponse(
        status_code=status.HTTP_202_ACCEPTED,
        content={
            "success": True,
            "task_id": new_task_id,
            "parent_task_id": task_id,
            "applied_patch": applied_patch,
            "diagnostic_fix_codes": fix_codes,
            "status": "QUEUED",
        },
    )


def _resolve_confined_job_case_dir(task_id: str, workspace_id: Optional[str] = None) -> Path:
    """Resolve and strictly confine a job's solver case directory within allowed job storage roots."""
    job = _repo_get_job(task_id, workspace_id=workspace_id)
    if not job:
        raise HTTPException(
            status_code=404,
            detail={"success": False, "code": "JOB_NOT_FOUND", "error": f"Job {task_id} not found."},
        )

    res = job.get("result") or {}
    nested = res.get("data") if isinstance(res.get("data"), dict) else {}
    artifacts = res.get("artifacts") if isinstance(res.get("artifacts"), dict) else {}
    case_dir_raw = (
        res.get("case_directory")
        or artifacts.get("case_directory")
        or nested.get("case_directory")
    )
    if not case_dir_raw or not isinstance(case_dir_raw, str):
        raise HTTPException(
            status_code=404,
            detail={
                "success": False,
                "code": "CASE_ARTIFACTS_UNAVAILABLE",
                "error": "No solver case directory recorded for this job.",
            },
        )

    case_path = Path(case_dir_raw).resolve()
    allowed_roots = [
        Path(p).resolve()
        for p in (
            os.getenv("NASEER_JOB_DIR", ""),
            os.getenv("OPENFOAM_CASE_ROOT", ""),
            os.getenv("CAE_WORK_DIR", ""),
            "/app/jobs",
            "/shared_jobs",
            str(Path.cwd() / "jobs"),
        )
        if p
    ]
    if not any(case_path == root or case_path.is_relative_to(root) for root in allowed_roots):
        raise HTTPException(
            status_code=403,
            detail={
                "success": False,
                "code": "INVALID_CASE_PATH",
                "error": "Case directory lies outside allowed job storage.",
            },
        )
    if not case_path.is_dir():
        raise HTTPException(
            status_code=404,
            detail={
                "success": False,
                "code": "CASE_DIR_MISSING",
                "error": "Solver case directory no longer exists on disk.",
            },
        )
    return case_path


def _dispatch_volumetric_operation(
    celery_task_name: str,
    task_args: List[Any],
    local_fn: Callable[..., Any],
    *,
    binary: bool = True,
    timeout: float = 90.0,
) -> Any:
    """Execute a Zero-Mock PyVista volumetric operation locally (if installed) or via Celery worker."""
    if HAS_PYVISTA:
        try:
            return local_fn(*task_args)
        except VolumetricBackendUnavailableError as exc:
            raise HTTPException(
                status_code=503,
                detail={"success": False, "code": "VOLUMETRIC_BACKEND_UNAVAILABLE", "error": str(exc)},
            ) from exc
        except VolumetricDataUnavailableError as exc:
            raise HTTPException(
                status_code=422,
                detail={"success": False, "code": "VOLUMETRIC_DATA_UNAVAILABLE", "error": str(exc)},
            ) from exc

    # Delegate to Celery worker (where headless PyVista/VTK is installed in Dockerfile.worker)
    try:
        task = _dispatch_celery_task(celery_task_name, args=task_args, queue=QUEUE_FAST)
        worker_resp = task.get(timeout=timeout)
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "success": False,
                "code": "VOLUMETRIC_BACKEND_UNAVAILABLE",
                "error": f"Headless volumetric post-processing worker unavailable: {exc}",
            },
        ) from exc

    if not isinstance(worker_resp, dict):
        raise HTTPException(
            status_code=500,
            detail={"success": False, "code": "VOLUMETRIC_POST_FAILED", "error": "Unexpected worker response."},
        )
    if not worker_resp.get("success", False):
        err_type = worker_resp.get("error_type")
        err_msg = str(worker_resp.get("error") or "Volumetric post-processing failed.")
        if err_type == "BACKEND_UNAVAILABLE":
            raise HTTPException(
                status_code=503,
                detail={"success": False, "code": "VOLUMETRIC_BACKEND_UNAVAILABLE", "error": err_msg},
            )
        if err_type == "DATA_UNAVAILABLE":
            raise HTTPException(
                status_code=422,
                detail={"success": False, "code": "VOLUMETRIC_DATA_UNAVAILABLE", "error": err_msg},
            )
        raise HTTPException(
            status_code=500,
            detail={"success": False, "code": "VOLUMETRIC_POST_FAILED", "error": err_msg},
        )

    if binary:
        b64_payload = worker_resp.get("b64")
        if not isinstance(b64_payload, str):
            raise HTTPException(
                status_code=500,
                detail={"success": False, "code": "VOLUMETRIC_POST_FAILED", "error": "Missing binary NSR1 payload."},
            )
        return base64.b64decode(b64_payload.encode("ascii"))

    return worker_resp


def _safe_unlink(path_str: str) -> None:
    try:
        Path(path_str).unlink(missing_ok=True)
    except OSError:
        pass


def _build_case_zip_tempfile(case_path: Path, max_total_bytes: int) -> str:
    tmp = tempfile.NamedTemporaryFile(prefix="naseer_case_export_", suffix=".zip", delete=False)
    tmp_path = tmp.name
    tmp.close()
    total_bytes = 0
    try:
        with zipfile.ZipFile(tmp_path, "w", compression=zipfile.ZIP_DEFLATED) as zf:
            for file_path in sorted(case_path.rglob("*")):
                if not file_path.is_file() or file_path.is_symlink():
                    continue
                try:
                    file_size = file_path.stat().st_size
                except OSError:
                    continue
                if file_size > 100 * 1024 * 1024:
                    continue
                if total_bytes + file_size > max_total_bytes:
                    raise HTTPException(
                        status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                        detail={
                            "success": False,
                            "code": "EXPORT_ARCHIVE_TOO_LARGE",
                            "error": f"Case archive exceeds export size cap ({max_total_bytes // (1024 * 1024)} MB).",
                        },
                    )
                try:
                    zf.write(file_path, arcname=str(file_path.relative_to(case_path)))
                    total_bytes += file_size
                except OSError:
                    continue
        return tmp_path
    except Exception:
        _safe_unlink(tmp_path)
        raise


@app.get("/api/jobs/{task_id}/export-case")
async def export_job_case_archive(task_id: str, http_request: Request):
    """Stream a disk-backed ZIP archive of the real solver case directory without buffering in RAM."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    case_path = _resolve_confined_job_case_dir(task_id, workspace_id=_actor_workspace(actor))

    try:
        max_export_mb = max(1, int(os.getenv("NASEER_MAX_EXPORT_ZIP_MB", "512")))
    except ValueError:
        max_export_mb = 512
    tmp_path = await asyncio.to_thread(_build_case_zip_tempfile, case_path, max_export_mb * 1024 * 1024)

    short_id = "".join(ch for ch in task_id[:12] if ch.isalnum() or ch in "-_") or "case"
    return FileResponse(
        path=tmp_path,
        media_type="application/zip",
        filename=f"naseer-case-{short_id}.zip",
        background=BackgroundTask(_safe_unlink, tmp_path),
    )


@app.get("/api/jobs/{task_id}/post/metadata")
async def post_volume_metadata_endpoint(task_id: str, http_request: Request):
    """Return real 3D volumetric bounds, cell/point counts, scalar/vector fields, and bad-cell coordinates."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    case_path = _resolve_confined_job_case_dir(task_id, workspace_id=_actor_workspace(actor))
    meta = await asyncio.to_thread(
        _dispatch_volumetric_operation,
        "universal_dispatcher.post_volume_metadata",
        [str(case_path)],
        get_case_volume_metadata,
        binary=False,
    )
    return {"success": True, "task_id": task_id, **{k: v for k, v in meta.items() if k != "success"}}


@app.get("/api/jobs/{task_id}/post/surface.bin")
async def post_volume_surface_binary_endpoint(
    task_id: str,
    http_request: Request,
    field: Optional[str] = None,
):
    """Stream outer surface triangulated mesh (up to 1M triangles) in NSR1 binary container."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    case_path = _resolve_confined_job_case_dir(task_id, workspace_id=_actor_workspace(actor))
    blob = await asyncio.to_thread(
        _dispatch_volumetric_operation,
        "universal_dispatcher.post_volume_surface_binary",
        [str(case_path), field],
        export_case_surface_binary,
        binary=True,
    )
    return Response(
        content=blob,
        media_type="application/octet-stream",
        headers={"X-Naseer-Format": "NSR1", "Cache-Control": "no-store"},
    )


@app.post("/api/jobs/{task_id}/post/slice.bin")
async def post_volume_slice_binary_endpoint(
    task_id: str,
    request: VolumetricSliceRequest,
    http_request: Request,
):
    """Compute a real 3D volumetric cutting-plane slice and stream NSR1 binary geometry."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    case_path = _resolve_confined_job_case_dir(task_id, workspace_id=_actor_workspace(actor))
    blob = await asyncio.to_thread(
        _dispatch_volumetric_operation,
        "universal_dispatcher.post_volume_slice_binary",
        [str(case_path), request.axis.lower(), float(request.offset_ratio), request.field],
        compute_volumetric_slice,
        binary=True,
    )
    return Response(
        content=blob,
        media_type="application/octet-stream",
        headers={"X-Naseer-Format": "NSR1", "Cache-Control": "no-store"},
    )


@app.post("/api/jobs/{task_id}/post/streamlines.bin")
async def post_volume_streamlines_binary_endpoint(
    task_id: str,
    request: VolumetricStreamlinesRequest,
    http_request: Request,
):
    """Integrate true 3D RK4 streamlines from real solver vector fields and stream NSR1 binary polylines."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    case_path = _resolve_confined_job_case_dir(task_id, workspace_id=_actor_workspace(actor))
    blob = await asyncio.to_thread(
        _dispatch_volumetric_operation,
        "universal_dispatcher.post_volume_streamlines_binary",
        [
            str(case_path),
            request.vector_field,
            int(request.n_seeds),
            request.seed_origin,
            request.seed_radius,
            request.max_time,
        ],
        compute_volumetric_streamlines,
        binary=True,
    )
    return Response(
        content=blob,
        media_type="application/octet-stream",
        headers={"X-Naseer-Format": "NSR1", "Cache-Control": "no-store"},
    )


@app.post("/api/jobs/{task_id}/post/isosurface.bin")
async def post_volume_isosurface_binary_endpoint(
    task_id: str,
    request: VolumetricIsoSurfaceRequest,
    http_request: Request,
):
    """Compute a real 3D scalar iso-surface contour and stream NSR1 binary mesh."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    case_path = _resolve_confined_job_case_dir(task_id, workspace_id=_actor_workspace(actor))
    blob = await asyncio.to_thread(
        _dispatch_volumetric_operation,
        "universal_dispatcher.post_volume_isosurface_binary",
        [str(case_path), request.field, float(request.iso_value)],
        compute_volumetric_isosurface,
        binary=True,
    )
    return Response(
        content=blob,
        media_type="application/octet-stream",
        headers={"X-Naseer-Format": "NSR1", "Cache-Control": "no-store"},
    )


@app.get("/api/verify-job/{task_id}")
async def verify_job_provenance(task_id: str, http_request: Request):
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    job = _repo_get_job(task_id, workspace_id=_actor_workspace(actor))
    if not job:
        raise HTTPException(status_code=404, detail={"success": False, "code": "JOB_NOT_FOUND", "error": f"Job {task_id} not found."})
    res = job.get("result") or {}
    return {
        "success": True,
        "task_id": task_id,
        "status": job.get("status"),
        "provenance": res.get("provenance", {}),
        "solver": res.get("solver"),
        "physics_type": res.get("physics_type"),
        "convergence": res.get("convergence", {}),
        "created_at": job.get("created_at"),
        "completed_at": job.get("completed_at"),
    }


def _resolve_confined_cad_upload_path(raw_path: str, workspace_id: Optional[str] = None) -> Path:
    """Validate that a CAD upload/prepared path stays strictly inside allowed tenant job directories."""
    cad_path = Path(raw_path).resolve()
    allowed_roots = [
        Path(p).resolve()
        for p in (
            os.getenv("NASEER_JOB_DIR"),
            "/app/jobs",
            "/shared_jobs",
            str(Path.cwd() / "jobs"),
        )
        if p
    ]
    matched_root = next((root for root in allowed_roots if cad_path == root or cad_path.is_relative_to(root)), None)
    if matched_root is None:
        raise HTTPException(
            status_code=403,
            detail={
                "success": False,
                "code": "INVALID_CAD_PATH",
                "error": "CAD path lies outside allowed job storage.",
            },
        )
    if workspace_id is not None:
        safe_ws = _safe_workspace_segment(workspace_id)
        ws_upload_roots = [(root / "uploads" / safe_ws).resolve() for root in allowed_roots]
        in_own_uploads = any(cad_path.is_relative_to(ws_root) for ws_root in ws_upload_roots)
        if not in_own_uploads:
            # Also permit files strictly inside a case directory owned by this workspace
            owned_case = False
            try:
                ws_jobs = job_repository.list(workspace_id=workspace_id, limit=200)
            except TypeError:
                ws_jobs = [
                    j
                    for j in job_repository.list()
                    if str(j.get("workspace_id") or (j.get("input") or {}).get("workspace_id") or "ws-default") == workspace_id
                ]
            for j in ws_jobs:
                res = j.get("result") or {}
                cdir = res.get("case_directory") or (res.get("data") or {}).get("case_directory")
                if isinstance(cdir, str) and cdir.strip():
                    try:
                        if cad_path.is_relative_to(Path(cdir).resolve()):
                            owned_case = True
                            break
                    except OSError:
                        continue
            if not owned_case:
                raise HTTPException(
                    status_code=403,
                    detail={
                        "success": False,
                        "code": "CROSS_WORKSPACE_CAD_PATH",
                        "error": "CAD path does not belong to the active workspace.",
                    },
                )
    if not cad_path.is_file():
        raise HTTPException(
            status_code=404,
            detail={
                "success": False,
                "code": "CAD_FILE_MISSING",
                "error": "Referenced CAD file does not exist in job storage.",
            },
        )
    return cad_path


def _validate_request_cad_paths(payload: Dict[str, Any], workspace_id: Optional[str] = None) -> None:
    """Enforce path confinement on any prepared_cad_path or uploaded_file_path supplied by a client."""
    for key in ("prepared_cad_path", "uploaded_file_path"):
        val = payload.get(key)
        if isinstance(val, str) and val.strip():
            _resolve_confined_cad_upload_path(val.strip(), workspace_id=workspace_id)


def _resolve_cad_request_bytes(payload: Dict[str, Any], workspace_id: Optional[str] = None) -> tuple[bytes, str]:
    """Resolve raw CAD bytes and safe filename from tenant-confined path or base64 payload."""
    _validate_request_cad_paths(payload, workspace_id=workspace_id)
    prepared_path = payload.get("prepared_cad_path")
    if isinstance(prepared_path, str) and prepared_path.strip():
        resolved = _resolve_confined_cad_upload_path(prepared_path.strip(), workspace_id=workspace_id)
        return resolved.read_bytes(), resolved.name

    b64 = payload.get("cad_file_b64") or payload.get("cad_stl_b64")
    raw_name = Path(str(payload.get("cad_filename") or "model.step")).name
    if isinstance(b64, str) and b64.strip():
        clean = b64.split(",", 1)[-1].strip()
        try:
            return base64.b64decode(clean), raw_name
        except Exception as exc:
            raise HTTPException(
                status_code=400,
                detail={"success": False, "code": "INVALID_CAD_BASE64", "error": f"Invalid base64 CAD payload: {exc}"},
            ) from exc

    upload_path = payload.get("uploaded_file_path")
    if isinstance(upload_path, str) and upload_path.strip():
        resolved = _resolve_confined_cad_upload_path(upload_path.strip(), workspace_id=workspace_id)
        return resolved.read_bytes(), resolved.name

    raise HTTPException(
        status_code=400,
        detail={"success": False, "code": "MISSING_CAD_INPUT", "error": "Provide cad_file_b64, prepared_cad_path, or uploaded_file_path."},
    )


def _dispatch_cad_occ_operation(
    celery_task_name: str,
    task_payload: Dict[str, Any],
    local_fn: Callable[[], Dict[str, Any]],
    *,
    timeout: float = 90.0,
) -> Dict[str, Any]:
    """Execute an OpenCASCADE CAD preparation operation locally (if gmsh installed) or via Celery worker."""
    if HAS_GMSH:
        try:
            return local_fn()
        except CadBackendUnavailableError as exc:
            raise HTTPException(
                status_code=503,
                detail={"success": False, "code": "CAD_BACKEND_UNAVAILABLE", "error": str(exc)},
            ) from exc
        except CadPreparationError as exc:
            raise HTTPException(
                status_code=422,
                detail={"success": False, "code": "CAD_PREPARATION_ERROR", "error": str(exc)},
            ) from exc

    try:
        task = _dispatch_celery_task(celery_task_name, args=[task_payload], queue=QUEUE_FAST)
        worker_resp = task.get(timeout=timeout)
    except Exception as exc:
        raise HTTPException(
            status_code=503,
            detail={
                "success": False,
                "code": "CAD_BACKEND_UNAVAILABLE",
                "error": f"OpenCASCADE CAD preparation worker unavailable: {exc}",
            },
        ) from exc

    if not isinstance(worker_resp, dict):
        raise HTTPException(
            status_code=500,
            detail={"success": False, "code": "CAD_PREPARATION_FAILED", "error": "Unexpected worker response."},
        )
    if not worker_resp.get("success", False):
        err_type = worker_resp.get("error_type")
        err_msg = str(worker_resp.get("error") or "CAD preparation failed.")
        if err_type == "BACKEND_UNAVAILABLE":
            raise HTTPException(
                status_code=503,
                detail={"success": False, "code": "CAD_BACKEND_UNAVAILABLE", "error": err_msg},
            )
        if err_type == "PREPARATION_ERROR":
            raise HTTPException(
                status_code=422,
                detail={"success": False, "code": "CAD_PREPARATION_ERROR", "error": err_msg},
            )
        raise HTTPException(
            status_code=500,
            detail={"success": False, "code": "CAD_PREPARATION_FAILED", "error": err_msg},
        )
    return worker_resp


@app.post("/api/cad/inspect")
async def cad_inspect_endpoint(request: CadInspectRequest, http_request: Request):
    """Inspect STEP/IGES/BREP physical units, multi-body solids, and mating interfaces via OpenCASCADE."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    payload = request.model_dump(mode="json")
    payload["workspace_id"] = ws_id
    raw_bytes, filename = _resolve_cad_request_bytes(payload, workspace_id=ws_id)

    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="cad.inspect",
        resource=f"cad:{filename}",
        status="allowed",
        detail={"unit_override": request.unit_override},
        ip_address=client_ip,
    )

    res = await asyncio.to_thread(
        _dispatch_cad_occ_operation,
        "universal_dispatcher.cad_inspect_assembly",
        payload,
        lambda: inspect_cad_assembly(raw_bytes, filename, unit_override=request.unit_override),
    )
    return {"success": True, **{k: v for k, v in res.items() if k != "success"}}


@app.post("/api/cad/extract-fluid")
async def cad_extract_fluid_endpoint(request: CadExtractFluidRequest, http_request: Request):
    """Extract an external wind-tunnel fluid enclosure or internal fluid cavity via OpenCASCADE Booleans."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    payload = request.model_dump(mode="json")
    payload["workspace_id"] = ws_id
    raw_bytes, filename = _resolve_cad_request_bytes(payload, workspace_id=ws_id)

    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="cad.extract_fluid",
        resource=f"cad:{filename}",
        status="allowed",
        detail={"mode": request.mode, "unit_override": request.unit_override},
        ip_address=client_ip,
    )

    res = await asyncio.to_thread(
        _dispatch_cad_occ_operation,
        "universal_dispatcher.cad_extract_fluid",
        payload,
        lambda: extract_fluid_volume(raw_bytes, filename, request.mode, payload),
        timeout=120.0,
    )
    return {"success": True, **{k: v for k, v in res.items() if k != "success"}}


@app.post("/api/cad/prepare-assembly")
async def cad_prepare_assembly_endpoint(request: CadPrepareAssemblyRequest, http_request: Request):
    """Prepare a multi-body CAD assembly for Conformal CHT (occ.fragment) or Disjoint Contact."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    payload = request.model_dump(mode="json")
    payload["workspace_id"] = ws_id
    raw_bytes, filename = _resolve_cad_request_bytes(payload, workspace_id=ws_id)

    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="cad.prepare_assembly",
        resource=f"cad:{filename}",
        status="allowed",
        detail={"conformal_cht": request.conformal_cht, "bodies": len(request.body_assignments)},
        ip_address=client_ip,
    )

    res = await asyncio.to_thread(
        _dispatch_cad_occ_operation,
        "universal_dispatcher.cad_prepare_multibody",
        payload,
        lambda: prepare_multibody_assembly(
            raw_bytes,
            filename,
            body_assignments=request.body_assignments,
            conformal_cht=request.conformal_cht,
            unit_override=request.unit_override,
            workspace_id=ws_id,
        ),
        timeout=120.0,
    )
    return {"success": True, **{k: v for k, v in res.items() if k != "success"}}


@app.post("/api/cad-preview")
async def cad_preview_endpoint(request: CadPreviewRequest, http_request: Request):
    """Tessellate uploaded .STL/.STEP/.IGES/.INP/.MSH CAD via real Gmsh/meshio on Docker worker or local."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    payload = request.model_dump(mode="json")
    _validate_request_cad_paths(payload, workspace_id=ws_id)
    local_caps = probe_worker_capabilities()
    has_local_gmsh = bool(local_caps.get("gmsh", {}).get("available"))
    try:
        if has_local_gmsh:
            preview_res = await asyncio.to_thread(preview_cad_geometry, payload)
        else:
            task = _dispatch_celery_task("universal_dispatcher.preview_cad", args=[payload], queue=QUEUE_FAST)
            preview_res = await asyncio.to_thread(task.get, timeout=45.0)
        return {"success": True, **preview_res}
    except Exception as exc:
        return JSONResponse(
            status_code=500,
            content={"success": False, "code": "CAD_PREVIEW_FAILED", "error": str(exc)},
        )


@app.post("/api/mesh-generate")
async def generate_mesh_endpoint(request: MeshGenerateRequest, http_request: Request):
    """Run real Gmsh 2D/3D meshing on parametric domain or uploaded CAD STL/STEP."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    payload = request.model_dump(mode="json")
    _validate_request_cad_paths(payload, workspace_id=ws_id)
    saas_store.check_compute_allowance(ws_id)
    preflight = enforce_preflight(payload, action="mesh_generate")
    if request.execution_mode == ExecutionMode.CELERY:
        _check_queue_backpressure(preflight["queue"])
        task_id = str(uuid.uuid4())
        try:
            job_repository.create(task_id, {"action": "mesh_generate", "workspace_id": ws_id, "queue": preflight["queue"], "preflight": preflight, **payload})
            _dispatch_celery_task("universal_dispatcher.generate_mesh", args=[payload], task_id=task_id, queue=preflight["queue"])
            return JSONResponse(status_code=202, content={"success": True, "task_id": task_id, "status": "QUEUED", "queue": preflight["queue"], "preflight": preflight})
        except Exception as exc:
            job_repository.update(task_id, status="FAILED", error=str(exc))
            return JSONResponse(status_code=503, content={"success": False, "code": "BROKER_UNAVAILABLE", "error": str(exc)})
    try:
        mesh_res = await asyncio.to_thread(call_gmsh_mesher, payload)
        return {"success": True, "mesh": mesh_res}
    except Exception as exc:
        return JSONResponse(status_code=500, content={"success": False, "code": "MESHER_FAILED", "error": str(exc)})


@app.post("/api/parametric-sweep")
async def run_parametric_sweep(request: ParametricSweepRequest, http_request: Request):
    """Dispatch each parametric sweep sample as a genuine Celery solver job."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    base = request.to_solver_payload()
    _validate_request_cad_paths(base, workspace_id=ws_id)
    saas_store.check_compute_allowance(ws_id)
    param_name = base.pop("sweep_parameter", "velocity")
    values = base.pop("values", [])
    physics_type = classify_physics(base)
    sweep_pf = enforce_preflight({**base, "physics_type": physics_type, "values": values}, action="parametric_sweep")
    _check_queue_backpressure(sweep_pf["queue"], incoming_count=max(1, len(values)))
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="simulation.parametric_sweep",
        resource=f"physics:{physics_type}",
        status="allowed",
        detail={"parameter": param_name, "samples": len(values)},
        ip_address=client_ip,
    )

    runs: List[Dict[str, Any]] = []
    for val in values:
        run_payload = dict(base)
        if param_name == "velocity":
            run_payload["velocity"] = float(val)
        elif param_name in {"heat_flux", "heatFlux"}:
            run_payload["heat_flux"] = float(val)
        elif param_name in {"temperature", "bc_left_temp"}:
            t_k = float(val) + 273.15 if float(val) < 150.0 else float(val)
            run_payload["bc_left_temp"] = t_k
            run_payload["temperature"] = t_k
        elif param_name in {"pressure_load_mpa", "force"}:
            run_payload["pressure_load_mpa"] = float(val)
        elif param_name == "mesh_size":
            run_payload["mesh_size"] = max(1e-4, float(val))
        else:
            run_payload[param_name] = float(val)

        task_id = str(uuid.uuid4())
        job_repository.create(task_id, {**run_payload, "workspace_id": ws_id, "sweep_parameter": param_name, "sweep_value": val, "queue": sweep_pf["queue"], "preflight": sweep_pf})
        _dispatch_celery_task("universal_dispatcher.run_simulation", args=[run_payload], kwargs={}, task_id=task_id, queue=sweep_pf["queue"])
        runs.append({"value": float(val), "task_id": task_id, "status": "QUEUED", "queue": sweep_pf["queue"]})

    return JSONResponse(
        status_code=status.HTTP_202_ACCEPTED,
        content={
            "success": True,
            "physics_type": physics_type,
            "sweep_parameter": param_name,
            "runs": runs,
        },
    )


# ---------------------------------------------------------
# 4. Mesh Independence Study (Celik GCI)
# ---------------------------------------------------------
class MeshStudyRequest(SimulationRequest):
    key_result: Optional[str] = None


def _study_error(code: str, message: str, http_status: int = status.HTTP_422_UNPROCESSABLE_ENTITY) -> JSONResponse:
    return JSONResponse(status_code=http_status, content={"success": False, "code": code, "error": message})


@app.get("/api/mesh-study/key-results")
def mesh_study_key_results(simulation_type: str):
    try:
        specs = key_result_specs(simulation_type)
    except KeyResultUnavailable as exc:
        return _study_error("UNSUPPORTED_PHYSICS", str(exc))
    return {"success": True, "simulation_type": simulation_type, "key_results": [spec.to_dict() for spec in specs]}


@app.post("/api/mesh-study")
def mesh_independence_study(request: MeshStudyRequest, http_request: Request):
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    payload = request.to_solver_payload()
    _validate_request_cad_paths(payload, workspace_id=ws_id)
    saas_store.check_compute_allowance(ws_id)
    key_result = payload.pop("key_result", None)
    physics_type = classify_physics(payload)
    study_pf = enforce_preflight({**payload, "physics_type": physics_type}, action="mesh_study")
    _check_queue_backpressure(study_pf["queue"])

    try:
        resolve_key_result(physics_type, key_result)
    except KeyResultUnavailable as exc:
        return _study_error("KEY_RESULT_UNAVAILABLE", str(exc))

    if request.execution_mode == ExecutionMode.CELERY:
        task_id = str(uuid.uuid4())
        try:
            job_repository.create(
                task_id,
                {
                    "action": "mesh_study",
                    "workspace_id": ws_id,
                    "physics_type": physics_type,
                    "key_result": key_result,
                    **payload,
                },
            )
            _dispatch_celery_task("universal_dispatcher.run_mesh_study_task", args=[payload, physics_type, key_result], kwargs={}, task_id=task_id, queue=study_pf["queue"])
            security_service.record_audit(
                actor_email=actor["email"],
                actor_role=actor["role"],
                workspace_id=actor.get("workspace_id", "ws-default"),
                action="simulation.mesh_study",
                resource=f"job:{task_id}",
                status="allowed",
                detail={"physics_type": physics_type, "key_result": key_result, "execution_mode": "celery"},
                ip_address=client_ip,
            )
            return JSONResponse(
                status_code=status.HTTP_202_ACCEPTED,
                content={
                    "success": True,
                    "task_id": task_id,
                    "status": "QUEUED",
                    "physics_type": physics_type,
                },
            )
        except Exception as exc:
            job_repository.update(task_id, status="FAILED", error=str(exc))
            return JSONResponse(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                content={"success": False, "code": "BROKER_UNAVAILABLE", "error": str(exc)},
            )

    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=actor.get("workspace_id", "ws-default"),
        action="simulation.mesh_study",
        resource=f"physics:{physics_type}",
        status="allowed",
        detail={"key_result": key_result, "execution_mode": "direct"},
        ip_address=client_ip,
    )

    def _run_direct_level(level_payload: dict) -> dict:
        return execute_simulation({**level_payload, "execution_mode": "direct"})

    try:
        study = run_mesh_study(payload, physics_type, key_result, _run_direct_level)
    except KeyResultUnavailable as exc:
        return _study_error("KEY_RESULT_UNAVAILABLE", str(exc))
    except MeshStudyError as exc:
        return _study_error(exc.code, str(exc))
    return {"success": True, "study": study}


# ---------------------------------------------------------
# 5. Automated International V&V Regression Suite (Phase 2)
# ---------------------------------------------------------
class VVRunRequest(BaseModel):
    benchmark_id: str = Field(default="all")
    execution_mode: ExecutionMode = Field(default=ExecutionMode.CELERY)


@app.get("/api/vv/benchmarks")
def get_vv_benchmarks(http_request: Request):
    """Return the 6 canonical ASME/NAFEMS/NASA TMR benchmarks with live solver binary availability."""
    security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    cluster = _inspect_celery_cluster()
    solvers = cluster.get("solvers") if isinstance(cluster, dict) else probe_worker_capabilities()
    return {
        "success": True,
        "cluster_status": cluster.get("status") if isinstance(cluster, dict) else "UNKNOWN",
        "workers_online": cluster.get("workers_online", 0) if isinstance(cluster, dict) else 0,
        "benchmarks": list_vv_benchmarks(solvers),
    }


@app.post("/api/vv/run")
def run_vv_benchmarks_endpoint(request: VVRunRequest, http_request: Request):
    """Execute one or all 6 international V&V benchmarks strictly on real solvers (Zero-Mock)."""
    actor = security_service.resolve_actor(
        http_request.headers.get("authorization"),
        require_role="engineer",
    )
    ws_id = _actor_workspace(actor)
    saas_store.check_compute_allowance(ws_id)
    _check_queue_backpressure(QUEUE_HEAVY)
    client_ip = http_request.client.host if http_request.client else "local"
    bid = (request.benchmark_id or "all").strip()
    if bid.lower() == "all":
        selected = None
    elif bid in VV_BENCHMARK_BY_ID:
        selected = [bid]
    else:
        return JSONResponse(
            status_code=status.HTTP_400_BAD_REQUEST,
            content={
                "success": False,
                "code": "INVALID_BENCHMARK_ID",
                "error": f"Unknown benchmark_id '{bid}'. Valid IDs: {', '.join(VV_BENCHMARK_BY_ID.keys())} or 'all'.",
            },
        )

    if request.execution_mode == ExecutionMode.CELERY:
        task_id = str(uuid.uuid4())
        try:
            job_repository.create(
                task_id,
                {
                    "action": "vv_suite",
                    "workspace_id": _actor_workspace(actor),
                    "benchmark_id": bid,
                    "selected_ids": selected,
                    "execution_mode": "celery",
                },
            )
            _dispatch_celery_task("universal_dispatcher.run_vv_suite_task", args=[selected], kwargs={}, task_id=task_id, queue=QUEUE_HEAVY)
            security_service.record_audit(
                actor_email=actor["email"],
                actor_role=actor["role"],
                workspace_id=actor.get("workspace_id", "ws-default"),
                action="vv.run_suite",
                resource=f"job:{task_id}",
                status="allowed",
                detail={"benchmark_id": bid, "execution_mode": "celery"},
                ip_address=client_ip,
            )
            return JSONResponse(
                status_code=status.HTTP_202_ACCEPTED,
                content={
                    "success": True,
                    "task_id": task_id,
                    "status": "QUEUED",
                    "benchmark_id": bid,
                },
            )
        except Exception as exc:
            job_repository.update(task_id, status="FAILED", error=str(exc))
            return JSONResponse(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                content={"success": False, "code": "BROKER_UNAVAILABLE", "error": str(exc)},
            )

    local_caps = probe_worker_capabilities()
    has_local_solvers = any(
        bool(local_caps.get(k, {}).get("available"))
        for k in ("openfoam", "calculix", "elmer")
    )

    def _dispatch_direct_vv(level_payload: Dict[str, Any]) -> Dict[str, Any]:
        if has_local_solvers:
            return execute_simulation({**level_payload, "execution_mode": "direct"})
        return {
            "status": "ERROR",
            "error": "No local solver binaries found on API container for direct execution.",
        }

    report = run_vv_suite(
        selected,
        executor=_dispatch_direct_vv,
        capabilities=local_caps,
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=actor.get("workspace_id", "ws-default"),
        action="vv.run_suite",
        resource=f"benchmark:{bid}",
        status="allowed",
        detail={
            "overall_status": report.get("overall_status"),
            "passed": report.get("summary", {}).get("passed"),
            "execution_mode": "direct",
        },
        ip_address=client_ip,
    )
    return {
        "success": True,
        "report": report,
        "certificate_markdown": generate_vv_certificate_markdown(report),
    }


# ---------------------------------------------------------
# 6. Enterprise Multi-Tenant Auth, RBAC, S3 Storage & Cloud Packs (Phase 4)
# ---------------------------------------------------------
class AdminBootstrapRequest(BaseModel):
    email: str = Field(..., min_length=5, max_length=255)
    full_name: str = Field(..., min_length=2, max_length=128)
    password: str = Field(..., min_length=10, max_length=128)
    workspace_name: str = Field(default="NASEER Engineering Organization", max_length=128)
    admin_passcode: Optional[str] = Field(default=None, max_length=128)


class LoginRequest(BaseModel):
    email: str = Field(..., min_length=3, max_length=255)
    password: str = Field(..., min_length=1, max_length=128)


class CreateUserRequest(BaseModel):
    email: str = Field(..., min_length=5, max_length=255)
    full_name: str = Field(..., min_length=2, max_length=128)
    password: str = Field(..., min_length=10, max_length=128)
    role: str = Field(default="engineer")


class UpdateRoleRequest(BaseModel):
    role: str = Field(..., min_length=3, max_length=32)


ENTERPRISE_DEPLOY_PACKS: Dict[str, tuple[str, str, str]] = {
    "k8s": ("deploy/k8s/naseer-cae-stack.yaml", "naseer-cae-k8s-stack.yaml", "text/yaml; charset=utf-8"),
    "slurm": ("deploy/slurm/submit_naseer_job.sbatch", "submit_naseer_job.sbatch", "text/x-shellscript; charset=utf-8"),
    "compose-enterprise": ("docker-compose.enterprise.yml", "docker-compose.enterprise.yml", "text/yaml; charset=utf-8"),
    "cicd": (".github/workflows/ci-cd.yml", "naseer-ci-cd.yml", "text/yaml; charset=utf-8"),
}


@app.get("/api/enterprise/status")
def get_enterprise_status(http_request: Request):
    sec = security_service.status_summary()
    storage = object_storage.status()
    actor = None
    auth_header = http_request.headers.get("authorization")
    if auth_header and auth_header.lower().startswith("bearer "):
        try:
            actor = security_service.verify_access_token(auth_header[7:].strip())
        except SecurityError:
            actor = None
    return {
        "success": True,
        "security": sec,
        "storage": storage,
        "current_actor": actor,
        "deploy_packs": list(ENTERPRISE_DEPLOY_PACKS.keys()),
    }


@app.post("/api/enterprise/auth/bootstrap")
def bootstrap_enterprise_admin(body: AdminBootstrapRequest, http_request: Request):
    client_ip = http_request.client.host if http_request.client else "local"
    user, token = security_service.bootstrap_admin(
        email=body.email,
        full_name=body.full_name,
        password=body.password,
        workspace_name=body.workspace_name,
        admin_passcode=body.admin_passcode,
        ip_address=client_ip,
    )
    return {"success": True, "user": user, "access_token": token, "token_type": "bearer"}


@app.post("/api/enterprise/auth/login")
def login_enterprise_user(body: LoginRequest, http_request: Request):
    client_ip = _extract_client_ip(http_request)
    user, token = security_service.authenticate(body.email, body.password, ip_address=client_ip)
    return {"success": True, "user": user, "access_token": token, "token_type": "bearer"}


@app.get("/api/enterprise/auth/me")
def get_enterprise_me(http_request: Request):
    actor = security_service.resolve_actor(http_request.headers.get("authorization"))
    return {"success": True, "actor": actor, "auth_mode": security_service.auth_mode()}


@app.get("/api/enterprise/users")
def list_enterprise_users(http_request: Request):
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    ws_id = _actor_workspace(actor)
    return {"success": True, "users": security_service.list_users(workspace_id=ws_id)}


@app.post("/api/enterprise/users")
def create_enterprise_user(body: CreateUserRequest, http_request: Request):
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    client_ip = http_request.client.host if http_request.client else "local"
    user = security_service.create_user(
        email=body.email,
        full_name=body.full_name,
        password=body.password,
        role=body.role,
        actor=actor,
        ip_address=client_ip,
    )
    return JSONResponse(status_code=status.HTTP_201_CREATED, content={"success": True, "user": user})


@app.patch("/api/enterprise/users/{user_id}/role")
def update_enterprise_user_role(user_id: str, body: UpdateRoleRequest, http_request: Request):
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    user = security_service.update_user_role(
        user_id=user_id,
        new_role=body.role,
        actor=actor,
        workspace_id=ws_id,
        ip_address=client_ip,
    )
    return {"success": True, "user": user}


@app.get("/api/enterprise/audit-logs")
def get_enterprise_audit_logs(http_request: Request, limit: int = 100):
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    ws_id = _actor_workspace(actor)
    return {"success": True, "logs": security_service.list_audit_logs(limit=limit, workspace_id=ws_id)}


@app.get("/api/enterprise/storage/status")
def get_enterprise_storage_status(http_request: Request):
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    try:
        ws_jobs = job_repository.list(workspace_id=ws_id, limit=500)
    except TypeError:
        ws_jobs = [
            j
            for j in job_repository.list()
            if str(j.get("workspace_id") or (j.get("input") or {}).get("workspace_id") or "ws-default") == ws_id
        ]
    ws_task_ids = {str(j.get("task_id") or "") for j in ws_jobs if j.get("task_id")}
    all_archives = object_storage.list_archives(limit=200)
    scoped_archives = []
    for item in all_archives:
        archive_name = str(item.get("archive_name") or "")
        uri = str(item.get("uri") or "")
        # Match either workspace-prefixed URI or archive filename `<task_id>_<timestamp>.zip` for an owned job
        if f"/{ws_id}/" in uri or any(archive_name.startswith(f"{tid}_") for tid in ws_task_ids):
            scoped_archives.append(item)
            if len(scoped_archives) >= 50:
                break
    return {
        "success": True,
        "storage": object_storage.status(),
        "archives": scoped_archives,
    }


class PruneStorageRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    max_age_days: int = Field(default=30, ge=1, le=3650)
    dry_run: bool = Field(default=False)


@app.post("/api/enterprise/storage/prune")
def prune_workspace_object_storage(body: PruneStorageRequest, http_request: Request):
    """Prune archived case ZIPs older than max_age_days strictly within the caller workspace (admin RBAC)."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    try:
        ws_jobs = job_repository.list(workspace_id=ws_id, limit=500)
    except TypeError:
        ws_jobs = [
            j
            for j in job_repository.list()
            if str(j.get("workspace_id") or (j.get("input") or {}).get("workspace_id") or "ws-default") == ws_id
        ]
    allowed_prefixes = [f"{j.get('task_id')}_" for j in ws_jobs if j.get("task_id")]
    try:
        summary = object_storage.prune_old_archives(
            max_age_days=body.max_age_days,
            dry_run=body.dry_run,
            allowed_prefixes=allowed_prefixes,
            workspace_id=ws_id,
        )
    except ObjectStorageError as exc:
        code = getattr(exc, "status_code", 502)
        detail = getattr(exc, "detail", str(exc))
        raise HTTPException(
            status_code=code,
            detail={"success": False, "code": "STORAGE_PRUNE_FAILED", "error": detail},
        ) from exc
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="storage.prune_archives",
        resource=f"workspace:{ws_id}",
        status="allowed",
        detail={
            "dry_run": body.dry_run,
            "max_age_days": body.max_age_days,
            "pruned_count": summary["pruned_count"],
            "freed_bytes": summary["freed_bytes"],
        },
        ip_address=client_ip,
    )
    return {"success": True, **summary}


@app.post("/api/enterprise/storage/archive/{task_id}")
def archive_job_to_object_storage(task_id: str, http_request: Request):
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    job = _repo_get_job(task_id, workspace_id=ws_id)
    if not job:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"success": False, "code": "JOB_NOT_FOUND", "error": f"Job {task_id} does not exist."},
        )
    result = job.get("result") or {}
    nested = result.get("data") if isinstance(result.get("data"), dict) else {}
    artifacts = result.get("artifacts") if isinstance(result.get("artifacts"), dict) else {}
    provenance = result.get("provenance") if isinstance(result.get("provenance"), dict) else {}
    case_dir = (
        result.get("case_directory")
        or artifacts.get("case_directory")
        or nested.get("case_directory")
        or result.get("case_dir")
        or nested.get("case_dir")
        or provenance.get("case_dir")
    )
    if not case_dir or not isinstance(case_dir, str):
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"success": False, "code": "CASE_DIR_MISSING", "error": "No solver case directory recorded for this job."},
        )
    allowed_roots = [
        Path(p).resolve()
        for p in (
            os.getenv("CAE_WORK_DIR", "/tmp/naseer_cae_jobs"),
            os.getenv("NASEER_JOB_DIR", "/app/jobs"),
            os.getenv("OPENFOAM_CASE_ROOT", ""),
            "/shared_jobs",
            "/app/jobs",
            str(Path.cwd() / "jobs"),
        )
        if p
    ]
    archive_info = object_storage.archive_case_directory(
        task_id=task_id,
        case_dir=str(case_dir),
        allowed_roots=allowed_roots,
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="storage.archive_case",
        resource=f"job:{task_id}",
        status="allowed",
        detail={"backend": archive_info["backend"], "uri": archive_info["uri"], "sha256": archive_info["sha256"]},
        ip_address=client_ip,
    )
    return {"success": True, "archive": archive_info}


@app.get("/api/enterprise/deploy/{pack_name}")
def download_enterprise_deploy_pack(pack_name: str, http_request: Request):
    security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    entry = ENTERPRISE_DEPLOY_PACKS.get((pack_name or "").strip().lower())
    if not entry:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={
                "success": False,
                "code": "UNKNOWN_DEPLOY_PACK",
                "error": f"Unknown deployment pack '{pack_name}'. Valid options: {', '.join(ENTERPRISE_DEPLOY_PACKS.keys())}.",
            },
        )
    rel_path, download_name, media_type = entry
    base_dir = Path(__file__).resolve().parent
    target_path = (base_dir / rel_path).resolve()
    if not target_path.is_relative_to(base_dir) or not target_path.is_file():
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"success": False, "code": "DEPLOY_PACK_NOT_FOUND", "error": f"Pack file '{rel_path}' is missing."},
        )
    return Response(
        content=target_path.read_bytes(),
        media_type=media_type,
        headers={"Content-Disposition": f'attachment; filename="{download_name}"'},
    )


# ---------------------------------------------------------
# 7. Enterprise Multi-Tenant Projects, Lineage, Quotas & .naseer.zip Bundles (Directive 08)
# ---------------------------------------------------------
class SaveProjectRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    project: Dict[str, Any]
    commit_message: str = Field(default="", max_length=512)
    parent_revision_id: Optional[str] = Field(default=None, max_length=128)
    linked_task_id: Optional[str] = Field(default=None, max_length=128)


class UpdateWorkspaceQuotaRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    quota_mb: Optional[float] = Field(default=None, gt=0.0, le=10 * 1024 * 1024)
    quota_bytes: Optional[int] = Field(default=None, ge=1024)


class ProjectCollaboratorInviteRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    email: str = Field(..., min_length=5, max_length=255)
    role: str = Field(default="viewer", min_length=4, max_length=16)


@app.get("/api/projects")
def list_workspace_projects(http_request: Request):
    """List projects and real storage quota strictly for the authenticated caller's workspace and ACL."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    projects = project_store.list_projects(
        ws_id,
        actor_email=actor["email"],
        actor_role=actor["role"],
    )
    quota = project_store.get_workspace_quota_status(ws_id)
    return {"success": True, "workspace_id": ws_id, "projects": projects, "quota": quota}


@app.get("/api/projects/quota")
def get_workspace_quota_endpoint(http_request: Request):
    """Return real storage quota usage for the caller's workspace."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    return {"success": True, "quota": project_store.get_workspace_quota_status(ws_id)}


@app.patch("/api/projects/quota")
def update_workspace_quota_endpoint(body: UpdateWorkspaceQuotaRequest, http_request: Request):
    """Admin-only: adjust storage quota limit for the caller's workspace."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    if body.quota_bytes is not None:
        target_bytes = int(body.quota_bytes)
    elif body.quota_mb is not None:
        target_bytes = int(body.quota_mb * 1024 * 1024)
    else:
        raise ProjectStoreError(422, "INVALID_QUOTA", "Provide either quota_mb or quota_bytes.")
    quota = project_store.set_workspace_quota(ws_id, target_bytes)
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="project.quota.update",
        resource=f"workspace:{ws_id}",
        status="allowed",
        detail={"quota_bytes": quota["quota_bytes"]},
        ip_address=client_ip,
    )
    return {"success": True, "quota": quota}


@app.post("/api/projects")
def save_workspace_project(body: SaveProjectRequest, http_request: Request):
    """Create or save an immutable project revision inside the caller's workspace (Owner/Editor required for updates)."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    saved = project_store.save_project(
        ws_id,
        actor["email"],
        body.project,
        commit_message=body.commit_message,
        parent_revision_id=body.parent_revision_id,
        linked_task_id=body.linked_task_id,
        actor_role=actor["role"],
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="project.save_revision",
        resource=f"project:{saved['project']['id']}",
        status="allowed",
        detail={
            "revision_id": saved["revision"]["id"],
            "revision_number": saved["revision"]["revision_number"],
            "sha256": saved["revision"]["sha256"],
            "size_bytes": saved["revision"]["size_bytes"],
        },
        ip_address=client_ip,
    )
    return {"success": True, **saved}


@app.post("/api/projects/import-bundle")
async def import_project_bundle_endpoint(
    http_request: Request,
    file: UploadFile = File(...),
):
    """Import a portable .naseer.zip bundle with zip-slip, zip-bomb, SHA-256, and quota verification."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    raw = await file.read()
    imported = project_store.import_project_bundle_zip(
        ws_id,
        actor["email"],
        raw,
        filename=file.filename or "bundle.naseer.zip",
        actor_role=actor["role"],
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="project.import_bundle",
        resource=f"project:{imported['project']['id']}",
        status="allowed",
        detail={
            "filename": imported["imported_filename"],
            "manifest_verified": imported["manifest_verified"],
            "revision_id": imported["revision"]["id"],
            "sha256": imported["revision"]["sha256"],
        },
        ip_address=client_ip,
    )
    return {"success": True, **imported}


@app.get("/api/projects/{project_id}")
def get_workspace_project(project_id: str, http_request: Request):
    """Fetch a single project, its revision lineage, and collaborator roles within the caller's workspace."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    data = project_store.get_project(
        ws_id,
        project_id,
        actor_email=actor["email"],
        actor_role=actor["role"],
    )
    return {"success": True, **data}


@app.delete("/api/projects/{project_id}")
def delete_workspace_project(project_id: str, http_request: Request):
    """Delete a project and reclaim workspace storage quota (Project Owner or Workspace Admin only)."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    deleted = project_store.delete_project(
        ws_id,
        project_id,
        actor_email=actor["email"],
        actor_role=actor["role"],
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="project.delete",
        resource=f"project:{project_id}",
        status="allowed",
        detail={"reclaimed_used_bytes": deleted["quota"]["used_bytes"]},
        ip_address=client_ip,
    )
    return {"success": True, **deleted}


@app.get("/api/projects/{project_id}/revisions")
def list_workspace_project_revisions(project_id: str, http_request: Request):
    """Return full immutable revision lineage for a project accessible to the caller."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    revisions = project_store.list_revisions(
        ws_id,
        project_id,
        actor_email=actor["email"],
        actor_role=actor["role"],
    )
    return {"success": True, "project_id": project_id, "revisions": revisions}


@app.post("/api/projects/{project_id}/revisions/{revision_id}/restore")
def restore_workspace_project_revision(project_id: str, revision_id: str, http_request: Request):
    """Non-destructively restore a past revision as a new head revision (Owner or Editor only)."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    restored = project_store.restore_revision(
        ws_id,
        actor["email"],
        project_id,
        revision_id,
        actor_role=actor["role"],
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="project.restore_revision",
        resource=f"project:{project_id}",
        status="allowed",
        detail={
            "restored_from_revision_id": revision_id,
            "new_revision_id": restored["revision"]["id"],
            "new_revision_number": restored["revision"]["revision_number"],
        },
        ip_address=client_ip,
    )
    return {"success": True, **restored}


@app.get("/api/projects/{project_id}/bundle")
def export_workspace_project_bundle(project_id: str, http_request: Request):
    """Stream a signed portable .naseer.zip bundle for a project accessible to the caller."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    zip_bytes, bundle_filename = project_store.export_project_bundle_zip(
        ws_id,
        project_id,
        actor_email=actor["email"],
        actor_role=actor["role"],
    )
    return Response(
        content=zip_bytes,
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{bundle_filename}"'},
    )


@app.get("/api/projects/{project_id}/collaborators")
def list_workspace_project_collaborators(project_id: str, http_request: Request):
    """List collaborators and effective access role for a project."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    listing = project_store.list_collaborators(
        ws_id,
        project_id,
        actor_email=actor["email"],
        actor_role=actor["role"],
    )
    return {"success": True, **listing}


@app.post("/api/projects/{project_id}/collaborators")
def invite_workspace_project_collaborator(
    project_id: str,
    body: ProjectCollaboratorInviteRequest,
    http_request: Request,
):
    """Project Owner or Workspace Admin: grant or update Viewer/Editor access for a user in the same workspace."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    target_email = (body.email or "").strip().lower()

    # Verify target user exists and is active strictly within the SAME workspace (zero cross-tenant leakage)
    if security_service.has_users():
        workspace_user = security_service.find_user_by_email(target_email, workspace_id=ws_id)
        if workspace_user is None or not workspace_user.get("is_active", True):
            raise ProjectStoreError(
                404,
                "USER_NOT_IN_WORKSPACE",
                f"No active workspace user found with email '{target_email}'.",
            )

    result = project_store.upsert_collaborator(
        ws_id,
        project_id,
        target_email,
        body.role,
        actor_email=actor["email"],
        actor_role=actor["role"],
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="project.collaborator.upsert",
        resource=f"project:{project_id}",
        status="allowed",
        detail={
            "collaborator_email": result["collaborator"]["user_email"],
            "assigned_role": result["collaborator"]["role"],
        },
        ip_address=client_ip,
    )
    return {"success": True, **result}


@app.delete("/api/projects/{project_id}/collaborators/{collaborator_email}")
def remove_workspace_project_collaborator(
    project_id: str,
    collaborator_email: str,
    http_request: Request,
):
    """Project Owner or Workspace Admin: revoke a collaborator's access to a project."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    result = project_store.remove_collaborator(
        ws_id,
        project_id,
        collaborator_email,
        actor_email=actor["email"],
        actor_role=actor["role"],
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="project.collaborator.revoke",
        resource=f"project:{project_id}",
        status="allowed",
        detail={"revoked_email": result["removed_email"]},
        ip_address=client_ip,
    )
    return {"success": True, **result}


# ---------------------------------------------------------------------------
# Directive 10: Enterprise SaaS Metering (Core-Hours), Plan/Config & Custom Materials
# ---------------------------------------------------------------------------
class ChangePasswordRequest(BaseModel):
    current_password: str = Field(..., min_length=1, max_length=256)
    new_password: str = Field(..., min_length=10, max_length=256)


class UpdateUserStatusRequest(BaseModel):
    is_active: bool


class UpdateWorkspacePlanRequest(BaseModel):
    plan_tier: str = Field(..., min_length=2, max_length=32)
    monthly_core_hours_limit: Optional[float] = Field(default=None, gt=0)


class CustomMaterialRequest(BaseModel):
    id: Optional[str] = Field(default=None, max_length=64)
    name: str = Field(..., min_length=1, max_length=255)
    category: str = Field(default="Company Custom", max_length=64)
    phaseOrType: str = Field(default="Solid", max_length=32)
    density: str = Field(default="", max_length=64)
    viscosity: str = Field(default="", max_length=64)
    thermalConductivity: str = Field(default="", max_length=64)
    specificHeat: str = Field(default="", max_length=64)
    elasticModulus: str = Field(default="", max_length=64)
    poissonRatio: str = Field(default="", max_length=64)
    yieldStrength: str = Field(default="", max_length=64)
    temperatureCurve: Optional[List[Dict[str, Any]]] = None
    stressStrainCurve: Optional[List[Dict[str, Any]]] = None
    notes: str = Field(default="", max_length=2000)


class AdminResetPasswordRequest(BaseModel):
    new_password: str = Field(..., min_length=10, max_length=256)


@app.post("/api/enterprise/auth/logout")
def logout_enterprise_session(http_request: Request):
    """Server-side JWT jti revocation on logout with SHA-256 audit logging."""
    client_ip = http_request.client.host if http_request.client else "local"
    res = security_service.revoke_token(
        http_request.headers.get("authorization"),
        ip_address=client_ip,
    )
    return {"success": True, **res}


@app.post("/api/enterprise/auth/change-password")
def change_enterprise_password(body: ChangePasswordRequest, http_request: Request):
    """Authenticated user: change password with real Scrypt verification and audit trail."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    client_ip = http_request.client.host if http_request.client else "local"
    res = security_service.change_password(
        actor=actor,
        current_password=body.current_password,
        new_password=body.new_password,
        ip_address=client_ip,
    )
    return {"success": True, **res}


@app.post("/api/enterprise/users/{user_id}/reset-password")
def admin_reset_enterprise_user_password(
    user_id: str,
    body: AdminResetPasswordRequest,
    http_request: Request,
):
    """Admin-only (same workspace): reset user password with Scrypt and immediately revoke prior tokens."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    client_ip = http_request.client.host if http_request.client else "local"
    res = security_service.admin_reset_password(
        user_id=user_id,
        new_password=body.new_password,
        actor=actor,
        ip_address=client_ip,
    )
    return {"success": True, **res}


@app.patch("/api/enterprise/users/{user_id}/status")
def update_enterprise_user_status(user_id: str, body: UpdateUserStatusRequest, http_request: Request):
    """Admin-only: activate or deactivate a user account within the caller's workspace."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    user = security_service.set_user_active(
        user_id=user_id,
        is_active=body.is_active,
        actor=actor,
        workspace_id=ws_id,
        ip_address=client_ip,
    )
    return {"success": True, "user": user}


@app.get("/api/enterprise/metering")
def get_workspace_compute_metering(http_request: Request):
    """Return real tenant-isolated Core-Hours usage, plan tier, and recent compute ledger entries."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    summary = saas_store.get_compute_metering(ws_id)
    return {"success": True, "metering": summary}


@app.patch("/api/enterprise/metering/plan")
def update_workspace_compute_plan(body: UpdateWorkspacePlanRequest, http_request: Request):
    """Admin-only: configure workspace commercial plan tier and monthly Core-Hours quota."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="admin")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    summary = saas_store.set_workspace_plan(
        ws_id,
        plan_tier=body.plan_tier,
        monthly_core_hours_limit=body.monthly_core_hours_limit,
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="metering.update_plan",
        resource=f"workspace:{ws_id}",
        status="allowed",
        detail={
            "plan_tier": summary["plan_tier"],
            "monthly_core_hours_limit": summary["monthly_core_hours_limit"],
        },
        ip_address=client_ip,
    )
    return {"success": True, "metering": summary}


@app.get("/api/enterprise/workspace-config")
def get_workspace_hpc_config(http_request: Request):
    """Retrieve persistent per-workspace HPC cluster configuration stored on the server."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    cfg = saas_store.get_workspace_cloud_config(ws_id)
    return {"success": True, "workspace_id": ws_id, "config": cfg}


@app.put("/api/enterprise/workspace-config")
def save_workspace_hpc_config(body: Dict[str, Any], http_request: Request):
    """Persist per-workspace HPC cluster configuration on the server database."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    saved = saas_store.save_workspace_cloud_config(ws_id, body if isinstance(body, dict) else {})
    return {"success": True, "workspace_id": ws_id, "config": saved}


@app.get("/api/materials")
def list_workspace_materials(http_request: Request):
    """List tenant-isolated custom engineering materials persisted in the workspace database."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    return {"success": True, "workspace_id": ws_id, "materials": saas_store.list_materials(ws_id)}


@app.post("/api/materials")
def save_workspace_material(body: CustomMaterialRequest, http_request: Request):
    """Create or update a custom engineering material (with optional f(T) and σ-ε curves)."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    saved = saas_store.save_material(ws_id, actor["email"], body.model_dump())
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="material.save",
        resource=f"material:{saved['id']}",
        status="allowed",
        detail={"name": saved["name"], "phase": saved["phaseOrType"]},
        ip_address=client_ip,
    )
    return JSONResponse(status_code=status.HTTP_201_CREATED, content={"success": True, "material": saved})


@app.delete("/api/materials/{material_id}")
def delete_workspace_material(material_id: str, http_request: Request):
    """Delete a custom engineering material strictly within the caller's workspace."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    saas_store.delete_material(ws_id, material_id)
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="material.delete",
        resource=f"material:{material_id}",
        status="allowed",
        ip_address=client_ip,
    )
    return {"success": True, "deleted_id": material_id}


# ---------------------------------------------------------
# 10. Hybrid Physics-AI Surrogate Engine (Exact GP / Kriging + UQ)
# ---------------------------------------------------------
class SurrogateTrainRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=200)
    input_features: List[str] = Field(..., min_length=1, max_length=32)
    target_metrics: List[str] = Field(..., min_length=1, max_length=16)
    kernel: str = Field(default="matern52", pattern="^(matern52|rbf)$")
    job_ids: Optional[List[str]] = None
    samples: Optional[List[Dict[str, Any]]] = None
    project_id: Optional[str] = Field(default=None, max_length=128)
    physics_type: Optional[str] = Field(default=None, max_length=64)
    max_skewness_limit: Optional[float] = Field(default=None, gt=0.0, le=10.0)
    min_orthogonal_quality_limit: Optional[float] = Field(default=None, ge=0.0, le=1.0)


class SurrogatePredictRequest(BaseModel):
    parameters: Dict[str, float] = Field(default_factory=dict)


class SurrogateResponseSurfaceRequest(BaseModel):
    x_param: str = Field(..., min_length=1, max_length=128)
    y_param: str = Field(..., min_length=1, max_length=128)
    target_metric: str = Field(..., min_length=1, max_length=128)
    fixed_params: Dict[str, float] = Field(default_factory=dict)
    grid_size: int = Field(default=25, ge=5, le=60)


class SurrogateVerifyPointRequest(BaseModel):
    parameters: Dict[str, float] = Field(default_factory=dict)
    base_payload: Optional[Dict[str, Any]] = None
    execution_mode: str = Field(default="celery", pattern="^(celery|direct)$")


_SURROGATE_PARAM_TO_SOLVER_KEY: Dict[str, str] = {
    "inlet_velocity": "velocity",
    "domain_length": "width_x",
    "domain_height": "height_y",
    "domain_depth": "depth_z",
    "ambient_temp": "temperature",
    "solid_conductivity_k": "thermal_conductivity_k",
}


@app.get("/api/surrogate/candidates")
def list_surrogate_training_candidates(
    http_request: Request,
    project_id: Optional[str] = None,
):
    """Return strictly COMPLETED real Docker solver runs in the caller's workspace usable as GP training data."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    data = surrogate_service.list_candidates(ws_id, project_id=project_id)
    return {"success": True, **data}


@app.get("/api/surrogate/models")
def list_surrogate_models(
    http_request: Request,
    project_id: Optional[str] = None,
):
    """List workspace-isolated Physics-AI surrogate models."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    models = surrogate_service.list_models(ws_id, project_id=project_id)
    return {"success": True, "workspace_id": ws_id, "models": models}


@app.post("/api/surrogate/train")
def train_surrogate_model(body: SurrogateTrainRequest, http_request: Request):
    """Engineer+: Train an exact ARD Gaussian Process surrogate strictly from real COMPLETED workspace jobs."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    model = surrogate_service.train_model(
        workspace_id=ws_id,
        actor_email=actor["email"],
        name=body.name,
        input_features=body.input_features,
        target_metrics=body.target_metrics,
        kernel=body.kernel,
        job_ids=body.job_ids,
        samples=body.samples,
        project_id=body.project_id,
        physics_type=body.physics_type,
        max_skewness_limit=body.max_skewness_limit,
        min_orthogonal_quality_limit=body.min_orthogonal_quality_limit,
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="surrogate.train",
        resource=f"surrogate:{model['id']}",
        status="allowed",
        detail={
            "name": model["name"],
            "kernel": model["kernel"],
            "sample_count": model["sample_count"],
            "sha256": model["sha256"],
            "excluded_by_quality_gate": len(model.get("excluded_by_quality_gate") or []),
        },
        ip_address=client_ip,
    )
    return JSONResponse(status_code=status.HTTP_201_CREATED, content={"success": True, "model": model})


@app.get("/api/surrogate/models/{model_id}")
def get_surrogate_model_detail(model_id: str, http_request: Request):
    """Return full surrogate metadata, LOOCV trust metrics, provenance, and verification history."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    model = surrogate_service.get_model(ws_id, model_id)
    return {"success": True, "model": model}


@app.delete("/api/surrogate/models/{model_id}")
def delete_surrogate_model(model_id: str, http_request: Request):
    """Engineer+: Delete a surrogate model strictly within the caller's workspace."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    res = surrogate_service.delete_model(ws_id, model_id)
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="surrogate.delete",
        resource=f"surrogate:{model_id}",
        status="allowed",
        ip_address=client_ip,
    )
    return {"success": True, **res}


@app.post("/api/surrogate/models/{model_id}/predict")
def predict_surrogate_point(model_id: str, body: SurrogatePredictRequest, http_request: Request):
    """Viewer+: Instant millisecond GP prediction with exact 95% confidence bounds and domain warning."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    result = surrogate_service.predict(ws_id, model_id, body.parameters)
    return {"success": True, **result}


@app.post("/api/surrogate/models/{model_id}/response-surface")
def compute_surrogate_response_surface(
    model_id: str,
    body: SurrogateResponseSurfaceRequest,
    http_request: Request,
):
    """Viewer+: Evaluate a 2D mean + uncertainty contour grid with overlaid real Docker training points."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    surface = surrogate_service.response_surface(
        ws_id,
        model_id,
        x_param=body.x_param,
        y_param=body.y_param,
        target_metric=body.target_metric,
        fixed_params=body.fixed_params,
        grid_size=body.grid_size,
    )
    return {"success": True, **surface}


@app.post("/api/surrogate/models/{model_id}/verify-point")
def verify_surrogate_point_on_solver(
    model_id: str,
    body: SurrogateVerifyPointRequest,
    http_request: Request,
):
    """Engineer+: Predict via GP, dispatch a REAL workspace-scoped Docker solver job, and link verification."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    saas_store.check_compute_allowance(ws_id)

    model_detail = surrogate_service.get_model(ws_id, model_id)
    prediction = surrogate_service.predict(ws_id, model_id, body.parameters)
    query_params = prediction["query_parameters"]

    # Build real solver payload from last training job payload (or supplied base_payload) + exact query overrides
    merged_payload: Dict[str, Any] = {}
    training_ids = model_detail.get("training_task_ids") or []
    if training_ids:
        ref_job = _repo_get_job(str(training_ids[-1]), workspace_id=ws_id)
        if ref_job and isinstance(ref_job.get("payload"), dict):
            merged_payload.update(ref_job["payload"])
    if isinstance(body.base_payload, dict):
        merged_payload.update(body.base_payload)

    merged_payload.setdefault("simulation_type", model_detail.get("physics_type") or "CFD_Incompressible")
    merged_payload["execution_mode"] = body.execution_mode
    merged_payload["workspace_id"] = ws_id
    merged_payload["actor_email"] = actor["email"]
    if model_detail.get("project_id") and not merged_payload.get("project_id"):
        merged_payload["project_id"] = model_detail["project_id"]

    _MESH_DIAGNOSTIC_KEYS = {
        "mesh_max_skewness",
        "mesh_min_orthogonal_quality",
        "mesh_avg_quality",
        "mesh_max_aspect_ratio",
        "mesh_elements_count",
    }
    for fname, fval in query_params.items():
        if fname in _MESH_DIAGNOSTIC_KEYS:
            continue
        merged_payload[fname] = fval
        mapped_key = _SURROGATE_PARAM_TO_SOLVER_KEY.get(fname)
        if mapped_key:
            merged_payload[mapped_key] = fval
    merged_payload["parameters"] = dict(query_params)

    _validate_request_cad_paths(merged_payload, workspace_id=ws_id)
    physics_type = classify_physics(merged_payload)
    merged_payload["physics_type"] = physics_type
    task_id = str(uuid.uuid4())

    job_repository.create(task_id, merged_payload)
    verif = surrogate_service.create_verification(
        workspace_id=ws_id,
        model_id=model_id,
        task_id=task_id,
        query_parameters=query_params,
        predicted=prediction["predictions"],
    )

    try:
        v_pf = enforce_preflight(merged_payload, action="simulation")
        _dispatch_celery_task("universal_dispatcher.run_simulation", args=[merged_payload], kwargs={}, task_id=task_id, queue=v_pf["queue"])
    except Exception as exc:
        job_repository.update(task_id, status="FAILED", error=str(exc))
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"success": False, "code": "BROKER_UNAVAILABLE", "error": str(exc)},
        )

    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="surrogate.verify_point",
        resource=f"surrogate:{model_id}:job:{task_id}",
        status="allowed",
        detail={"verification_id": verif["id"], "physics_type": physics_type},
        ip_address=client_ip,
    )
    return JSONResponse(
        status_code=status.HTTP_202_ACCEPTED,
        content={
            "success": True,
            "verification_id": verif["id"],
            "task_id": task_id,
            "predicted": prediction["predictions"],
            "query_parameters": query_params,
            "in_domain": prediction["in_domain"],
            "extrapolation_ratio": prediction["extrapolation_ratio"],
            "extrapolation_warning": prediction["extrapolation_warning"],
            "status": "QUEUED",
        },
    )


@app.get("/api/surrogate/models/{model_id}/verifications/{verification_id}")
def get_surrogate_verification_status(model_id: str, verification_id: str, http_request: Request):
    """Viewer+: Poll linked Docker verification job and compute real Predicted vs. Actual error metrics."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    verif = surrogate_service.get_verification(ws_id, model_id, verification_id)
    return {"success": True, "verification": verif}


@app.post("/api/surrogate/models/{model_id}/verifications/{verification_id}/augment")
def augment_surrogate_with_verification(model_id: str, verification_id: str, http_request: Request):
    """Engineer+: Closed-loop Active Learning — append verified Docker run and retrain GP hyperparameters."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    res = surrogate_service.augment_model_with_verification(
        workspace_id=ws_id,
        model_id=model_id,
        verification_id=verification_id,
        actor_email=actor["email"],
    )
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="surrogate.augment",
        resource=f"surrogate:{model_id}",
        status="allowed",
        detail={
            "verification_id": verification_id,
            "sample_count": res["model"]["sample_count"],
            "new_sha256": res["model"]["sha256"],
        },
        ip_address=client_ip,
    )
    return {"success": True, **res}


# ---------------------------------------------------------
# 11. Bayesian Multi-Objective Design Optimization & OpenFOAM Adjoint Engine
# ---------------------------------------------------------
class DesignVariableSpec(BaseModel):
    name: str = Field(..., min_length=1, max_length=128)
    min: float
    max: float
    unit: str = Field(default="", max_length=32)


class ObjectiveSpec(BaseModel):
    metric: str = Field(..., min_length=1, max_length=128)
    direction: str = Field(default="minimize", pattern="^(minimize|maximize)$")
    weight: float = Field(default=1.0, gt=0.0)


class ConstraintSpec(BaseModel):
    metric: str = Field(..., min_length=1, max_length=128)
    operator: str = Field(..., pattern="^(<=|>=)$")
    threshold: float


class OptimizationStudyCreateRequest(BaseModel):
    name: str = Field(..., min_length=1, max_length=200)
    mode: str = Field(default="surrogate_guided", pattern="^(bayesian_docker|surrogate_guided)$")
    algorithm: str = Field(default="gp_ei", pattern="^(gp_ei|gp_ucb|parego_pareto|optuna_tpe)$")
    surrogate_model_id: Optional[str] = Field(default=None, max_length=64)
    project_id: Optional[str] = Field(default=None, max_length=128)
    design_variables: List[DesignVariableSpec] = Field(..., min_length=1, max_length=16)
    objectives: List[ObjectiveSpec] = Field(..., min_length=1, max_length=2)
    constraints: List[ConstraintSpec] = Field(default_factory=list, max_length=16)
    max_trials: int = Field(default=12, ge=4, le=100)
    base_payload: Optional[Dict[str, Any]] = None


class AdjointOptimizationRequest(BaseModel):
    name: str = Field(default="OpenFOAM Adjoint Sensitivity Study", min_length=1, max_length=200)
    project_id: Optional[str] = Field(default=None, max_length=128)
    objective_type: str = Field(default="PtLoss", pattern="^(PtLoss|drag)$")
    manager_mode: str = Field(default="singleRun", pattern="^(singleRun|steadyOptimisation)$")
    domain_length: float = Field(default=1.0, gt=0.01, le=50.0)
    domain_height: float = Field(default=0.3, gt=0.01, le=20.0)
    domain_depth: float = Field(default=0.05, gt=0.001, le=10.0)
    inlet_velocity: float = Field(default=0.5, gt=0.0, le=100.0)
    kinematic_viscosity: float = Field(default=1.5e-4, gt=1e-7, le=1.0)
    nx: int = Field(default=40, ge=10, le=200)
    ny: int = Field(default=20, ge=8, le=120)
    nz: int = Field(default=1, ge=1, le=40)
    n_primal_iters: int = Field(default=120, ge=10, le=3000)
    n_adjoint_iters: int = Field(default=120, ge=10, le=3000)
    n_design_cycles: int = Field(default=3, ge=1, le=30)
    step_size: float = Field(default=0.05, gt=1e-4, le=1.0)


class VerifyBestTrialRequest(BaseModel):
    trial_id: Optional[str] = Field(default=None, max_length=64)
    base_payload: Optional[Dict[str, Any]] = None
    execution_mode: str = Field(default="celery", pattern="^(celery|direct)$")


@app.get("/api/optimization/studies")
def list_optimization_studies(http_request: Request, project_id: Optional[str] = None):
    """Viewer+: List Bayesian & Adjoint optimization studies strictly inside caller's workspace."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    studies = optimization_service.list_studies(ws_id, project_id=project_id)
    return {"success": True, "workspace_id": ws_id, "studies": studies}


@app.post("/api/optimization/studies")
def create_and_run_optimization_study(body: OptimizationStudyCreateRequest, http_request: Request):
    """Engineer+: Create and execute a Bayesian Docker (async 202) or Surrogate-Guided (fast 201) study."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"

    base_payload = dict(body.base_payload) if isinstance(body.base_payload, dict) else {}
    if base_payload:
        _validate_request_cad_paths(base_payload, workspace_id=ws_id)

    if body.mode == "surrogate_guided":
        study = optimization_service.create_study(
            workspace_id=ws_id,
            actor_email=actor["email"],
            name=body.name,
            mode="surrogate_guided",
            algorithm=body.algorithm,
            design_variables=[v.model_dump() for v in body.design_variables],
            objectives=[o.model_dump() for o in body.objectives],
            constraints=[c.model_dump() for c in body.constraints],
            max_trials=body.max_trials,
            surrogate_model_id=body.surrogate_model_id,
            project_id=body.project_id,
            base_payload=base_payload,
        )
        completed = optimization_service.run_surrogate_guided_study(
            workspace_id=ws_id,
            study_id=study["id"],
        )
        security_service.record_audit(
            actor_email=actor["email"],
            actor_role=actor["role"],
            workspace_id=ws_id,
            action="optimization.surrogate_study",
            resource=f"optimization:{study['id']}",
            status="allowed",
            detail={
                "algorithm": body.algorithm,
                "surrogate_model_id": body.surrogate_model_id,
                "max_trials": body.max_trials,
                "best_trial_id": completed.get("best_trial_id"),
            },
            ip_address=client_ip,
        )
        return JSONResponse(status_code=status.HTTP_201_CREATED, content={"success": True, "study": completed})

    # Real Bayesian Docker optimization (async Celery task, enforces compute allowance)
    saas_store.check_compute_allowance(ws_id)
    task_id = str(uuid.uuid4())
    study = optimization_service.create_study(
        workspace_id=ws_id,
        actor_email=actor["email"],
        name=body.name,
        mode="bayesian_docker",
        algorithm=body.algorithm,
        design_variables=[v.model_dump() for v in body.design_variables],
        objectives=[o.model_dump() for o in body.objectives],
        constraints=[c.model_dump() for c in body.constraints],
        max_trials=body.max_trials,
        project_id=body.project_id,
        task_id=task_id,
        base_payload=base_payload,
    )
    job_repository.create(
        task_id,
        {
            "workspace_id": ws_id,
            "project_id": body.project_id or "",
            "action": "bayesian_optimization",
            "study_id": study["id"],
            "physics_type": str(base_payload.get("simulation_type") or base_payload.get("physics_type") or "CFD"),
            "status": "QUEUED",
        },
    )
    try:
        _dispatch_celery_task("universal_dispatcher.run_optimization_study_task", args=[ws_id, study["id"]], kwargs={}, task_id=task_id, queue=QUEUE_HEAVY)
    except Exception as exc:
        optimization_service.mark_study_failed(ws_id, study["id"], str(exc))
        job_repository.update(task_id, status="FAILED", error=str(exc))
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"success": False, "code": "BROKER_UNAVAILABLE", "error": str(exc)},
        )

    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="optimization.bayesian_docker",
        resource=f"optimization:{study['id']}",
        status="allowed",
        detail={"task_id": task_id, "algorithm": body.algorithm, "max_trials": body.max_trials},
        ip_address=client_ip,
    )
    return JSONResponse(
        status_code=status.HTTP_202_ACCEPTED,
        content={"success": True, "study_id": study["id"], "task_id": task_id, "study": study, "status": "QUEUED"},
    )


@app.post("/api/optimization/adjoint")
def run_adjoint_optimization(body: AdjointOptimizationRequest, http_request: Request):
    """Engineer+: Dispatch real async OpenFOAM v2406 adjointOptimisationFoam topology/sensitivity job."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    saas_store.check_compute_allowance(ws_id)

    cluster = _inspect_celery_cluster()
    if not cluster.get("adjoint_optimisation_ready"):
        local_adj = probe_adjoint_capability()
        if not local_adj.get("adjoint_optimisation_ready"):
            raise AdjointSolverError(
                503,
                "ADJOINT_SOLVER_UNAVAILABLE",
                "OpenFOAM `adjointOptimisationFoam` is not available on active worker nodes.",
            )

    task_id = str(uuid.uuid4())
    cfg = body.model_dump()
    study = optimization_service.create_study(
        workspace_id=ws_id,
        actor_email=actor["email"],
        name=body.name,
        mode="adjoint_openfoam",
        algorithm="adjoint_topology",
        design_variables=[],
        objectives=[{"metric": body.objective_type, "direction": "minimize", "weight": 1.0}],
        constraints=[],
        max_trials=body.n_design_cycles,
        project_id=body.project_id,
        task_id=task_id,
        base_payload=cfg,
    )
    job_repository.create(
        task_id,
        {
            "workspace_id": ws_id,
            "project_id": body.project_id or "",
            "action": "adjoint_openfoam",
            "study_id": study["id"],
            "physics_type": "adjoint_openfoam",
            "solver": "adjointOptimisationFoam",
            "status": "QUEUED",
        },
    )
    try:
        _dispatch_celery_task("universal_dispatcher.run_adjoint_optimization_task", args=[ws_id, study["id"], cfg], kwargs={}, task_id=task_id, queue=QUEUE_HEAVY)
    except Exception as exc:
        optimization_service.mark_study_failed(ws_id, study["id"], str(exc))
        job_repository.update(task_id, status="FAILED", error=str(exc))
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"success": False, "code": "BROKER_UNAVAILABLE", "error": str(exc)},
        )

    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="optimization.adjoint_openfoam",
        resource=f"optimization:{study['id']}",
        status="allowed",
        detail={"task_id": task_id, "objective_type": body.objective_type, "manager_mode": body.manager_mode},
        ip_address=client_ip,
    )
    return JSONResponse(
        status_code=status.HTTP_202_ACCEPTED,
        content={"success": True, "study_id": study["id"], "task_id": task_id, "study": study, "status": "QUEUED"},
    )


@app.get("/api/optimization/studies/{study_id}")
def get_optimization_study_detail(study_id: str, http_request: Request):
    """Viewer+: Fetch full optimization study details, trials ledger, convergence history, and Pareto frontier."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="viewer")
    ws_id = _actor_workspace(actor)
    study = optimization_service.get_study(ws_id, study_id)
    return {"success": True, "study": study}


@app.post("/api/optimization/studies/{study_id}/verify-best")
def verify_best_optimization_trial(study_id: str, body: VerifyBestTrialRequest, http_request: Request):
    """Engineer+: Dispatch a REAL workspace-scoped Docker solver simulation for the optimal design point."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    saas_store.check_compute_allowance(ws_id)

    study, trial = optimization_service.prepare_verify_best_trial(ws_id, study_id, trial_id=body.trial_id)
    merged_payload: Dict[str, Any] = {}
    base_from_study = (study.get("summary") or {}).get("base_payload")
    if isinstance(base_from_study, dict):
        merged_payload.update(base_from_study)
    if study.get("surrogate_model_id"):
        try:
            sm = surrogate_service.get_model(ws_id, str(study["surrogate_model_id"]))
            t_ids = sm.get("training_task_ids") or []
            if t_ids:
                ref_job = _repo_get_job(str(t_ids[-1]), workspace_id=ws_id)
                if ref_job and isinstance(ref_job.get("payload"), dict):
                    merged_payload = {**ref_job["payload"], **merged_payload}
        except SurrogateError:
            pass
    if isinstance(body.base_payload, dict):
        merged_payload.update(body.base_payload)

    merged_payload.setdefault("simulation_type", "CFD_Incompressible")
    merged_payload["execution_mode"] = body.execution_mode
    merged_payload["workspace_id"] = ws_id
    merged_payload["actor_email"] = actor["email"]
    if study.get("project_id") and not merged_payload.get("project_id"):
        merged_payload["project_id"] = study["project_id"]

    trial_params = trial.get("parameters") or {}
    for fname, fval in trial_params.items():
        merged_payload[fname] = fval
        mapped = _SURROGATE_PARAM_TO_SOLVER_KEY.get(fname)
        if mapped:
            merged_payload[mapped] = fval
    merged_payload["parameters"] = dict(trial_params)

    _validate_request_cad_paths(merged_payload, workspace_id=ws_id)
    physics_type = classify_physics(merged_payload)
    merged_payload["physics_type"] = physics_type
    task_id = str(uuid.uuid4())
    job_repository.create(task_id, merged_payload)
    updated_trial = optimization_service.link_trial_verification_task(ws_id, study_id, trial["id"], task_id)

    try:
        v_pf = enforce_preflight(merged_payload, action="simulation")
        _dispatch_celery_task("universal_dispatcher.run_simulation", args=[merged_payload], kwargs={}, task_id=task_id, queue=v_pf["queue"])
    except Exception as exc:
        job_repository.update(task_id, status="FAILED", error=str(exc))
        return JSONResponse(
            status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
            content={"success": False, "code": "BROKER_UNAVAILABLE", "error": str(exc)},
        )

    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="optimization.verify_best",
        resource=f"optimization:{study_id}:trial:{trial['id']}:job:{task_id}",
        status="allowed",
        detail={"physics_type": physics_type},
        ip_address=client_ip,
    )
    return JSONResponse(
        status_code=status.HTTP_202_ACCEPTED,
        content={
            "success": True,
            "study_id": study_id,
            "trial_id": trial["id"],
            "task_id": task_id,
            "trial": updated_trial,
            "status": "QUEUED",
        },
    )


@app.delete("/api/optimization/studies/{study_id}")
def delete_optimization_study(study_id: str, http_request: Request):
    """Engineer+: Delete an optimization study and its trials strictly within caller's workspace."""
    actor = security_service.resolve_actor(http_request.headers.get("authorization"), require_role="engineer")
    ws_id = _actor_workspace(actor)
    client_ip = http_request.client.host if http_request.client else "local"
    res = optimization_service.delete_study(ws_id, study_id)
    security_service.record_audit(
        actor_email=actor["email"],
        actor_role=actor["role"],
        workspace_id=ws_id,
        action="optimization.delete",
        resource=f"optimization:{study_id}",
        status="allowed",
        ip_address=client_ip,
    )
    return {"success": True, **res}


if __name__ == "__main__":
    uvicorn.run("main:app", host="0.0.0.0", port=8000, reload=True)
