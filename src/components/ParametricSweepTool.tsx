import React, { useState, useEffect, useMemo } from 'react';
import {
  X,
  Sliders,
  Play,
  BarChart3,
  CheckCircle2,
  Download,
  AlertTriangle,
  Loader2,
  Lock,
  Trophy,
  ArrowRightLeft,
  Check,
} from 'lucide-react';
import { CaseStudyItem, ThesisProject } from '../types/thesis';
import { SimulationInputs, SimulationType } from '../types/studio';
import { BoundaryMarker } from './Interactive3DViewport';
import { withEnterpriseAuthHeaders } from '../utils/enterpriseAuth';
import { StudioLocale } from '../utils/i18n';

interface DesignPointItem {
  dpId: string;
  taskId?: string;
  paramVal: number;
  paramLabel: string;
  outputVal1: number | null;
  outputLabel1: string;
  outputVal2: number | null;
  outputLabel2: string;
  solverUsed?: string;
  status: 'Queued' | 'Running' | 'Converged' | 'Failed';
  error?: string;
}

type BackendSweepParam = 'velocity' | 'heat_flux' | 'temperature' | 'pressure_load_mpa' | 'mesh_size';

interface ParametricSweepToolProps {
  isOpen: boolean;
  onClose: () => void;
  currentProject: ThesisProject | null;
  simulationInputs?: SimulationInputs;
  uploadedCadStl?: { name: string; base64: string } | null;
  viewportBoundaryMarkers?: BoundaryMarker[];
  onSweepComplete?: (cases: CaseStudyItem[]) => void;
  onApplyWinnerParam?: (param: BackendSweepParam, value: number, dpId: string) => void;
  readOnly?: boolean;
  locale?: StudioLocale;
}

const SWEEP_PRESETS: Record<
  BackendSweepParam,
  { labelEn: string; labelAr: string; unit: string; defaultMin: number; defaultMax: number }
> = {
  velocity: {
    labelEn: 'Inlet Velocity',
    labelAr: 'سرعة الدخول (Inlet Velocity)',
    unit: 'm/s',
    defaultMin: 2,
    defaultMax: 12,
  },
  heat_flux: {
    labelEn: 'Wall Heat Flux',
    labelAr: 'الفيض الحراري الجداري (Heat Flux)',
    unit: 'W/m²',
    defaultMin: 2000,
    defaultMax: 15000,
  },
  temperature: {
    labelEn: 'Boundary Temperature',
    labelAr: 'درجة الحرارة الحدية (Temperature)',
    unit: 'K',
    defaultMin: 320,
    defaultMax: 450,
  },
  pressure_load_mpa: {
    labelEn: 'Applied Pressure / Stress Load',
    labelAr: 'الإجهاد / الضغط المطبق (Pressure Load)',
    unit: 'MPa',
    defaultMin: 10,
    defaultMax: 100,
  },
  mesh_size: {
    labelEn: 'Mesh Element Size (Δx)',
    labelAr: 'مقاس عنصر الشبكة (Mesh Size Δx)',
    unit: 'm',
    defaultMin: 0.03,
    defaultMax: 0.1,
  },
};

function inferSimulationType(project: ThesisProject | null): SimulationType {
  const existing = project?.simulationRun?.result?.physics_type;
  if (typeof existing === 'string' && existing.length > 0) {
    return existing as SimulationType;
  }
  if (project?.field === 'FEA') return 'Structural_Static';
  if (project?.field === 'Thermal') return 'Thermal_Steady';
  if (project?.field === 'Multiphysics') return 'CHT_Coupled';
  return 'CFD_Incompressible';
}

function extractPointOutputs(
  simType: string,
  resultWrapper: any,
  isAr: boolean,
): { out1: number | null; label1: string; out2: number | null; label2: string; solver: string; nodes: number; cells: number } {
  const res = resultWrapper?.data ?? resultWrapper ?? {};
  const solver = String(res.solver ?? resultWrapper?.solver ?? 'CAE Solver Worker');
  const summary = res.field_summary ?? {};
  const metrics = res.metrics ?? {};
  const integrals = res.integrals ?? {};
  const meshInfo = res.mesh ?? {};
  const vtkData = res.vtk_data ?? {};
  const nodes = Number(meshInfo.nodes ?? vtkData.points?.length ?? 0) || 0;
  const cells = Number(meshInfo.cells ?? meshInfo.elements ?? vtkData.triangles?.length ?? 0) || 0;

  const num = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) ? Number(v.toFixed(4)) : null;

  if (simType.startsWith('Structural') || simType === 'Thermal_Structural') {
    const stressMax =
      num(integrals.max_von_mises_pa !== undefined ? Number(integrals.max_von_mises_pa) / 1e6 : undefined) ??
      num(res.stress?.von_mises_max_mpa) ??
      num(res.von_mises_max_mpa) ??
      num(summary.max);
    const dispMax =
      num(integrals.max_displacement_m !== undefined ? Number(integrals.max_displacement_m) * 1000 : undefined) ??
      num(res.displacements?.max_mm) ??
      num(res.max_displacement_mm) ??
      num(res.max_deflection_mm);
    return {
      out1: stressMax,
      label1: isAr ? 'أقصى إجهاد Von Mises (MPa)' : 'Peak Von Mises Stress (MPa)',
      out2: dispMax,
      label2: isAr ? 'أقصى إزاحة / تشوه (mm)' : 'Max Displacement (mm)',
      solver,
      nodes,
      cells,
    };
  }

  if (simType.startsWith('Thermal') || simType === 'CHT_Coupled') {
    const nu = num(integrals.nusselt_number ?? res.nusselt_number);
    const maxT = num(res.max_temperature) ?? num(summary.max) ?? num(integrals.field_max);
    const qFlux =
      nu ??
      num(integrals.total_heat_transfer_w) ??
      num(res.calculated_heat_flux) ??
      num(res.total_heat_transfer_w) ??
      num(summary.min);
    return {
      out1: maxT,
      label1: isAr ? 'أقصى درجة حرارة (K / °C)' : 'Max Temperature (K / °C)',
      out2: qFlux,
      label2:
        nu !== null
          ? isAr
            ? 'رقم نسلت المحسوب (Nu)'
            : 'Computed Nusselt Number (Nu)'
          : isAr
            ? 'التدفق الحراري المحسوب (W)'
            : 'Computed Heat Transfer (W)',
      solver,
      nodes,
      cells,
    };
  }

  const maxVel = num(integrals.max_velocity_mps) ?? num(metrics.max_velocity) ?? num(res.max_velocity) ?? num(summary.max);
  const pDrop = num(integrals.pressure_drop_pa) ?? num(metrics.pressure_drop) ?? num(res.pressure_drop) ?? num(summary.min);
  return {
    out1: maxVel,
    label1: isAr ? 'السرعة القصوى / ذروة الحقل (m/s)' : 'Max Velocity / Field Peak (m/s)',
    out2: pDrop,
    label2: isAr ? 'هبوط الضغط / أدنى قيمة (Pa)' : 'Pressure Drop / Field Min (Pa)',
    solver,
    nodes,
    cells,
  };
}

