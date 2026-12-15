import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowUpDown,
  CheckCircle2,
  Compass,
  Cpu,
  Flame,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Target,
  Trash2,
  Wind,
} from 'lucide-react';
import { ThesisProject } from '../types/thesis';
import {
  DesignVariableInput,
  OptimizationAlgorithm,
  OptimizationConstraintInput,
  OptimizationHealthCapabilities,
  OptimizationMode,
  OptimizationObjectiveInput,
  OptimizationStudySummary,
  OptimizationTrialRecord,
  createOptimizationStudy,
  deleteOptimizationStudy,
  fetchOptimizationCapabilities,
  fetchOptimizationStudies,
  fetchOptimizationStudyDetail,
  launchAdjointOptimization,
  verifyBestOptimizationTrial,
} from '../utils/optimizationApi';
import { SurrogateModelSummary, fetchSurrogateModels } from '../utils/surrogateApi';

interface OptimizationTabProps {
  project: ThesisProject | null;
  readOnly?: boolean;
  onApplyDesignParameters?: (params: Record<string, number>) => void;
  onNotify?: (msg: string, durationMs?: number) => void;
}

function fmtNum(val: number | string | undefined | null): string {
  if (val === undefined || val === null || typeof val === 'string') return val ? String(val) : '—';
  if (!Number.isFinite(val)) return '—';
  const a = Math.abs(val);
  if (a === 0) return '0';
  if (a >= 1e4 || a < 1e-3) return val.toExponential(3);
  return val.toLocaleString(undefined, { maximumFractionDigits: 4 });
}