export const ParametricSweepTool: React.FC<ParametricSweepToolProps> = ({
  isOpen,
  onClose,
  currentProject,
  simulationInputs,
  uploadedCadStl,
  viewportBoundaryMarkers,
  onSweepComplete,
  onApplyWinnerParam,
  readOnly = false,
  locale = 'en',
}) => {
  const isAr = locale === 'ar';
  const defaultParam: BackendSweepParam =
    currentProject?.field === 'FEA'
      ? 'pressure_load_mpa'
      : currentProject?.field === 'Thermal'
      ? 'heat_flux'
      : 'velocity';

  const [simulationType, setSimulationType] = useState<SimulationType>(() =>
    inferSimulationType(currentProject),
  );
  const [sweepParam, setSweepParam] = useState<BackendSweepParam>(defaultParam);
  const [minVal, setMinVal] = useState<number>(SWEEP_PRESETS[defaultParam].defaultMin);
  const [maxVal, setMaxVal] = useState<number>(SWEEP_PRESETS[defaultParam].defaultMax);
  const [steps, setSteps] = useState<number>(4);
  const [isSweeping, setIsSweeping] = useState<boolean>(false);
  const [sweepError, setSweepError] = useState<string | null>(null);
  const [designPoints, setDesignPoints] = useState<DesignPointItem[]>([]);

  useEffect(() => {
    setSimulationType(inferSimulationType(currentProject));
    const nextParam: BackendSweepParam =
      currentProject?.field === 'FEA'
        ? 'pressure_load_mpa'
        : currentProject?.field === 'Thermal'
        ? 'heat_flux'
        : 'velocity';
    setSweepParam(nextParam);
    setMinVal(SWEEP_PRESETS[nextParam].defaultMin);
    setMaxVal(SWEEP_PRESETS[nextParam].defaultMax);
  }, [currentProject?.id, currentProject?.field]);

  const [optimizeGoal, setOptimizeGoal] = useState<'min' | 'max'>('min');
  const [baselineDpId, setBaselineDpId] = useState<string>('');

  const abSummary = useMemo(() => {
    const converged = designPoints.filter((d) => d.status === 'Converged' && d.outputVal1 !== null);
    if (converged.length === 0) return null;
    const baseline = converged.find((d) => d.dpId === baselineDpId) || converged[0];
    let winner = converged[0];
    for (const dp of converged) {
      if (dp.outputVal1 === null || winner.outputVal1 === null) continue;
      if (optimizeGoal === 'min' ? dp.outputVal1 < winner.outputVal1 : dp.outputVal1 > winner.outputVal1) {
        winner = dp;
      }
    }
    const calcPct = (val: number | null, base: number | null): number | null => {
      if (val === null || base === null || Math.abs(base) < 1e-12) return null;
      return ((val - base) / Math.abs(base)) * 100;
    };
    return {
      converged,
      baseline,
      winner,
      winnerDelta1Pct: calcPct(winner.outputVal1, baseline.outputVal1),
      winnerDelta2Pct: calcPct(winner.outputVal2, baseline.outputVal2),
      calcPct,
    };
  }, [designPoints, baselineDpId, optimizeGoal]);

  if (!isOpen) return null;

  const preset = SWEEP_PRESETS[sweepParam];
  const presetLabel = isAr ? preset.labelAr : preset.labelEn;

  const handleParamChange = (nextParam: BackendSweepParam) => {
    if (readOnly) return;
    setSweepParam(nextParam);
    setMinVal(SWEEP_PRESETS[nextParam].defaultMin);
    setMaxVal(SWEEP_PRESETS[nextParam].defaultMax);
    setDesignPoints([]);
    setSweepError(null);
  };

  const handleRunParametricSweep = async () => {
    if (readOnly) return;
    if (steps < 2 || steps > 12) {
      setSweepError(
        isAr
          ? 'عدد نقاط التصميم يجب أن يكون بين 2 و 12 نقطة.'
          : 'Design point count must be between 2 and 12.',
      );
      return;
    }
    if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || minVal === maxVal) {
      setSweepError(
        isAr
          ? 'يجب تحديد حد أدنى وحد أقصى مختلفين وبقيم عددية صالحة.'
          : 'Please specify distinct, valid numeric minimum and maximum values.',
      );
      return;
    }

    setIsSweeping(true);
    setSweepError(null);

    const stepSize = (maxVal - minVal) / (steps - 1);
    const values = Array.from({ length: steps }, (_, i) =>
      Number((minVal + i * stepSize).toFixed(4)),
    );

    const initialPoints: DesignPointItem[] = values.map((val, i) => ({
      dpId: `DP-${i}`,
      paramVal: val,
      paramLabel: `${val} ${preset.unit}`,
      outputVal1: null,
      outputLabel1: isAr ? 'المخرج الفيزيائي الأول' : 'Primary Physics Output',
      outputVal2: null,
      outputLabel2: isAr ? 'المخرج الفيزيائي الثاني' : 'Secondary Physics Output',
      status: 'Queued',
    }));
    setDesignPoints(initialPoints);

    try {
      const numOrUndef = (raw: string | undefined): number | undefined => {
        if (!raw || raw.trim() === '') return undefined;
        const parsed = Number(raw);
        return Number.isFinite(parsed) ? parsed : undefined;
      };
      const basePayload: Record<string, unknown> = {
        simulation_type: simulationType,
        execution_mode: 'celery',
        sweep_parameter: sweepParam,
        values,
      };
      const wx = numOrUndef(simulationInputs?.widthX);
      const hy = numOrUndef(simulationInputs?.heightY);
      const dz = numOrUndef(simulationInputs?.depthZ);
      const ms = numOrUndef(simulationInputs?.meshSize);
      const vel = numOrUndef(simulationInputs?.velocity);
      const press = numOrUndef(simulationInputs?.pressure);
      const temp = numOrUndef(simulationInputs?.temperature);
      const kCond = numOrUndef(simulationInputs?.thermalConductivity);
      const youngs = numOrUndef(simulationInputs?.youngModulus);
      const nu = numOrUndef(simulationInputs?.poissonRatio);
      const density = numOrUndef(simulationInputs?.fluidDensity ?? simulationInputs?.density);
      const visc = numOrUndef(simulationInputs?.dynamicViscosity);
      const hFlux = numOrUndef(simulationInputs?.heatFlux);
      const pCores = numOrUndef(simulationInputs?.parallelCores);
      const infLayers = numOrUndef(simulationInputs?.inflationLayers);
      const firstLayerH = numOrUndef(simulationInputs?.firstLayerHeight);
      const growthR = numOrUndef(simulationInputs?.growthRate);
      const tStep = numOrUndef(simulationInputs?.timeStep);
      const tEnd = numOrUndef(simulationInputs?.endTime);
      const gravY = numOrUndef(simulationInputs?.gravityY);
      const currDens = numOrUndef(simulationInputs?.currentDensity);
      const relPerm = numOrUndef(simulationInputs?.relativePermeability);
      const relEps = numOrUndef(simulationInputs?.relativePermittivity);
      const elecCond = numOrUndef(simulationInputs?.electricalConductivity);
      const thermExp = numOrUndef(simulationInputs?.thermalExpansion);

      if (wx !== undefined) basePayload.width_x = wx;
      if (hy !== undefined) basePayload.height_y = hy;
      if (dz !== undefined) basePayload.depth_z = dz;
      if (ms !== undefined) basePayload.mesh_size = ms;
      if (vel !== undefined) basePayload.velocity = vel;
      if (press !== undefined) basePayload.pressure = press;
      if (temp !== undefined) {
        basePayload.temperature = temp;
        basePayload.temperature_unit = simulationInputs?.temperatureUnit || 'K';
      }
      if (kCond !== undefined) basePayload.thermal_conductivity_k = kCond;
      if (youngs !== undefined) basePayload.young_modulus = youngs;
      if (nu !== undefined) basePayload.poisson_ratio = nu;
      if (density !== undefined) basePayload.density = density;
      if (visc !== undefined) basePayload.dynamic_viscosity = visc;
      if (hFlux !== undefined) basePayload.heat_flux = hFlux;
      if (simulationInputs?.turbulenceModel) basePayload.turbulence_model = simulationInputs.turbulenceModel;
      if (pCores !== undefined && pCores >= 1) basePayload.parallel_cores = Math.round(pCores);
      if (simulationInputs?.elementOrder !== undefined) basePayload.element_order = Number(simulationInputs.elementOrder);
      if (infLayers !== undefined) basePayload.inflation_layers = Math.round(infLayers);
      if (firstLayerH !== undefined) basePayload.first_layer_height = firstLayerH;
      if (growthR !== undefined) basePayload.growth_rate = growthR;
      if (simulationInputs?.timeMode) basePayload.time_mode = simulationInputs.timeMode;
      if (tStep !== undefined) basePayload.time_step = tStep;
      if (tEnd !== undefined) basePayload.end_time = tEnd;
      if (simulationInputs?.gravityEnabled !== undefined) basePayload.gravity_enabled = simulationInputs.gravityEnabled;
      if (gravY !== undefined) basePayload.gravity_y = gravY;
      if (simulationInputs?.emSubmode) basePayload.em_submode = simulationInputs.emSubmode;
      if (currDens !== undefined) basePayload.current_density = currDens;
      if (relPerm !== undefined) basePayload.relative_permeability = relPerm;
      if (relEps !== undefined) basePayload.relative_permittivity = relEps;
      if (elecCond !== undefined) basePayload.electric_conductivity = elecCond;
      if (thermExp !== undefined) basePayload.thermal_expansion_coeff = thermExp;
      if (simulationInputs?.nonlinear !== undefined) basePayload.nonlinear = Boolean(simulationInputs.nonlinear);
      if (simulationInputs?.contactType) basePayload.contact_type = simulationInputs.contactType;
      if (simulationInputs?.materialModel) basePayload.material_model = simulationInputs.materialModel;
      const syMpa = numOrUndef(simulationInputs?.yieldStressMpa);
      const etMpa = numOrUndef(simulationInputs?.tangentModulusMpa);
      const c10Mpa = numOrUndef(simulationInputs?.hyperC10Mpa);
      const d1Val = numOrUndef(simulationInputs?.hyperD1);
      const muFric = numOrUndef(simulationInputs?.frictionCoeff);
      const mrfRpm = numOrUndef(simulationInputs?.mrfOmegaRpm);
      const mrfRad = numOrUndef(simulationInputs?.mrfRadius);
      if (syMpa !== undefined && syMpa > 0) basePayload.yield_stress_pa = syMpa * 1e6;
      if (etMpa !== undefined && etMpa > 0) basePayload.tangent_modulus_pa = etMpa * 1e6;
      if (c10Mpa !== undefined && c10Mpa > 0) basePayload.hyper_c10_pa = c10Mpa * 1e6;
      if (d1Val !== undefined && d1Val >= 0) basePayload.hyper_d1_inv_pa = d1Val;
      if (muFric !== undefined && muFric >= 0) basePayload.friction_coeff = muFric;
      if (simulationInputs?.mrfEnabled && mrfRpm !== undefined && mrfRpm !== 0) {
        basePayload.mrf_enabled = true;
        basePayload.mrf_omega_rad_s = mrfRpm * ((2 * Math.PI) / 60);
        basePayload.mrf_axis = simulationInputs.mrfAxis || 'z';
        if (mrfRad !== undefined && mrfRad > 0) basePayload.mrf_radius = mrfRad;
      }

      if (uploadedCadStl) {
        basePayload.cad_file_b64 = uploadedCadStl.base64;
        basePayload.cad_stl_b64 = uploadedCadStl.base64;
        basePayload.cad_filename = uploadedCadStl.name;
      }
      if (viewportBoundaryMarkers && viewportBoundaryMarkers.length > 0) {
        basePayload.boundary_markers = viewportBoundaryMarkers;
      }
      if (currentProject?.boundaryConditions && currentProject.boundaryConditions.length > 0) {
        basePayload.boundary_patches = currentProject.boundaryConditions.map((bc) => ({
          name: bc.name,
          type: bc.type,
          value: bc.value,
          unit: bc.unit,
          patchName: bc.patchName,
          markerId: bc.markerId,
        }));
      }

      const response = await fetch('/api/parametric-sweep', {
        method: 'POST',
        headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(basePayload),
      });

      const payload = await response.json();
      if (!response.ok || !Array.isArray(payload?.runs)) {
        throw new Error(
          payload?.error ||
            payload?.message ||
            (isAr
              ? `فشل إرسال دراسة المسح إلى عنقود الحوسبة — HTTP ${response.status}`
              : `Failed to dispatch parametric sweep to compute cluster — HTTP ${response.status}`),
        );
      }

      const runs: { value: number; task_id: string; status: string }[] = payload.runs;
      setDesignPoints((prev) =>
        prev.map((dp, idx) => ({
          ...dp,
          taskId: runs[idx]?.task_id,
          status: 'Queued',
        })),
      );

      // Poll real Celery/Docker tasks until every DP completes or fails
      const pending = new Set(runs.map((r) => r.task_id));
      const startedAt = Date.now();
      const timeoutMs = 180_000;
      const completedRecords = new Map<
        string,
        {
          paramVal: number;
          extracted: ReturnType<typeof extractPointOutputs>;
          durationSec: number;
        }
      >();

      while (pending.size > 0 && Date.now() - startedAt < timeoutMs) {
        await new Promise((resolve) => setTimeout(resolve, 1200));

        await Promise.all(
          Array.from(pending).map(async (taskId) => {
            try {
              const jobRes = await fetch(`/api/jobs/${encodeURIComponent(taskId)}`, {
                headers: withEnterpriseAuthHeaders(),
              });
              if (!jobRes.ok) return;
              const job = await jobRes.json();
              const jobStatus = String(job.status || '').toUpperCase();

              if (jobStatus === 'RUNNING') {
                setDesignPoints((prev) =>
                  prev.map((dp) => (dp.taskId === taskId ? { ...dp, status: 'Running' } : dp)),
                );
              } else if (jobStatus === 'COMPLETED') {
                pending.delete(taskId);
                const extracted = extractPointOutputs(simulationType, job.result, isAr);
                const runEntry = runs.find((r) => r.task_id === taskId);
                completedRecords.set(taskId, {
                  paramVal: runEntry?.value ?? 0,
                  extracted,
                  durationSec: Number(((Date.now() - startedAt) / 1000).toFixed(1)),
                });
                setDesignPoints((prev) =>
                  prev.map((dp) =>
                    dp.taskId === taskId
                      ? {
                          ...dp,
                          outputVal1: extracted.out1,
                          outputLabel1: extracted.label1,
                          outputVal2: extracted.out2,
                          outputLabel2: extracted.label2,
                          solverUsed: extracted.solver,
                          status: 'Converged',
                        }
                      : dp,
                  ),
                );
              } else if (jobStatus === 'FAILED' || jobStatus === 'CANCELLED') {
                pending.delete(taskId);
                setDesignPoints((prev) =>
                  prev.map((dp) =>
                    dp.taskId === taskId
                      ? {
                          ...dp,
                          status: 'Failed',
                          error: String(
                            job.error ||
                              (isAr ? 'فشل التنفيذ داخل حاوية المحاكي' : 'Solver execution failed on worker node'),
                          ),
                        }
                      : dp,
                  ),
                );
              }
            } catch {
              // Retry on next poll tick
            }
          }),
        );
      }

      if (completedRecords.size > 0 && onSweepComplete && !readOnly) {
        const orderedRuns = runs
          .map((r, idx) => ({ taskId: r.task_id, idx, record: completedRecords.get(r.task_id) }))
          .filter((item): item is { taskId: string; idx: number; record: NonNullable<typeof item.record> } => Boolean(item.record));
        const baselineVal = orderedRuns[0]?.record.extracted.out1 ?? 0;
        const casesMatrix: CaseStudyItem[] = orderedRuns.map(({ idx, record }) => {
          const outVal = record.extracted.out1 ?? 0;
          const diffPct =
            idx === 0 || Math.abs(baselineVal) < 1e-12
              ? 0
              : Number((((outVal - baselineVal) / Math.abs(baselineVal)) * 100).toFixed(2));
          return {
            caseId: `DP-${idx + 1}`,
            name: `${preset.labelEn}: ${record.paramVal} ${preset.unit}`,
            nameAr: `${preset.labelAr}: ${record.paramVal} ${preset.unit}`,
            studyVariable: `${sweepParam} = ${record.paramVal} ${preset.unit}`,
            purpose:
              idx === 0
                ? isAr
                  ? 'نقطة التصميم المرجعية (Baseline DP)'
                  : 'Baseline Design Point'
                : isAr
                  ? 'دراسة حساسية المسح البارامتري'
                  : 'Parametric Sensitivity Point',
            meshElements: record.extracted.cells,
            meshNodes: record.extracted.nodes,
            solverEngine: record.extracted.solver,
            keyOutputName: record.extracted.label1,
            keyOutputValue: outVal,
            keyOutputUnit: '',
            discrepancyPercent: diffPct,
            runDurationSec: record.durationSec,
            status: idx === 0 ? 'Baseline' : 'Converged',
          };
        });
        onSweepComplete(casesMatrix);
      }

      if (pending.size > 0) {
        setSweepError(
          isAr
            ? 'انتهت مهلة انتظار بعض نقاط التصميم بينما ما زال التنفيذ مستمراً في Celery.'
            : 'Polling timed out for some design points while execution continues on the cluster.',
        );
      }
    } catch (err: any) {
      setSweepError(
        err?.message ||
          (isAr
            ? 'تعذر الاتصال بعنقود الحوسبة لتنفيذ المسح.'
            : 'Unable to reach the compute cluster gateway to execute the sweep.'),
      );
      setDesignPoints((prev) =>
        prev.map((dp) => (dp.status === 'Queued' || dp.status === 'Running' ? { ...dp, status: 'Failed' } : dp)),
      );
    } finally {
      setIsSweeping(false);
    }
  };

  const handleExportCSV = () => {
    if (designPoints.length === 0) return;
    const headers = [
      'Design Point',
      'Task ID',
      `${presetLabel} (${preset.unit})`,
      designPoints[0].outputLabel1,
      designPoints[0].outputLabel2,
      'Solver',
      'Status',
    ].join(',');
    const rows = designPoints.map((dp) =>
      [
        dp.dpId,
        dp.taskId || '',
        dp.paramVal,
        dp.outputVal1 ?? '',
        dp.outputVal2 ?? '',
        dp.solverUsed || '',
        dp.status,
      ].join(','),
    );
    const csvContent = 'data:text/csv;charset=utf-8,' + [headers, ...rows].join('\n');
    const encodedUri = encodeURI(csvContent);
    const link = document.createElement('a');
    link.setAttribute('href', encodedUri);
    link.setAttribute('download', `parametric_sweep_${sweepParam}_${Date.now()}.csv`);
    document.body.appendChild(link);
    link.click();
    link.remove();
  };

  const validPoints = designPoints.filter((d) => typeof d.outputVal1 === 'number' && Number.isFinite(d.outputVal1));
  const maxChartOut = validPoints.length > 0 ? Math.max(...validPoints.map((d) => Math.abs(d.outputVal1 ?? 0)), 1e-9) : 1;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/90">
      <div
        dir={isAr ? 'rtl' : 'ltr'}
        className="bg-slate-900 border border-slate-800 rounded-3xl max-w-5xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="px-6 py-5 border-b border-slate-800 flex items-center justify-between bg-slate-900/90 gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-2xl bg-indigo-500/10 border border-indigo-500/20 text-indigo-400 flex items-center justify-center shadow-lg shadow-indigo-950/50">
              <Sliders className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-lg sm:text-xl font-bold text-slate-100">
                  {isAr ? 'أداة المسح البارامتري الحقيقي (Parametric Sweep)' : 'Parametric Design Sweep'}
                </h2>
                <span className="px-2 py-0.5 rounded text-[10px] font-bold font-mono bg-emerald-500/20 text-emerald-300 border border-emerald-500/30">
                  Live Celery Cluster
                </span>
                {readOnly && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold font-mono bg-amber-500/15 text-amber-300 border border-amber-500/30">
                    <Lock className="w-3 h-3" />
                    {isAr ? 'قراءة فقط' : 'Read-Only'}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                {isAr
                  ? 'إرسال كل نقطة تصميم (DP) كوظيفة فعلية مستقلة إلى حاويات OpenFOAM / CalculiX / ElmerFEM واستخراج الاستجابة الحقيقية'
                  : 'Dispatch each Design Point (DP) as an independent solver run across OpenFOAM, CalculiX, and ElmerFEM workers.'}
              </p>
            </div>
          </div>

          <button
            onClick={onClose}
            className="w-9 h-9 rounded-xl bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-white flex items-center justify-center transition-colors shrink-0"
            title={isAr ? 'إغلاق' : 'Close'}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Setup Toolbar */}
        <div className="p-6 bg-slate-950/60 border-b border-slate-800/80 space-y-4 text-xs">
          {readOnly && (
            <div className="p-2.5 rounded-xl bg-amber-950/35 border border-amber-500/35 text-amber-200 flex items-center gap-2 text-xs">
              <Lock className="w-4 h-4 text-amber-400 shrink-0" />
              <span>
                {isAr
                  ? 'وضع القراءة فقط (Viewer): يمكنك مراجعة النتائج وتصدير CSV ولكن تشغيل مسح بارامتري جديد متاح للمهندسين والمسؤولين فقط.'
                  : 'Read-Only Mode (Viewer): You can inspect design points and export CSV, but launching parametric sweeps requires Engineer or Admin access.'}
              </span>
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
            <div className="sm:col-span-2 space-y-1">
              <label className="text-[11px] text-slate-400 font-semibold block">
                {isAr ? 'المتغير الفيزيائي المستقل (Sweep Parameter):' : 'Independent Sweep Parameter:'}
              </label>
              <select
                value={sweepParam}
                disabled={readOnly || isSweeping}
                onChange={(e) => handleParamChange(e.target.value as BackendSweepParam)}
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-200 text-xs focus:outline-none focus:border-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {Object.entries(SWEEP_PRESETS).map(([key, item]) => (
                  <option key={key} value={key}>
                    {isAr ? item.labelAr : item.labelEn} ({item.unit})
                  </option>
                ))}
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-slate-400 font-semibold block">
                {isAr ? 'محرك الفيزياء:' : 'Physics Regime:'}
              </label>
              <select
                value={simulationType}
                disabled={readOnly || isSweeping}
                onChange={(e) => setSimulationType(e.target.value as SimulationType)}
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-sky-400 text-xs focus:outline-none disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <option value="CFD_Incompressible">CFD_Incompressible</option>
                <option value="CFD_Compressible">CFD_Compressible</option>
                <option value="CHT_Coupled">CHT_Coupled</option>
                <option value="Multiphase_VOF">Multiphase_VOF</option>
                <option value="Thermal_Steady">Thermal_Steady</option>
                <option value="Thermal_Transient">Thermal_Transient</option>
                <option value="Thermal_Structural">Thermal_Structural</option>
                <option value="Structural_Static">Structural_Static</option>
                <option value="Structural_Dynamic">Structural_Dynamic</option>
                <option value="Structural_Buckling">Structural_Buckling</option>
                <option value="Electromagnetic">Electromagnetic</option>
                <option value="Acoustics">Acoustics</option>
              </select>
            </div>

            <div className="space-y-1">
              <label className="text-[11px] text-slate-400 font-semibold block">
                {isAr ? 'عدد نقاط التصميم (2-12):' : 'Design Points (2–12):'}
              </label>
              <input
                type="number"
                min={2}
                max={12}
                value={steps}
                disabled={readOnly || isSweeping}
                onChange={(e) => setSteps(Number(e.target.value))}
                className="w-full px-3 py-2 rounded-xl bg-slate-900 border border-slate-700 font-mono text-white text-xs focus:outline-none disabled:opacity-50 disabled:cursor-not-allowed"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
            <div className="flex items-center gap-3">
              <div className="space-y-1">
                <span className="text-[11px] text-slate-400 block">
                  {isAr ? `الحد الأدنى (${preset.unit}):` : `Minimum (${preset.unit}):`}
                </span>
                <input
                  type="number"
                  step="any"
                  value={minVal}
                  disabled={readOnly || isSweeping}
                  onChange={(e) => setMinVal(Number(e.target.value))}
                  className="w-28 px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-xs text-white disabled:opacity-50 disabled:cursor-not-allowed"
                />
              </div>

              <span className="text-slate-500 font-bold self-end pb-2">
                {isAr ? '← إلى →' : 'to'}
              </span>

              <div className="space-y-1">
                <span className="text-[11px] text-slate-400 block">
                  {isAr ? `الحد الأقصى (${preset.unit}):` : `Maximum (${preset.unit}):`}
                </span>
                <input
                  type="number"
                  step="any"
                  value={maxVal}
                  disabled={readOnly || isSweeping}
                  onChange={(e) => setMaxVal(Number(e.target.value))}
                  className="w-28 px-3 py-1.5 rounded-lg bg-slate-900 border border-slate-700 font-mono text-xs text-white disabled:opacity-50 disabled:cursor-not-allowed"
                />
              </div>
            </div>

            <button
              type="button"
              disabled={readOnly || isSweeping}
              title={readOnly ? (isAr ? 'وضع المشاهد لا يسمح بتشغيل المسح' : 'Viewer role cannot execute parametric sweeps') : undefined}
              onClick={handleRunParametricSweep}
              className="px-6 py-2.5 rounded-xl bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 text-white font-bold text-xs shadow-lg shadow-indigo-950/50 flex items-center gap-2 transition-all active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isSweeping ? <Loader2 className="w-4 h-4 animate-spin text-sky-200" /> : <Play className="w-4 h-4 fill-current" />}
              <span>
                {readOnly
                  ? isAr
                    ? 'قراءة فقط (Viewer)'
                    : 'Read-Only (Viewer)'
                  : isSweeping
                    ? isAr
                      ? 'جاري التنفيذ عبر عنقود الحوسبة...'
                      : 'Running on Compute Cluster...'
                    : isAr
                      ? 'تشغيل المسح البارامتري'
                      : 'Run Parametric Sweep'}
              </span>
            </button>
          </div>

          {sweepError && (
            <div className="p-3 rounded-xl bg-rose-950/50 border border-rose-500/40 text-rose-200 flex items-center gap-2 text-xs">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{sweepError}</span>
            </div>
          )}
        </div>

        {/* Results & Design Points Table */}
        <div className="p-6 overflow-y-auto space-y-5 flex-1 text-xs">
          {designPoints.length === 0 ? (
            <div className="text-center py-12 text-slate-400 space-y-3">
              <BarChart3 className="w-12 h-12 text-slate-600 mx-auto" />
              <p className="text-sm font-semibold text-slate-300">
                {isAr ? 'لم يتم تشغيل أي مسح بارامتري بعد' : 'No parametric sweep executed yet'}
              </p>
              <p className="text-xs text-slate-500">
                {isAr
                  ? 'اختر المتغير ونطاق القيم واضغط "تشغيل المسح البارامتري" لإرسال الوظائف إلى عنقود الحوسبة.'
                  : 'Select a sweep parameter and value range, then click "Run Parametric Sweep" to dispatch jobs to the compute cluster.'}
              </p>
            </div>
          ) : (
            <div className="space-y-4">
              <div className="flex items-center justify-between gap-3 flex-wrap">
                <span className="font-bold text-slate-200 text-xs flex items-center gap-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-400" />
                  {isAr
                    ? 'مصفوفة نقاط التصميم الحقيقية (Design Points Matrix):'
                    : 'Design Points Response Matrix:'}
                </span>

                <button
                  type="button"
                  onClick={handleExportCSV}
                  className="px-3 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-sky-400 border border-slate-700 text-xs font-semibold flex items-center gap-1.5 transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>{isAr ? 'تصدير النتائج (CSV)' : 'Export CSV'}</span>
                </button>
              </div>

              {abSummary && abSummary.converged.length >= 2 && (
                <div className="rounded-2xl border border-emerald-500/30 bg-gradient-to-r from-slate-950 via-slate-900 to-emerald-950/30 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-2">
                      <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/40 bg-emerald-500/15 text-emerald-300">
                        <ArrowRightLeft className="h-4 w-4" />
                      </div>
                      <div>
                        <div className="text-xs font-bold text-white">
                          {isAr ? 'مقارن التصاميم الصناعي (A/B) واختيار الفائز' : 'Industrial A/B Design Comparator & Winner Selector'}
                        </div>
                        <div className="text-[11px] text-slate-400">
                          {isAr
                            ? 'مقارنة نسبية حقيقية (% Δ) مقابل التصميم الأساسي بناءً على مخرجات المحرك الفعلية'
                            : 'Live relative improvement (% Δ) against Baseline A from actual solver outputs'}
                        </div>
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2 text-xs">
                      <label className="flex items-center gap-1.5 text-slate-300">
                        <span className="text-[11px] text-slate-400">{isAr ? 'الأساس (A):' : 'Baseline A:'}</span>
                        <select
                          value={abSummary.baseline.dpId}
                          onChange={(e) => setBaselineDpId(e.target.value)}
                          className="rounded-lg border border-slate-700 bg-slate-900 px-2 py-1 text-xs font-mono text-white"
                        >
                          {abSummary.converged.map((dp) => (
                            <option key={dp.dpId} value={dp.dpId}>
                              {dp.dpId} ({dp.paramLabel})
                            </option>
                          ))}
                        </select>
                      </label>

                      <div className="inline-flex rounded-lg border border-slate-700 bg-slate-900 p-0.5 text-[11px]">
                        <button
                          type="button"
                          onClick={() => setOptimizeGoal('min')}
                          className={`rounded-md px-2.5 py-1 font-semibold transition ${
                            optimizeGoal === 'min' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                          }`}
                        >
                          {isAr ? 'الأقل أفضل (Min)' : 'Minimize'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setOptimizeGoal('max')}
                          className={`rounded-md px-2.5 py-1 font-semibold transition ${
                            optimizeGoal === 'max' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-white'
                          }`}
                        >
                          {isAr ? 'الأعلى أفضل (Max)' : 'Maximize'}
                        </button>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-col justify-between gap-3 rounded-xl border border-emerald-500/30 bg-slate-950/75 px-4 py-3 sm:flex-row sm:items-center">
                    <div className="flex items-center gap-3">
                      <Trophy className="h-5 w-5 shrink-0 text-amber-400" />
                      <div className="text-xs">
                        <div className="flex flex-wrap items-center gap-2 font-bold text-white">
                          <span>
                            {isAr ? 'التصميم الفائز (B):' : 'Winning Design (B):'} {abSummary.winner.dpId}
                          </span>
                          <span className="rounded bg-amber-500/20 px-2 py-0.5 font-mono text-amber-300">
                            {abSummary.winner.paramLabel}
                          </span>
                        </div>
                        <div className="mt-1 flex flex-wrap items-center gap-3 font-mono text-[11px] text-slate-300">
                          <span>
                            {designPoints[0]?.outputLabel1}: <strong className="text-sky-300">{abSummary.winner.outputVal1}</strong>
                            {abSummary.winnerDelta1Pct !== null && (
                              <span className="ms-1 text-emerald-400">
                                ({abSummary.winnerDelta1Pct >= 0 ? '+' : ''}{abSummary.winnerDelta1Pct.toFixed(1)}% vs {abSummary.baseline.dpId})
                              </span>
                            )}
                          </span>
                          {abSummary.winner.outputVal2 !== null && (
                            <span>
                              {designPoints[0]?.outputLabel2}: <strong className="text-emerald-300">{abSummary.winner.outputVal2}</strong>
                              {abSummary.winnerDelta2Pct !== null && (
                                <span className="ms-1 text-slate-400">
                                  ({abSummary.winnerDelta2Pct >= 0 ? '+' : ''}{abSummary.winnerDelta2Pct.toFixed(1)}%)
                                </span>
                              )}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {!readOnly && onApplyWinnerParam && (
                      <button
                        type="button"
                        onClick={() => onApplyWinnerParam(sweepParam, abSummary.winner.paramVal, abSummary.winner.dpId)}
                        className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500"
                      >
                        <Check className="h-3.5 w-3.5" />
                        <span>{isAr ? 'اعتماد التصميم الفائز في المشروع' : 'Apply Winner to Project'}</span>
                      </button>
                    )}
                  </div>
                </div>
              )}

              <div className="overflow-x-auto rounded-2xl border border-slate-800 shadow-md">
                <table className={`w-full text-xs ${isAr ? 'text-right' : 'text-left'}`}>
                  <thead>
                    <tr className="bg-slate-950 text-slate-400 border-b border-slate-800 font-mono">
                      <th className="py-2.5 px-3">DP</th>
                      <th className="py-2.5 px-3">{presetLabel}</th>
                      <th className="py-2.5 px-3 text-sky-300">{designPoints[0]?.outputLabel1}</th>
                      <th className="py-2.5 px-3 text-emerald-300">{designPoints[0]?.outputLabel2}</th>
                      <th className="py-2.5 px-3">{isAr ? 'المحرك' : 'Solver'}</th>
                      <th className="py-2.5 px-3">{isAr ? 'الحالة' : 'Status'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80 bg-slate-950/60 font-mono">
                    {designPoints.map((dp) => (
                      <tr key={dp.dpId} className="hover:bg-slate-900/60">
                        <td className="py-2.5 px-3 font-bold text-slate-200">
                          <div>{dp.dpId}</div>
                          {dp.taskId && (
                            <div className="text-[9px] text-slate-500">{dp.taskId.slice(0, 8)}</div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-amber-400 font-bold">{dp.paramLabel}</td>
                        <td className="py-2.5 px-3 text-sky-400 font-bold">
                          <div className="flex items-center gap-1.5">
                            <span>{dp.outputVal1 !== null ? dp.outputVal1 : '—'}</span>
                            {abSummary && dp.dpId === abSummary.winner.dpId && abSummary.converged.length >= 2 && (
                              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[9px] text-amber-300 border border-amber-500/40">
                                {isAr ? 'الأفضل' : 'BEST'}
                              </span>
                            )}
                          </div>
                          {abSummary && dp.dpId !== abSummary.baseline.dpId && abSummary.calcPct(dp.outputVal1, abSummary.baseline.outputVal1) !== null && (
                            <div className="text-[10px] font-normal text-slate-400">
                              Δ {(abSummary.calcPct(dp.outputVal1, abSummary.baseline.outputVal1) as number) >= 0 ? '+' : ''}
                              {(abSummary.calcPct(dp.outputVal1, abSummary.baseline.outputVal1) as number).toFixed(1)}%
                            </div>
                          )}
                        </td>
                        <td className="py-2.5 px-3 text-emerald-400 font-bold">
                          {dp.outputVal2 !== null ? dp.outputVal2 : '—'}
                        </td>
                        <td className="py-2.5 px-3 text-slate-300 text-[10px]">
                          {dp.solverUsed || '—'}
                        </td>
                        <td className="py-2.5 px-3">
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-bold ${
                              dp.status === 'Converged'
                                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                                : dp.status === 'Running'
                                ? 'bg-sky-500/20 text-sky-300 border border-sky-500/30'
                                : dp.status === 'Failed'
                                ? 'bg-rose-500/20 text-rose-300 border border-rose-500/30'
                                : 'bg-slate-800 text-slate-300'
                            }`}
                          >
                            {dp.status}
                          </span>
                          {dp.error && (
                            <div className="text-[9px] text-rose-400 mt-0.5 max-w-[160px] truncate" title={dp.error}>
                              {dp.error}
                            </div>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {validPoints.length > 0 && (
                <div className="p-4 rounded-2xl bg-slate-950 border border-slate-800 space-y-2">
                  <span className="text-[11px] font-semibold text-slate-400 block">
                    {isAr
                      ? `منحنى الاستجابة المستخرج من المحرك (${designPoints[0]?.outputLabel1}):`
                      : `Solver Response Curve (${designPoints[0]?.outputLabel1}):`}
                  </span>
                  <div className="h-28 w-full bg-slate-900 rounded-xl border border-slate-800/80 p-3 flex items-end justify-between gap-2">
                    {designPoints.map((dp, i) => {
                      const val = dp.outputVal1;
                      const heightPct =
                        val !== null ? Math.max(10, (Math.abs(val) / maxChartOut) * 100) : 6;
                      return (
                        <div key={i} className="flex-1 flex flex-col items-center gap-1 h-full justify-end group">
                          <span className="text-[9px] font-mono text-sky-400 opacity-0 group-hover:opacity-100 transition-opacity">
                            {val !== null ? val : '—'}
                          </span>
                          <div
                            className={`w-full rounded-t transition-all ${
                              val !== null
                                ? 'bg-gradient-to-t from-indigo-600 to-sky-400'
                                : 'bg-slate-800'
                            }`}
                            style={{ height: `${heightPct}%` }}
                          />
                          <span className="text-[9px] font-mono text-slate-500">{dp.paramVal}</span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