export const OptimizationTab: React.FC<OptimizationTabProps> = ({
  project,
  readOnly = false,
  onApplyDesignParameters,
  onNotify,
}) => {
  const [studies, setStudies] = useState<OptimizationStudySummary[]>([]);
  const [selectedStudy, setSelectedStudy] = useState<OptimizationStudySummary | null>(null);
  const [surrogates, setSurrogates] = useState<SurrogateModelSummary[]>([]);
  const [capabilities, setCapabilities] = useState<OptimizationHealthCapabilities>({
    adjoint_optimisation_ready: false,
    optuna_available: false,
  });
  const [loading, setLoading] = useState<boolean>(true);
  const [submitting, setSubmitting] = useState<boolean>(false);
  const [verifyingTrialId, setVerifyingTrialId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  // Study builder state
  const [mode, setMode] = useState<OptimizationMode>('surrogate_guided');
  const [studyName, setStudyName] = useState<string>('');
  const [algorithm, setAlgorithm] = useState<'gp_ei' | 'gp_ucb' | 'parego_pareto' | 'optuna_tpe'>('gp_ei');
  const [surrogateId, setSurrogateId] = useState<string>('');
  const [maxTrials, setMaxTrials] = useState<number>(16);
  const [variables, setVariables] = useState<DesignVariableInput[]>([
    { name: 'inlet_velocity', min: 0.5, max: 4.0, unit: 'm/s' },
    { name: 'hydraulic_diameter', min: 0.02, max: 0.1, unit: 'm' },
  ]);
  const [objectives, setObjectives] = useState<OptimizationObjectiveInput[]>([
    { metric: 'pressure_drop', direction: 'minimize', weight: 1.0 },
  ]);
  const [constraints, setConstraints] = useState<OptimizationConstraintInput[]>([]);

  // Adjoint configuration state
  const [adjObjective, setAdjObjective] = useState<'PtLoss' | 'drag'>('PtLoss');
  const [adjManagerMode, setAdjManagerMode] = useState<'singleRun' | 'steadyOptimisation'>('singleRun');
  const [adjLength, setAdjLength] = useState<number>(1.0);
  const [adjHeight, setAdjHeight] = useState<number>(0.3);
  const [adjVelocity, setAdjVelocity] = useState<number>(0.5);
  const [adjPrimalIters, setAdjPrimalIters] = useState<number>(120);
  const [adjAdjointIters, setAdjAdjointIters] = useState<number>(120);
  const [adjCycles, setAdjCycles] = useState<number>(3);

  // Visualization & table state
  const [hoveredTrialId, setHoveredTrialId] = useState<string | null>(null);
  const [sortBy, setSortBy] = useState<'trial' | 'objective' | 'feasible'>('trial');
  const [sortAsc, setSortAsc] = useState<boolean>(true);
  const [confirmDeleteStudyId, setConfirmDeleteStudyId] = useState<string | null>(null);

  const loadAll = useCallback(async () => {
    setLoading(true);
    setErrorMsg(null);
    try {
      const [studyList, modelList, caps] = await Promise.all([
        fetchOptimizationStudies(),
        fetchSurrogateModels().catch(() => [] as SurrogateModelSummary[]),
        fetchOptimizationCapabilities(),
      ]);
      setStudies(studyList);
      setSurrogates(modelList);
      setCapabilities(caps);

      if (modelList.length > 0 && !surrogateId) {
        const first = modelList[0];
        setSurrogateId(first.id);
      }
      if (studyList.length > 0) {
        const currentId = selectedStudy?.id;
        const targetId = studyList.some((s) => s.id === currentId) ? currentId! : studyList[0].id;
        const detail = await fetchOptimizationStudyDetail(targetId);
        setSelectedStudy(detail);
      } else {
        setSelectedStudy(null);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to reach Optimization Engine API');
    } finally {
      setLoading(false);
    }
  }, [selectedStudy?.id, surrogateId]);

  useEffect(() => {
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll active RUNNING/QUEUED study automatically
  useEffect(() => {
    if (!selectedStudy || (selectedStudy.status !== 'RUNNING' && selectedStudy.status !== 'QUEUED')) {
      return;
    }
    const timer = window.setInterval(() => {
      void fetchOptimizationStudyDetail(selectedStudy.id)
        .then((detail) => {
          setSelectedStudy(detail);
          if (detail.status === 'COMPLETED' || detail.status === 'FAILED' || detail.status === 'CANCELLED') {
            void fetchOptimizationStudies().then(setStudies).catch(() => {});
          }
        })
        .catch(() => {});
    }, 2500);
    return () => window.clearInterval(timer);
  }, [selectedStudy?.id, selectedStudy?.status]);

  // Sync design variables & objectives when switching surrogate model in surrogate_guided mode
  const handleSelectSurrogate = (modelId: string) => {
    setSurrogateId(modelId);
    const found = surrogates.find((m) => m.id === modelId);
    if (!found) return;
    const physVars = found.input_features
      .filter((f) => f.category !== 'mesh_quality' && f.max > f.min)
      .map((f) => ({
        name: f.name,
        min: Number(f.min.toPrecision(4)),
        max: Number(f.max.toPrecision(4)),
        unit: f.unit || '',
      }));
    if (physVars.length > 0) setVariables(physVars);
    const targets = found.target_metrics.slice(0, 2);
    if (targets.length > 0) {
      setObjectives(
        targets.map((t, idx) => ({
          metric: t.name,
          direction: idx === 1 && t.name.includes('nusselt') ? 'maximize' : 'minimize',
          weight: 1.0,
        })),
      );
      if (targets.length === 2) setAlgorithm('parego_pareto');
    }
  };

  const handleLaunchStudy = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setStatusBanner(null);
    setSubmitting(true);
    try {
      if (mode === 'adjoint_openfoam') {
        const cleanName = studyName.trim() || `OpenFOAM Adjoint (${adjObjective})`;
        const res = await launchAdjointOptimization({
          name: cleanName,
          project_id: project?.id ?? null,
          objective_type: adjObjective,
          manager_mode: adjManagerMode,
          domain_length: adjLength,
          domain_height: adjHeight,
          inlet_velocity: adjVelocity,
          n_primal_iters: adjPrimalIters,
          n_adjoint_iters: adjAdjointIters,
          n_design_cycles: adjCycles,
        });
        setStatusBanner(
          `Dispatched real OpenFOAM adjointOptimisationFoam job ${res.task_id.slice(0, 10)} (status: QUEUED).`,
        );
        onNotify?.('OpenFOAM adjointOptimisationFoam job queued', 3500);
        await loadAll();
        const detail = await fetchOptimizationStudyDetail(res.study.id);
        setSelectedStudy(detail);
        return;
      }

      if (mode === 'surrogate_guided' && !surrogateId) {
        setErrorMsg('Train or select a real Physics-AI Surrogate model first for Surrogate-Guided search.');
        return;
      }
      const cleanName =
        studyName.trim() ||
        `${project?.title || 'Workspace'} ${objectives.length === 2 ? 'Pareto' : 'Bayesian'} Optimization`;
      const res = await createOptimizationStudy({
        name: cleanName,
        mode,
        algorithm: objectives.length === 2 ? 'parego_pareto' : algorithm,
        surrogate_model_id: mode === 'surrogate_guided' ? surrogateId : null,
        project_id: project?.id ?? null,
        design_variables: variables,
        objectives,
        constraints,
        max_trials: maxTrials,
        base_payload: {
          simulation_type: project?.field || 'CFD_Incompressible',
          project_id: project?.id,
        },
      });
      setStudyName('');
      if (mode === 'surrogate_guided') {
        setStatusBanner(
          `Completed ${res.study.completed_trials} Surrogate-Guided Bayesian trials (${res.study.pareto_trial_ids.length} Pareto optimal). Verify winning design on Docker before final sign-off.`,
        );
      } else {
        setStatusBanner(
          `Queued real Bayesian Docker optimization study (${maxTrials} solver trials, task ${res.task_id?.slice(0, 10)}).`,
        );
      }
      onNotify?.(`Optimization study "${res.study.name}" ${mode === 'surrogate_guided' ? 'completed' : 'queued'}`, 3500);
      await loadAll();
      const detail = await fetchOptimizationStudyDetail(res.study.id);
      setSelectedStudy(detail);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to start optimization study');
    } finally {
      setSubmitting(false);
    }
  };

  const handleVerifyTrialOnDocker = async (trial: OptimizationTrialRecord) => {
    if (!selectedStudy) return;
    setVerifyingTrialId(trial.id);
    setErrorMsg(null);
    try {
      const res = await verifyBestOptimizationTrial(selectedStudy.id, {
        trial_id: trial.id,
        execution_mode: 'celery',
      });
      setStatusBanner(
        `Dispatched real Docker verification job ${res.task_id.slice(0, 10)} for Trial #${trial.trial_number}.`,
      );
      onNotify?.(`Docker verification dispatched for Trial #${trial.trial_number}`, 3500);
      const detail = await fetchOptimizationStudyDetail(selectedStudy.id);
      setSelectedStudy(detail);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to dispatch Docker verification');
    } finally {
      setVerifyingTrialId(null);
    }
  };

  const handleDeleteStudy = async (studyId: string) => {
    setErrorMsg(null);
    try {
      await deleteOptimizationStudy(studyId);
      setStatusBanner('Optimization study deleted from workspace.');
      if (selectedStudy?.id === studyId) setSelectedStudy(null);
      await loadAll();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete optimization study');
    }
  };

  const sortedTrials = useMemo(() => {
    const list = [...(selectedStudy?.trials || [])];
    const primaryMetric = selectedStudy?.objectives?.[0]?.metric || '';
    list.sort((a, b) => {
      let cmp = 0;
      if (sortBy === 'trial') {
        cmp = a.trial_number - b.trial_number;
      } else if (sortBy === 'feasible') {
        cmp = Number(b.feasible) - Number(a.feasible);
      } else {
        const va = Number(a.outputs?.[primaryMetric] ?? Number.POSITIVE_INFINITY);
        const vb = Number(b.outputs?.[primaryMetric] ?? Number.POSITIVE_INFINITY);
        cmp = va - vb;
      }
      return sortAsc ? cmp : -cmp;
    });
    return list;
  }, [selectedStudy, sortBy, sortAsc]);

  const toggleSort = (col: 'trial' | 'objective' | 'feasible') => {
    if (sortBy === col) setSortAsc((p) => !p);
    else {
      setSortBy(col);
      setSortAsc(true);
    }
  };

  const hoveredTrial = useMemo(
    () => (selectedStudy?.trials || []).find((t) => t.id === hoveredTrialId) || null,
    [selectedStudy, hoveredTrialId],
  );

  // Convergence SVG computation
  const convergenceChart = useMemo(() => {
    const pts = selectedStudy?.summary?.convergence || [];
    const valid = pts.filter((p) => typeof p.objective_value === 'number' && Number.isFinite(p.objective_value));
    if (valid.length === 0) return null;
    const xs = valid.map((p) => p.trial_number);
    const ys = valid.flatMap((p) =>
      typeof p.best_feasible === 'number' ? [p.objective_value!, p.best_feasible] : [p.objective_value!],
    );
    const minX = Math.min(...xs);
    const maxX = Math.max(...xs, minX + 1);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const padY = (maxY - minY) * 0.1 || 1;
    const y0 = minY - padY;
    const y1 = maxY + padY;

    const W = 440;
    const H = 200;
    const padL = 52;
    const padR = 16;
    const padT = 14;
    const padB = 28;
    const mapX = (x: number) => padL + ((x - minX) / (maxX - minX)) * (W - padL - padR);
    const mapY = (y: number) => H - padB - ((y - y0) / (y1 - y0)) * (H - padT - padB);

    const bestPts = valid.filter((p) => typeof p.best_feasible === 'number');
    let stepPath = '';
    bestPts.forEach((p, idx) => {
      const cx = mapX(p.trial_number);
      const cy = mapY(p.best_feasible!);
      if (idx === 0) stepPath = `M ${cx.toFixed(1)} ${cy.toFixed(1)}`;
      else {
        const prevY = mapY(bestPts[idx - 1].best_feasible!);
        stepPath += ` L ${cx.toFixed(1)} ${prevY.toFixed(1)} L ${cx.toFixed(1)} ${cy.toFixed(1)}`;
      }
    });

    return { W, H, padL, padR, padT, padB, y0, y1, minX, maxX, mapX, mapY, valid, stepPath };
  }, [selectedStudy]);

  // 2D Pareto Frontier SVG computation
  const paretoChart = useMemo(() => {
    if (!selectedStudy || selectedStudy.objectives.length !== 2) return null;
    const m0 = selectedStudy.objectives[0].metric;
    const m1 = selectedStudy.objectives[1].metric;
    const trials = (selectedStudy.trials || []).filter(
      (t) =>
        typeof t.outputs?.[m0] === 'number' &&
        typeof t.outputs?.[m1] === 'number' &&
        Number.isFinite(t.outputs[m0] as number) &&
        Number.isFinite(t.outputs[m1] as number),
    );
    if (trials.length === 0) return null;

    const xs = trials.map((t) => Number(t.outputs[m0]));
    const ys = trials.map((t) => Number(t.outputs[m1]));
    const xMin = Math.min(...xs);
    const xMax = Math.max(...xs);
    const yMin = Math.min(...ys);
    const yMax = Math.max(...ys);
    const xPad = (xMax - xMin) * 0.1 || 1;
    const yPad = (yMax - yMin) * 0.1 || 1;
    const x0 = xMin - xPad;
    const x1 = xMax + xPad;
    const y0 = yMin - yPad;
    const y1 = yMax + yPad;

    const W = 440;
    const H = 220;
    const padL = 56;
    const padR = 16;
    const padT = 14;
    const padB = 34;
    const mapX = (x: number) => padL + ((x - x0) / (x1 - x0)) * (W - padL - padR);
    const mapY = (y: number) => H - padB - ((y - y0) / (y1 - y0)) * (H - padT - padB);

    const paretoOrdered = trials
      .filter((t) => t.is_pareto_optimal)
      .sort((a, b) => Number(a.outputs[m0]) - Number(b.outputs[m0]));
    const paretoLine = paretoOrdered
      .map((t, i) => `${i === 0 ? 'M' : 'L'} ${mapX(Number(t.outputs[m0])).toFixed(1)} ${mapY(Number(t.outputs[m1])).toFixed(1)}`)
      .join(' ');

    return { W, H, padL, padR, padT, padB, x0, x1, y0, y1, m0, m1, trials, paretoLine, mapX, mapY };
  }, [selectedStudy]);

  return (
    <div dir="ltr" className="mx-auto max-w-7xl space-y-5 pb-10 text-slate-100">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-slate-800 bg-slate-900/80 px-5 py-4">
        <div className="flex items-center gap-3">
          <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-emerald-500/40 bg-emerald-500/15 text-emerald-300">
            <Target className="h-5 w-5" />
          </div>
          <div>
            <h2 className="text-base font-bold tracking-tight text-white">
              Design Optimization Studio — Bayesian GP-EI / Pareto &amp; OpenFOAM Adjoint
            </h2>
            <p className="text-xs text-slate-400">
              Exact Constrained Expected Improvement (cEI), ParEGO 2D Pareto Frontier &amp; OpenFOAM v2406{' '}
              <span className="font-mono text-sky-300">adjointOptimisationFoam</span> · Verified Solver Engine
            </p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <span
            className={`rounded-md border px-2.5 py-1 font-mono text-[10.5px] ${
              capabilities.adjoint_optimisation_ready
                ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                : 'border-slate-700 bg-slate-900 text-slate-400'
            }`}
          >
            adjointOptimisationFoam: {capabilities.adjoint_optimisation_ready ? 'ONLINE' : 'WORKER REQUIRED'}
          </span>
          <button
            type="button"
            onClick={() => void loadAll()}
            disabled={loading}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-3 text-xs text-rose-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
          <span>{errorMsg}</span>
        </div>
      )}

      {statusBanner && (
        <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/40 bg-emerald-950/30 px-4 py-3 text-xs text-emerald-200">
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
          <span>{statusBanner}</span>
        </div>
      )}

      {/* Row 1: Study Builder + Workspace Study Library */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* 1. Study Builder */}
        <form
          onSubmit={handleLaunchStudy}
          className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-6"
        >
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-300">
              <Compass className="h-4 w-4" />
              1. Optimization Study Builder
            </div>
            {readOnly && (
              <span className="rounded bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] text-amber-300">
                Viewer Read-Only
              </span>
            )}
          </div>

          {/* Mode Selector */}
          <div className="grid grid-cols-3 gap-2">
            {(
              [
                { id: 'surrogate_guided', label: 'Surrogate-Guided', sub: 'Fast GP-EI / Pareto', icon: Sparkles },
                { id: 'bayesian_docker', label: 'Bayesian Docker', sub: 'Real Solver / Trial', icon: Cpu },
                { id: 'adjoint_openfoam', label: 'OpenFOAM Adjoint', sub: 'adjointOptimisationFoam', icon: Wind },
              ] as const
            ).map((opt) => {
              const Icon = opt.icon;
              const active = mode === opt.id;
              const disabledAdjoint = opt.id === 'adjoint_openfoam' && !capabilities.adjoint_optimisation_ready;
              return (
                <button
                  key={opt.id}
                  type="button"
                  disabled={disabledAdjoint}
                  onClick={() => setMode(opt.id)}
                  title={
                    disabledAdjoint
                      ? 'Requires OpenFOAM v2406 adjointOptimisationFoam binary inside active Docker worker'
                      : opt.sub
                  }
                  className={`flex flex-col items-start rounded-xl border p-2.5 text-left transition-colors ${
                    disabledAdjoint
                      ? 'cursor-not-allowed border-slate-800 bg-slate-950/40 text-slate-600'
                      : active
                        ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-100'
                        : 'border-slate-800 bg-slate-950/70 text-slate-300 hover:border-slate-700'
                  }`}
                >
                  <div className="flex items-center gap-1.5 text-[11px] font-semibold">
                    <Icon className="h-3.5 w-3.5" />
                    {opt.label}
                  </div>
                  <div className="mt-0.5 font-mono text-[9.5px] opacity-75">{opt.sub}</div>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-[10.5px] text-slate-400">Study Name</label>
              <input
                type="text"
                value={studyName}
                onChange={(e) => setStudyName(e.target.value)}
                disabled={readOnly}
                placeholder={mode === 'adjoint_openfoam' ? 'Duct PtLoss Adjoint Sensitivity' : 'Min ΔP / Max Nu Pareto'}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 focus:border-emerald-500 focus:outline-none"
              />
            </div>

            {mode === 'surrogate_guided' && (
              <div>
                <label className="mb-1 block text-[10.5px] text-slate-400">Real Physics-AI Surrogate Model</label>
                <select
                  value={surrogateId}
                  onChange={(e) => handleSelectSurrogate(e.target.value)}
                  disabled={readOnly || surrogates.length === 0}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                >
                  {surrogates.length === 0 ? (
                    <option value="">No trained surrogates in workspace</option>
                  ) : (
                    surrogates.map((m) => (
                      <option key={m.id} value={m.id}>
                        {m.name} (N={m.sample_count})
                      </option>
                    ))
                  )}
                </select>
              </div>
            )}

            {mode === 'bayesian_docker' && (
              <div>
                <label className="mb-1 block text-[10.5px] text-slate-400">Acquisition Algorithm</label>
                <select
                  value={algorithm}
                  onChange={(e) => setAlgorithm(e.target.value as typeof algorithm)}
                  disabled={readOnly}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                >
                  <option value="gp_ei">GP Expected Improvement (cEI)</option>
                  <option value="gp_ucb">GP Upper Confidence Bound (UCB)</option>
                  <option value="parego_pareto">ParEGO Multi-Objective Pareto</option>
                  {capabilities.optuna_available && <option value="optuna_tpe">Optuna TPE Sampler</option>}
                </select>
              </div>
            )}

            {mode === 'adjoint_openfoam' && (
              <div>
                <label className="mb-1 block text-[10.5px] text-slate-400">Adjoint Objective Function</label>
                <select
                  value={adjObjective}
                  onChange={(e) => setAdjObjective(e.target.value as 'PtLoss' | 'drag')}
                  disabled={readOnly}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                >
                  <option value="PtLoss">Total Pressure Loss (PtLoss)</option>
                  <option value="drag">Aerodynamic / Wall Drag (force)</option>
                </select>
              </div>
            )}
          </div>

          {mode === 'adjoint_openfoam' ? (
            <div className="space-y-3 rounded-xl border border-sky-500/25 bg-sky-950/15 p-3">
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                <div>
                  <label className="mb-0.5 block text-[10px] text-slate-400">Manager Mode</label>
                  <select
                    value={adjManagerMode}
                    onChange={(e) => setAdjManagerMode(e.target.value as 'singleRun' | 'steadyOptimisation')}
                    disabled={readOnly}
                    className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px]"
                  >
                    <option value="singleRun">singleRun (Sensitivity Map)</option>
                    <option value="steadyOptimisation">steadyOptimisation (Multi-Cycle)</option>
                  </select>
                </div>
                <div>
                  <label className="mb-0.5 block text-[10px] text-slate-400">Length X (m)</label>
                  <input
                    type="number"
                    step="0.1"
                    value={adjLength}
                    disabled={readOnly}
                    onChange={(e) => setAdjLength(Number(e.target.value))}
                    className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px]"
                  />
                </div>
                <div>
                  <label className="mb-0.5 block text-[10px] text-slate-400">Height Y (m)</label>
                  <input
                    type="number"
                    step="0.05"
                    value={adjHeight}
                    disabled={readOnly}
                    onChange={(e) => setAdjHeight(Number(e.target.value))}
                    className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px]"
                  />
                </div>
                <div>
                  <label className="mb-0.5 block text-[10px] text-slate-400">Inlet Velocity (m/s)</label>
                  <input
                    type="number"
                    step="0.1"
                    value={adjVelocity}
                    disabled={readOnly}
                    onChange={(e) => setAdjVelocity(Number(e.target.value))}
                    className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px]"
                  />
                </div>
                <div>
                  <label className="mb-0.5 block text-[10px] text-slate-400">Primal / Adjoint Iters</label>
                  <input
                    type="number"
                    min={20}
                    max={2000}
                    value={adjPrimalIters}
                    disabled={readOnly}
                    onChange={(e) => {
                      const v = Number(e.target.value);
                      setAdjPrimalIters(v);
                      setAdjAdjointIters(v);
                    }}
                    className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px]"
                  />
                </div>
                <div>
                  <label className="mb-0.5 block text-[10px] text-slate-400">Design Cycles</label>
                  <input
                    type="number"
                    min={1}
                    max={20}
                    value={adjCycles}
                    disabled={readOnly}
                    onChange={(e) => setAdjCycles(Number(e.target.value))}
                    className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px]"
                  />
                </div>
              </div>
            </div>
          ) : (
            <>
              {/* Design Variables */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[10.5px] font-medium text-slate-400">
                  <span>Design Variables ({variables.length})</span>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() =>
                        setVariables((prev) => [...prev, { name: 'domain_length', min: 0.2, max: 2.0, unit: 'm' }])
                      }
                      className="inline-flex items-center gap-1 text-sky-400 hover:text-sky-300"
                    >
                      <Plus className="h-3 w-3" /> Add Variable
                    </button>
                  )}
                </div>
                {variables.map((v, idx) => (
                  <div key={idx} className="grid grid-cols-12 items-center gap-1.5">
                    <input
                      type="text"
                      value={v.name}
                      disabled={readOnly}
                      onChange={(e) =>
                        setVariables((prev) => prev.map((it, i) => (i === idx ? { ...it, name: e.target.value } : it)))
                      }
                      className="col-span-5 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px]"
                      placeholder="parameter"
                    />
                    <input
                      type="number"
                      step="any"
                      value={v.min}
                      disabled={readOnly}
                      onChange={(e) =>
                        setVariables((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, min: Number(e.target.value) } : it)),
                        )
                      }
                      className="col-span-3 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px]"
                      placeholder="min"
                    />
                    <input
                      type="number"
                      step="any"
                      value={v.max}
                      disabled={readOnly}
                      onChange={(e) =>
                        setVariables((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, max: Number(e.target.value) } : it)),
                        )
                      }
                      className="col-span-3 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px]"
                      placeholder="max"
                    />
                    <button
                      type="button"
                      disabled={readOnly || variables.length <= 1}
                      onClick={() => setVariables((prev) => prev.filter((_, i) => i !== idx))}
                      className="col-span-1 text-slate-500 hover:text-rose-400 disabled:opacity-30"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>

              {/* Objectives (1 or 2 for Pareto) */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[10.5px] font-medium text-slate-400">
                  <span>Objectives ({objectives.length}/2 — 2 enables ParEGO Pareto Frontier)</span>
                  {!readOnly && objectives.length < 2 && (
                    <button
                      type="button"
                      onClick={() => {
                        setObjectives((prev) => [
                          ...prev,
                          { metric: 'nusselt_number', direction: 'maximize', weight: 1.0 },
                        ]);
                        setAlgorithm('parego_pareto');
                      }}
                      className="inline-flex items-center gap-1 text-emerald-400 hover:text-emerald-300"
                    >
                      <Plus className="h-3 w-3" /> Add 2nd Objective (Pareto)
                    </button>
                  )}
                </div>
                {objectives.map((o, idx) => (
                  <div key={idx} className="grid grid-cols-12 items-center gap-1.5">
                    <input
                      type="text"
                      value={o.metric}
                      disabled={readOnly}
                      onChange={(e) =>
                        setObjectives((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, metric: e.target.value } : it)),
                        )
                      }
                      className="col-span-7 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px]"
                      placeholder="target metric"
                    />
                    <select
                      value={o.direction}
                      disabled={readOnly}
                      onChange={(e) =>
                        setObjectives((prev) =>
                          prev.map((it, i) =>
                            i === idx ? { ...it, direction: e.target.value as 'minimize' | 'maximize' } : it,
                          ),
                        )
                      }
                      className="col-span-4 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px]"
                    >
                      <option value="minimize">Minimize</option>
                      <option value="maximize">Maximize</option>
                    </select>
                    <button
                      type="button"
                      disabled={readOnly || objectives.length <= 1}
                      onClick={() => setObjectives((prev) => prev.filter((_, i) => i !== idx))}
                      className="col-span-1 text-slate-500 hover:text-rose-400 disabled:opacity-30"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>

              {/* Engineering Constraints + Max Trials */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[10.5px] font-medium text-slate-400">
                  <span>Engineering Constraints ({constraints.length})</span>
                  {!readOnly && (
                    <button
                      type="button"
                      onClick={() =>
                        setConstraints((prev) => [
                          ...prev,
                          { metric: 'max_temperature', operator: '<=', threshold: 360 },
                        ])
                      }
                      className="inline-flex items-center gap-1 text-amber-400 hover:text-amber-300"
                    >
                      <Plus className="h-3 w-3" /> Add Constraint
                    </button>
                  )}
                </div>
                {constraints.map((c, idx) => (
                  <div key={idx} className="grid grid-cols-12 items-center gap-1.5">
                    <input
                      type="text"
                      value={c.metric}
                      disabled={readOnly}
                      onChange={(e) =>
                        setConstraints((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, metric: e.target.value } : it)),
                        )
                      }
                      className="col-span-6 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px]"
                    />
                    <select
                      value={c.operator}
                      disabled={readOnly}
                      onChange={(e) =>
                        setConstraints((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, operator: e.target.value as '<=' | '>=' } : it)),
                        )
                      }
                      className="col-span-2 rounded border border-slate-700 bg-slate-950 px-1 py-1 font-mono text-[11px]"
                    >
                      <option value="<=">&le;</option>
                      <option value=">=">&ge;</option>
                    </select>
                    <input
                      type="number"
                      step="any"
                      value={c.threshold}
                      disabled={readOnly}
                      onChange={(e) =>
                        setConstraints((prev) =>
                          prev.map((it, i) => (i === idx ? { ...it, threshold: Number(e.target.value) } : it)),
                        )
                      }
                      className="col-span-3 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px]"
                    />
                    <button
                      type="button"
                      disabled={readOnly}
                      onClick={() => setConstraints((prev) => prev.filter((_, i) => i !== idx))}
                      className="col-span-1 text-slate-500 hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-[10.5px] text-slate-400">
                    Evaluation Budget (max_trials: {maxTrials})
                  </label>
                  <input
                    type="range"
                    min={4}
                    max={mode === 'surrogate_guided' ? 60 : 30}
                    value={maxTrials}
                    disabled={readOnly}
                    onChange={(e) => setMaxTrials(Number(e.target.value))}
                    className="w-full accent-emerald-500"
                  />
                </div>
                {mode === 'surrogate_guided' && (
                  <div>
                    <label className="mb-1 block text-[10.5px] text-slate-400">Acquisition Function</label>
                    <select
                      value={objectives.length === 2 ? 'parego_pareto' : algorithm}
                      disabled={readOnly || objectives.length === 2}
                      onChange={(e) => setAlgorithm(e.target.value as typeof algorithm)}
                      className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px]"
                    >
                      <option value="gp_ei">GP Expected Improvement (cEI)</option>
                      <option value="gp_ucb">GP UCB</option>
                      <option value="parego_pareto">ParEGO Multi-Objective</option>
                    </select>
                  </div>
                )}
              </div>
            </>
          )}

          <button
            type="submit"
            disabled={
              readOnly ||
              submitting ||
              (mode === 'surrogate_guided' && surrogates.length === 0) ||
              (mode === 'adjoint_openfoam' && !capabilities.adjoint_optimisation_ready)
            }
            className="flex w-full items-center justify-center gap-2 rounded-lg bg-emerald-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-45"
          >
            {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
            {readOnly
              ? 'Viewer Role (Optimization Restricted)'
              : mode === 'adjoint_openfoam'
                ? 'Run OpenFOAM adjointOptimisationFoam'
                : mode === 'bayesian_docker'
                  ? `Launch Bayesian Docker Study (${maxTrials} Real Trials)`
                  : `Run Surrogate-Guided Bayesian Search (${maxTrials} Trials)`}
          </button>
        </form>

        {/* 2. Workspace Studies Library */}
        <div className="space-y-3 rounded-2xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-6">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-sky-300">
              <ShieldCheck className="h-4 w-4" />
              2. Workspace Optimization Studies
            </div>
            <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-300">
              {studies.length} studies
            </span>
          </div>

          {studies.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 bg-slate-950/50 p-10 text-center text-xs text-slate-500">
              <Target className="mb-2 h-6 w-6 text-slate-600" />
              No optimization studies in this workspace yet. Configure variables &amp; objectives on the left to start.
            </div>
          ) : (
            <div className="max-h-96 space-y-2 overflow-y-auto pr-1">
              {studies.map((s) => {
                const isSel = selectedStudy?.id === s.id;
                const badgeColor =
                  s.status === 'COMPLETED'
                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                    : s.status === 'FAILED'
                      ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
                      : 'border-amber-500/40 bg-amber-500/10 text-amber-300';
                return (
                  <div
                    key={s.id}
                    onClick={() =>
                      void fetchOptimizationStudyDetail(s.id)
                        .then(setSelectedStudy)
                        .catch((err) => setErrorMsg(err instanceof Error ? err.message : 'Failed to load study'))
                    }
                    className={`cursor-pointer rounded-xl border p-3 transition-colors ${
                      isSel
                        ? 'border-emerald-500/60 bg-emerald-950/25'
                        : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-bold text-slate-100">{s.name}</span>
                          <span className={`rounded border px-1.5 py-0.5 font-mono text-[9.5px] ${badgeColor}`}>
                            {s.status}
                          </span>
                          <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-[9.5px] text-slate-300">
                            {s.mode}
                          </span>
                        </div>
                        <div className="mt-1 font-mono text-[10px] text-slate-400">
                          {s.algorithm} · {s.completed_trials}/{s.max_trials} trials · Pareto:{' '}
                          {s.pareto_trial_ids.length}
                        </div>
                      </div>
                      {!readOnly && (confirmDeleteStudyId === s.id ? (
                        <div className="inline-flex items-center gap-1 rounded border border-rose-500/60 bg-rose-950/80 px-1.5 py-0.5" onClick={(e) => e.stopPropagation()}>
                          <button type="button" onClick={() => { setConfirmDeleteStudyId(null); void handleDeleteStudy(s.id); }} className="rounded bg-rose-600 px-1.5 py-0.5 text-[10px] font-bold text-white hover:bg-rose-500">Confirm</button>
                          <button type="button" onClick={() => setConfirmDeleteStudyId(null)} className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-700">Cancel</button>
                        </div>
                      ) : (
                        <button type="button" onClick={(e) => { e.stopPropagation(); setConfirmDeleteStudyId(s.id); }} className="rounded border border-slate-700 p-1.5 text-slate-400 hover:border-rose-500/50 hover:text-rose-300" title="Delete study"><Trash2 className="h-3.5 w-3.5" /></button>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {/* Best Feasible Design Card */}
          {selectedStudy?.best_trial && (
            <div className="rounded-xl border border-emerald-500/35 bg-emerald-950/20 p-3">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-300">
                  <Flame className="h-4 w-4" />
                  Best Feasible Design — Trial #{selectedStudy.best_trial.trial_number}
                </div>
                <span
                  className={`rounded px-2 py-0.5 font-mono text-[10px] ${
                    selectedStudy.best_trial.verified_by_docker
                      ? 'bg-emerald-500/20 text-emerald-200'
                      : 'bg-amber-500/20 text-amber-200'
                  }`}
                >
                  {selectedStudy.best_trial.verified_by_docker ? 'Docker Verified' : 'Surrogate Preview (Unverified)'}
                </span>
              </div>
              <div className="mb-2.5 flex flex-wrap gap-2 font-mono text-[10.5px]">
                {Object.entries(selectedStudy.best_trial.parameters).map(([k, v]) => (
                  <span key={k} className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-sky-200">
                    {k} = {fmtNum(v)}
                  </span>
                ))}
                {Object.entries(selectedStudy.best_trial.objective_values).map(([k, v]) => (
                  <span key={k} className="rounded border border-emerald-500/40 bg-emerald-950 px-2 py-0.5 text-emerald-200">
                    {k} = {fmtNum(v)}
                  </span>
                ))}
              </div>
              <div className="flex flex-wrap gap-2">
                {onApplyDesignParameters && !readOnly && (
                  <button
                    type="button"
                    onClick={() => onApplyDesignParameters(selectedStudy.best_trial!.parameters)}
                    className="rounded-lg border border-sky-500/50 bg-sky-500/15 px-3 py-1.5 text-[11px] font-semibold text-sky-200 hover:bg-sky-500/25"
                  >
                    Apply Design to Studio
                  </button>
                )}
                {!readOnly && selectedStudy.mode !== 'adjoint_openfoam' && (
                  <button
                    type="button"
                    disabled={verifyingTrialId === selectedStudy.best_trial.id}
                    onClick={() => void handleVerifyTrialOnDocker(selectedStudy.best_trial!)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-50"
                  >
                    {verifyingTrialId === selectedStudy.best_trial.id ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Cpu className="h-3.5 w-3.5" />
                    )}
                    Verify Optimal on Docker
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Row 2: Live Convergence & 2D Pareto Frontier SVGs */}
      {selectedStudy && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Convergence Plot */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-6">
            <div className="mb-2 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-violet-300">
                <Activity className="h-4 w-4" />
                Objective Convergence ({selectedStudy.objectives[0]?.metric})
              </div>
              <span className="font-mono text-[10px] text-slate-400">
                Feasible: {selectedStudy.summary?.feasible_count ?? 0}/{selectedStudy.completed_trials}
              </span>
            </div>
            {convergenceChart ? (
              <svg
                viewBox={`0 0 ${convergenceChart.W} ${convergenceChart.H}`}
                className="h-52 w-full rounded-xl border border-slate-800 bg-slate-950"
              >
                {/* Axes */}
                <line
                  x1={convergenceChart.padL}
                  y1={convergenceChart.H - convergenceChart.padB}
                  x2={convergenceChart.W - convergenceChart.padR}
                  y2={convergenceChart.H - convergenceChart.padB}
                  stroke="#334155"
                />
                <line
                  x1={convergenceChart.padL}
                  y1={convergenceChart.padT}
                  x2={convergenceChart.padL}
                  y2={convergenceChart.H - convergenceChart.padB}
                  stroke="#334155"
                />
                {/* Y axis labels */}
                <text x={convergenceChart.padL - 6} y={convergenceChart.padT + 8} textAnchor="end" fill="#94a3b8" fontSize="9">
                  {fmtNum(convergenceChart.y1)}
                </text>
                <text
                  x={convergenceChart.padL - 6}
                  y={convergenceChart.H - convergenceChart.padB}
                  textAnchor="end"
                  fill="#94a3b8"
                  fontSize="9"
                >
                  {fmtNum(convergenceChart.y0)}
                </text>
                <text
                  x={(convergenceChart.padL + convergenceChart.W - convergenceChart.padR) / 2}
                  y={convergenceChart.H - 6}
                  textAnchor="middle"
                  fill="#94a3b8"
                  fontSize="9"
                >
                  Trial #
                </text>
                {/* Best Feasible Step Curve */}
                {convergenceChart.stepPath && (
                  <path d={convergenceChart.stepPath} fill="none" stroke="#10b981" strokeWidth="2" />
                )}
                {/* Individual Trial Dots */}
                {convergenceChart.valid.map((p) => (
                  <circle
                    key={p.trial_id + '-' + p.trial_number}
                    cx={convergenceChart.mapX(p.trial_number)}
                    cy={convergenceChart.mapY(p.objective_value!)}
                    r={hoveredTrialId === p.trial_id ? 5 : 3.5}
                    fill={p.feasible ? '#38bdf8' : '#f43f5e'}
                    stroke="#0f172a"
                    strokeWidth="1"
                    className="cursor-pointer"
                    onMouseEnter={() => setHoveredTrialId(p.trial_id)}
                    onMouseLeave={() => setHoveredTrialId(null)}
                  />
                ))}
              </svg>
            ) : (
              <div className="flex h-44 items-center justify-center rounded-xl border border-dashed border-slate-800 text-xs text-slate-500">
                Waiting for completed trial data…
              </div>
            )}
          </div>

          {/* 2D Pareto Frontier Plot (or Adjoint Summary) */}
          <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-6">
            <div className="mb-2 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-300">
                <Target className="h-4 w-4" />
                {paretoChart
                  ? `2D Pareto Frontier (${paretoChart.m0} vs. ${paretoChart.m1})`
                  : 'Pareto Frontier & Adjoint Diagnostics'}
              </div>
              {typeof selectedStudy.summary?.hypervolume_2d === 'number' && (
                <span className="font-mono text-[10px] text-emerald-300">
                  Hypervolume: {fmtNum(selectedStudy.summary.hypervolume_2d)}
                </span>
              )}
            </div>
            {paretoChart ? (
              <div className="space-y-2">
                <svg
                  viewBox={`0 0 ${paretoChart.W} ${paretoChart.H}`}
                  className="h-52 w-full rounded-xl border border-slate-800 bg-slate-950"
                >
                  <line
                    x1={paretoChart.padL}
                    y1={paretoChart.H - paretoChart.padB}
                    x2={paretoChart.W - paretoChart.padR}
                    y2={paretoChart.H - paretoChart.padB}
                    stroke="#334155"
                  />
                  <line
                    x1={paretoChart.padL}
                    y1={paretoChart.padT}
                    x2={paretoChart.padL}
                    y2={paretoChart.H - paretoChart.padB}
                    stroke="#334155"
                  />
                  <text x={paretoChart.padL - 6} y={paretoChart.padT + 8} textAnchor="end" fill="#94a3b8" fontSize="9">
                    {fmtNum(paretoChart.y1)}
                  </text>
                  <text
                    x={paretoChart.padL - 6}
                    y={paretoChart.H - paretoChart.padB}
                    textAnchor="end"
                    fill="#94a3b8"
                    fontSize="9"
                  >
                    {fmtNum(paretoChart.y0)}
                  </text>
                  <text
                    x={(paretoChart.padL + paretoChart.W - paretoChart.padR) / 2}
                    y={paretoChart.H - 8}
                    textAnchor="middle"
                    fill="#94a3b8"
                    fontSize="9"
                  >
                    {paretoChart.m0} ({selectedStudy.objectives[0].direction})
                  </text>
                  {paretoChart.paretoLine && (
                    <path d={paretoChart.paretoLine} fill="none" stroke="#10b981" strokeWidth="2" strokeDasharray="4 2" />
                  )}
                  {paretoChart.trials.map((t) => {
                    const cx = paretoChart.mapX(Number(t.outputs[paretoChart.m0]));
                    const cy = paretoChart.mapY(Number(t.outputs[paretoChart.m1]));
                    const fill = !t.feasible ? '#f43f5e' : t.is_pareto_optimal ? '#10b981' : '#64748b';
                    return (
                      <circle
                        key={t.id}
                        cx={cx}
                        cy={cy}
                        r={t.is_pareto_optimal ? 5.5 : 3.5}
                        fill={fill}
                        stroke={hoveredTrialId === t.id ? '#ffffff' : '#0f172a'}
                        strokeWidth={hoveredTrialId === t.id ? 2 : 1}
                        className="cursor-pointer"
                        onMouseEnter={() => setHoveredTrialId(t.id)}
                        onMouseLeave={() => setHoveredTrialId(null)}
                      />
                    );
                  })}
                </svg>
                {hoveredTrial && (
                  <div className="rounded-lg border border-slate-700 bg-slate-950 px-3 py-1.5 font-mono text-[10.5px] text-slate-200">
                    Trial #{hoveredTrial.trial_number} ({hoveredTrial.is_pareto_optimal ? 'Pareto Optimal' : hoveredTrial.feasible ? 'Feasible' : 'Infeasible'}):{' '}
                    {Object.entries(hoveredTrial.parameters)
                      .map(([k, v]) => `${k}=${fmtNum(v)}`)
                      .join(', ')}
                  </div>
                )}
              </div>
            ) : selectedStudy.summary?.adjoint_result ? (
              <div className="grid grid-cols-2 gap-2.5 rounded-xl border border-slate-800 bg-slate-950 p-3 font-mono text-xs">
                <div>
                  <div className="text-[10px] text-slate-500">Initial Objective</div>
                  <div className="font-bold text-slate-200">
                    {fmtNum(selectedStudy.summary.adjoint_result.initial_objective)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Final Objective</div>
                  <div className="font-bold text-emerald-300">
                    {fmtNum(selectedStudy.summary.adjoint_result.final_objective)}
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Improvement %</div>
                  <div className="font-bold text-sky-300">
                    {fmtNum(selectedStudy.summary.adjoint_result.improvement_pct)}%
                  </div>
                </div>
                <div>
                  <div className="text-[10px] text-slate-500">Primal / Adjoint Iters</div>
                  <div className="text-slate-200">
                    {selectedStudy.summary.adjoint_result.primal_iterations ?? 0} /{' '}
                    {selectedStudy.summary.adjoint_result.adjoint_iterations ?? 0}
                  </div>
                </div>
              </div>
            ) : (
              <div className="flex h-44 items-center justify-center rounded-xl border border-dashed border-slate-800 px-6 text-center text-xs text-slate-500">
                Add a 2nd objective (e.g. Minimize ΔP + Maximize Nu) to plot the live ParEGO 2D Pareto Frontier.
              </div>
            )}
          </div>
        </div>
      )}

      {/* Row 3: Sortable Trials Ledger */}
      {selectedStudy && (
        <div className="rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs font-semibold uppercase tracking-wider text-slate-300">
              3. Optimization Trials Ledger ({sortedTrials.length} trials)
            </div>
            <div className="flex items-center gap-2 text-[10.5px]">
              <button
                type="button"
                onClick={() => toggleSort('trial')}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-300 hover:border-slate-500"
              >
                <ArrowUpDown className="h-3 w-3" /> Trial #
              </button>
              <button
                type="button"
                onClick={() => toggleSort('objective')}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-300 hover:border-slate-500"
              >
                <ArrowUpDown className="h-3 w-3" /> Objective
              </button>
              <button
                type="button"
                onClick={() => toggleSort('feasible')}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-300 hover:border-slate-500"
              >
                <ArrowUpDown className="h-3 w-3" /> Feasibility
              </button>
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-[11px]">
              <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-500">
                <tr>
                  <th className="py-2 pr-3">#</th>
                  <th className="py-2 pr-3">Design Parameters</th>
                  <th className="py-2 pr-3">Outputs</th>
                  <th className="py-2 pr-3">Feasibility</th>
                  <th className="py-2 pr-3">Source</th>
                  <th className="py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {sortedTrials.map((t) => (
                  <tr
                    key={t.id}
                    onMouseEnter={() => setHoveredTrialId(t.id)}
                    onMouseLeave={() => setHoveredTrialId(null)}
                    className={t.is_pareto_optimal ? 'bg-emerald-950/20' : 'hover:bg-slate-800/30'}
                  >
                    <td className="py-2 pr-3 font-bold text-slate-200">
                      #{t.trial_number}
                      {t.is_pareto_optimal && (
                        <span className="ml-1.5 rounded bg-emerald-500/20 px-1 py-0.5 text-[9px] text-emerald-300">
                          PARETO
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-sky-200">
                      {Object.entries(t.parameters)
                        .map(([k, v]) => `${k}=${fmtNum(v)}`)
                        .join(' · ')}
                    </td>
                    <td className="py-2 pr-3 text-slate-200">
                      {Object.entries(t.outputs)
                        .slice(0, 3)
                        .map(([k, v]) => `${k}=${fmtNum(v)}`)
                        .join(' · ')}
                    </td>
                    <td className="py-2 pr-3">
                      {t.feasible ? (
                        <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
                          Feasible
                        </span>
                      ) : (
                        <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-300">
                          Viol: {fmtNum(t.constraint_violation)}
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3">
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] ${
                          t.verified_by_docker
                            ? 'bg-sky-500/15 text-sky-300'
                            : 'bg-amber-500/15 text-amber-300'
                        }`}
                      >
                        {t.evaluation_source === 'docker_solver'
                          ? 'Docker Solver'
                          : t.evaluation_source === 'adjoint_openfoam'
                            ? 'OpenFOAM Adjoint'
                            : t.verified_by_docker
                              ? 'Surrogate (Verified)'
                              : 'Surrogate Preview'}
                      </span>
                    </td>
                    <td className="py-2 text-right">
                      <div className="inline-flex items-center gap-1.5">
                        {onApplyDesignParameters && !readOnly && (
                          <button
                            type="button"
                            onClick={() => onApplyDesignParameters(t.parameters)}
                            className="rounded border border-slate-700 bg-slate-950 px-2 py-0.5 text-[10px] text-sky-300 hover:border-sky-500"
                          >
                            Apply
                          </button>
                        )}
                        {!readOnly && selectedStudy.mode !== 'adjoint_openfoam' && (
                          <button
                            type="button"
                            disabled={verifyingTrialId === t.id}
                            onClick={() => void handleVerifyTrialOnDocker(t)}
                            className="rounded border border-emerald-600/50 bg-emerald-600/15 px-2 py-0.5 text-[10px] text-emerald-200 hover:bg-emerald-600/30 disabled:opacity-40"
                          >
                            {verifyingTrialId === t.id ? 'Queuing…' : 'Verify Docker'}
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
