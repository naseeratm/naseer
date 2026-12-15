import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Cpu,
  Database,
  Flame,
  Gauge,
  Layers,
  Loader2,
  Play,
  RefreshCw,
  ShieldCheck,
  Sliders,
  Sparkles,
  Trash2,
  Zap,
} from 'lucide-react';
import { ThesisProject } from '../types/thesis';
import { withEnterpriseAuthHeaders } from '../utils/enterpriseAuth';
import {
  SurrogateCandidatesResponse,
  SurrogateKernel,
  SurrogateModelSummary,
  SurrogatePredictResponse,
  SurrogateResponseSurface,
  SurrogateVerificationComparison,
  SurrogateVerificationRecord,
  augmentSurrogateWithVerification,
  deleteSurrogateModel,
  fetchSurrogateCandidates,
  fetchSurrogateModelDetail,
  fetchSurrogateModels,
  fetchSurrogateResponseSurface,
  fetchSurrogateVerification,
  predictSurrogatePoint,
  trainSurrogateModel,
  verifySurrogatePointLive,
} from '../utils/surrogateApi';

interface PhysicsAiTabProps {
  project: ThesisProject | null;
  readOnly?: boolean;
  onOpenParametricSweep?: () => void;
  onNotify?: (msg: string, durationMs?: number) => void;
}

function formatEngineeringNumber(val: number | undefined | null): string {
  if (val === undefined || val === null || !Number.isFinite(val)) return '—';
  const abs = Math.abs(val);
  if (abs === 0) return '0';
  if (abs >= 1e4 || abs < 1e-3) return val.toExponential(3);
  return val.toLocaleString(undefined, { maximumFractionDigits: 4 });
}

function interpolateHeatmapColor(tNorm: number, mode: 'mean' | 'std'): string {
  const t = Math.max(0, Math.min(1, tNorm));
  if (mode === 'std') {
    // Low uncertainty (dark teal/emerald) -> High uncertainty (amber/rose)
    const stops = [
      [15, 42, 61],
      [14, 116, 144],
      [234, 179, 8],
      [249, 115, 22],
      [225, 29, 72],
    ];
    const scaled = t * (stops.length - 1);
    const idx = Math.min(stops.length - 2, Math.floor(scaled));
    const f = scaled - idx;
    const c0 = stops[idx];
    const c1 = stops[idx + 1];
    const r = Math.round(c0[0] + f * (c1[0] - c0[0]));
    const g = Math.round(c0[1] + f * (c1[1] - c0[1]));
    const b = Math.round(c0[2] + f * (c1[2] - c0[2]));
    return `rgb(${r},${g},${b})`;
  }
  // Turbo-inspired engineering contour palette for Mean response
  const stops = [
    [30, 58, 138],
    [14, 165, 233],
    [16, 185, 129],
    [250, 204, 21],
    [239, 68, 68],
  ];
  const scaled = t * (stops.length - 1);
  const idx = Math.min(stops.length - 2, Math.floor(scaled));
  const f = scaled - idx;
  const c0 = stops[idx];
  const c1 = stops[idx + 1];
  const r = Math.round(c0[0] + f * (c1[0] - c0[0]));
  const g = Math.round(c0[1] + f * (c1[1] - c0[1]));
  const b = Math.round(c0[2] + f * (c1[2] - c0[2]));
  return `rgb(${r},${g},${b})`;
}

export const PhysicsAiTab: React.FC<PhysicsAiTabProps> = ({
  project,
  readOnly = false,
  onOpenParametricSweep,
  onNotify,
}) => {
  const [candidates, setCandidates] = useState<SurrogateCandidatesResponse | null>(null);
  const [models, setModels] = useState<SurrogateModelSummary[]>([]);
  const [selectedModel, setSelectedModel] = useState<SurrogateModelSummary | null>(null);
  const [loadingInit, setLoadingInit] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusBanner, setStatusBanner] = useState<string | null>(null);

  // Training builder form state
  const [modelName, setModelName] = useState<string>('');
  const [kernel, setKernel] = useState<SurrogateKernel>('matern52');
  const [selectedFeatures, setSelectedFeatures] = useState<string[]>([]);
  const [selectedTargets, setSelectedTargets] = useState<string[]>([]);
  const [selectedJobIds, setSelectedJobIds] = useState<string[]>([]);
  const [qualityGateEnabled, setQualityGateEnabled] = useState<boolean>(false);
  const [maxSkewnessLimit, setMaxSkewnessLimit] = useState<string>('0.85');
  const [minOrthoQualityLimit, setMinOrthoQualityLimit] = useState<string>('0.20');
  const [trainingBusy, setTrainingBusy] = useState<boolean>(false);
  const [confirmDeleteModelId, setConfirmDeleteModelId] = useState<string | null>(null);

  // What-If Explorer state
  const [sliderValues, setSliderValues] = useState<Record<string, number>>({});
  const [prediction, setPrediction] = useState<SurrogatePredictResponse | null>(null);
  const [predictBusy, setPredictBusy] = useState<boolean>(false);
  const predictDebounceRef = useRef<number | null>(null);

  // 2D Response Surface state
  const [surfaceMode, setSurfaceMode] = useState<'mean' | 'std'>('mean');
  const [surfaceX, setSurfaceX] = useState<string>('');
  const [surfaceY, setSurfaceY] = useState<string>('');
  const [surfaceTarget, setSurfaceTarget] = useState<string>('');
  const [surfaceData, setSurfaceData] = useState<SurrogateResponseSurface | null>(null);
  const [surfaceBusy, setSurfaceBusy] = useState<boolean>(false);

  // Closed-Loop Live Docker Verification & Active Learning state
  const [verifyingLive, setVerifyingLive] = useState<boolean>(false);
  const [liveVerifyProgress, setLiveVerifyProgress] = useState<string | null>(null);
  const [activeVerification, setActiveVerification] = useState<SurrogateVerificationRecord | null>(null);
  const [augmentingId, setAugmentingId] = useState<string | null>(null);
  const verifyAbortRef = useRef<AbortController | null>(null);

  const loadWorkspaceSurrogateData = useCallback(async () => {
    setLoadingInit(true);
    setErrorMsg(null);
    try {
      const [candRes, modelList] = await Promise.all([
        fetchSurrogateCandidates(),
        fetchSurrogateModels(),
      ]);
      setCandidates(candRes);
      setModels(modelList);

      // Default selections from available real completed runs (prefer varying physical features)
      setSelectedFeatures((prev) => {
        if (prev.length > 0) return prev;
        const physicsVarying = candRes.available_features.filter(
          (f) => f.category !== 'mesh_quality' && f.has_variance !== false,
        );
        const fallback = physicsVarying.length > 0 ? physicsVarying : candRes.available_features;
        return fallback.slice(0, 2).map((f) => f.name);
      });
      setSelectedTargets((prev) => {
        if (prev.length > 0) return prev;
        return candRes.available_targets.slice(0, 2).map((t) => t.name);
      });
      setSelectedJobIds((prev) => {
        if (prev.length > 0) return prev;
        return candRes.candidates.map((c) => c.task_id);
      });

      if (modelList.length > 0) {
        const currentId = selectedModel?.id;
        const targetId = modelList.some((m) => m.id === currentId) ? currentId! : modelList[0].id;
        const detail = await fetchSurrogateModelDetail(targetId);
        setSelectedModel(detail);
      } else {
        setSelectedModel(null);
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Unable to reach Physics-AI Surrogate API');
    } finally {
      setLoadingInit(false);
    }
  }, [selectedModel?.id]);

  useEffect(() => {
    void loadWorkspaceSurrogateData();
    return () => {
      verifyAbortRef.current?.abort();
      if (predictDebounceRef.current !== null) {
        window.clearTimeout(predictDebounceRef.current);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Initialize sliders & 2D axes whenever the selected model changes
  useEffect(() => {
    if (!selectedModel) {
      setSliderValues({});
      setPrediction(null);
      setSurfaceData(null);
      return;
    }
    const defaults: Record<string, number> = {};
    selectedModel.input_features.forEach((f) => {
      defaults[f.name] = Number.isFinite(f.mean) ? f.mean : (f.min + f.max) / 2;
    });
    setSliderValues(defaults);

    const f0 = selectedModel.input_features[0]?.name || '';
    const f1 = selectedModel.input_features[1]?.name || f0;
    const t0 = selectedModel.target_metrics[0]?.name || '';
    setSurfaceX(f0);
    setSurfaceY(f1);
    setSurfaceTarget(t0);

    // Run immediate initial prediction at training centroid
    void (async () => {
      try {
        const pred = await predictSurrogatePoint(selectedModel.id, defaults);
        setPrediction(pred);
      } catch {
        // Handled silently on initial hydrate
      }
    })();

    // Hydrate latest verification if present
    if (selectedModel.verifications && selectedModel.verifications.length > 0) {
      setActiveVerification(selectedModel.verifications[0]);
    } else {
      setActiveVerification(null);
    }
  }, [selectedModel?.id, selectedModel?.sha256]);

  // Compute 2D Response Surface whenever axes/target change
  useEffect(() => {
    if (!selectedModel || !surfaceX || !surfaceY || !surfaceTarget) return;
    let cancelled = false;
    setSurfaceBusy(true);
    void fetchSurrogateResponseSurface(selectedModel.id, {
      x_param: surfaceX,
      y_param: surfaceY,
      target_metric: surfaceTarget,
      fixed_params: sliderValues,
      grid_size: 25,
    })
      .then((surf) => {
        if (!cancelled) setSurfaceData(surf);
      })
      .catch(() => {
        if (!cancelled) setSurfaceData(null);
      })
      .finally(() => {
        if (!cancelled) setSurfaceBusy(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedModel?.id, selectedModel?.sha256, surfaceX, surfaceY, surfaceTarget]);

  const handleSliderChange = (featureName: string, nextValue: number) => {
    const updated = { ...sliderValues, [featureName]: nextValue };
    setSliderValues(updated);
    if (!selectedModel) return;
    if (predictDebounceRef.current !== null) {
      window.clearTimeout(predictDebounceRef.current);
    }
    predictDebounceRef.current = window.setTimeout(async () => {
      setPredictBusy(true);
      try {
        const pred = await predictSurrogatePoint(selectedModel.id, updated);
        setPrediction(pred);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : 'Prediction error');
      } finally {
        setPredictBusy(false);
      }
    }, 35);
  };

  const handleSelectModel = async (modelId: string) => {
    setErrorMsg(null);
    try {
      const detail = await fetchSurrogateModelDetail(modelId);
      setSelectedModel(detail);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to load surrogate details');
    }
  };

  const handleTrainSurrogate = async (e: React.FormEvent) => {
    e.preventDefault();
    setErrorMsg(null);
    setStatusBanner(null);
    const cleanName = modelName.trim() || `${project?.title || 'Workspace'} GP Surrogate`;
    if (selectedFeatures.length === 0 || selectedTargets.length === 0) {
      setErrorMsg('Select at least one real input feature and one solver output target.');
      return;
    }
    const parsedSkew = qualityGateEnabled && maxSkewnessLimit.trim() !== '' ? Number(maxSkewnessLimit) : null;
    const parsedOrtho =
      qualityGateEnabled && minOrthoQualityLimit.trim() !== '' ? Number(minOrthoQualityLimit) : null;
    if (parsedSkew !== null && (!Number.isFinite(parsedSkew) || parsedSkew <= 0 || parsedSkew > 10)) {
      setErrorMsg('Max Skewness Gate must be a finite number in (0, 10].');
      return;
    }
    if (parsedOrtho !== null && (!Number.isFinite(parsedOrtho) || parsedOrtho < 0 || parsedOrtho > 1)) {
      setErrorMsg('Min Orthogonal Quality Gate must be a finite number in [0, 1].');
      return;
    }

    setTrainingBusy(true);
    try {
      const created = await trainSurrogateModel({
        name: cleanName,
        input_features: selectedFeatures,
        target_metrics: selectedTargets,
        kernel,
        job_ids: selectedJobIds.length > 0 ? selectedJobIds : undefined,
        project_id: project?.id,
        max_skewness_limit: parsedSkew,
        min_orthogonal_quality_limit: parsedOrtho,
      });
      setModelName('');
      const excludedCount = created.excluded_by_quality_gate?.length ?? 0;
      const gateNote = excludedCount > 0 ? ` (${excludedCount} low-quality mesh run(s) filtered by Quality Gate)` : '';
      setStatusBanner(
        `Trained exact ${created.kernel.toUpperCase()} GP surrogate "${created.name}" on ${created.sample_count} real Docker runs${gateNote} (SHA-256: ${created.sha256.slice(0, 12)}).`,
      );
      onNotify?.(`Physics-AI Surrogate "${created.name}" trained on ${created.sample_count} real runs`, 3500);
      await loadWorkspaceSurrogateData();
      const detail = await fetchSurrogateModelDetail(created.id);
      setSelectedModel(detail);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Surrogate training failed');
    } finally {
      setTrainingBusy(false);
    }
  };

  const handleDeleteModel = async (modelId: string) => {
    setErrorMsg(null);
    try {
      await deleteSurrogateModel(modelId);
      setStatusBanner('Surrogate model removed from workspace.');
      if (selectedModel?.id === modelId) {
        setSelectedModel(null);
      }
      await loadWorkspaceSurrogateData();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Failed to delete surrogate model');
    }
  };

  const handleVerifyLiveViaDocker = async () => {
    if (!selectedModel) return;
    verifyAbortRef.current?.abort();
    const controller = new AbortController();
    verifyAbortRef.current = controller;

    setVerifyingLive(true);
    setErrorMsg(null);
    setStatusBanner(null);
    setLiveVerifyProgress('Dispatching real Docker solver verification job…');

    try {
      const dispatch = await verifySurrogatePointLive(selectedModel.id, {
        parameters: sliderValues,
        execution_mode: 'celery',
      });
      const { verification_id, task_id } = dispatch;
      setLiveVerifyProgress(`Docker job ${task_id.slice(0, 10)} queued — streaming live SSE telemetry…`);

      // Stream SSE progress on /api/jobs/{task_id}/stream with graceful polling fallback
      let terminalReached = false;
      try {
        const sseRes = await fetch(`/api/jobs/${encodeURIComponent(task_id)}/stream`, {
          headers: withEnterpriseAuthHeaders({ Accept: 'text/event-stream' }),
          signal: controller.signal,
        });
        if (sseRes.ok && sseRes.body) {
          const reader = sseRes.body.getReader();
          const decoder = new TextDecoder();
          let buffer = '';
          while (!terminalReached) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const blocks = buffer.split('\n\n');
            buffer = blocks.pop() || '';
            for (const block of blocks) {
              const dataLine = block
                .split('\n')
                .find((l) => l.startsWith('data:'));
              if (!dataLine) continue;
              const rawJson = dataLine.slice(5).trim();
              try {
                const evt = JSON.parse(rawJson);
                const st = String(evt.status || '').toUpperCase();
                if (typeof evt.progress === 'number') {
                  setLiveVerifyProgress(`Docker solver ${st} (${evt.progress}%)…`);
                }
                if (st === 'COMPLETED' || st === 'FAILED' || st === 'CANCELLED') {
                  terminalReached = true;
                  break;
                }
              } catch {
                // Ignore keep-alive comments
              }
            }
          }
        }
      } catch {
        // Fall through to verification polling
      }

      // Poll verification record until VERIFIED or FAILED (bounded)
      let latest = await fetchSurrogateVerification(selectedModel.id, verification_id);
      let attempts = 0;
      while (latest.status === 'PENDING' && attempts < 20 && !controller.signal.aborted) {
        await new Promise((r) => setTimeout(r, 1000));
        latest = await fetchSurrogateVerification(selectedModel.id, verification_id);
        attempts += 1;
      }
      setActiveVerification(latest);
      const refreshedModel = await fetchSurrogateModelDetail(selectedModel.id);
      setSelectedModel(refreshedModel);
      setLiveVerifyProgress(null);

      if (latest.status === 'VERIFIED') {
        setStatusBanner(
          `Closed-loop Docker verification complete for job ${task_id.slice(0, 10)}. Review AI vs. Real Solver table below.`,
        );
      } else if (latest.status === 'FAILED') {
        setErrorMsg(`Docker verification job ${task_id.slice(0, 10)} failed.`);
      } else {
        setStatusBanner(
          `Docker verification job ${task_id.slice(0, 10)} is still running on cluster workers. Click Refresh to check completion.`,
        );
      }
    } catch (err) {
      if (!controller.signal.aborted) {
        setErrorMsg(err instanceof Error ? err.message : 'Live Docker verification failed');
      }
      setLiveVerifyProgress(null);
    } finally {
      setVerifyingLive(false);
    }
  };

  const handleAugmentWithVerification = async (verificationId: string) => {
    if (!selectedModel) return;
    setAugmentingId(verificationId);
    setErrorMsg(null);
    setStatusBanner(null);
    try {
      const res = await augmentSurrogateWithVerification(selectedModel.id, verificationId);
      setSelectedModel(res.model);
      setActiveVerification(res.verification);
      setModels((prev) => prev.map((m) => (m.id === res.model.id ? res.model : m)));
      setStatusBanner(
        `Active Learning complete: Surrogate retrained with ${res.model.sample_count} verified Docker runs (new SHA-256: ${res.model.sha256.slice(0, 12)}).`,
      );
      onNotify?.(`Surrogate upgraded to ${res.model.sample_count} real points`, 3500);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : 'Active learning retrain failed');
    } finally {
      setAugmentingId(null);
    }
  };

  const toggleFeature = (name: string) => {
    setSelectedFeatures((prev) =>
      prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name],
    );
  };

  const toggleTarget = (name: string) => {
    setSelectedTargets((prev) =>
      prev.includes(name) ? prev.filter((x) => x !== name) : [...prev, name],
    );
  };

  const primaryLoocvSummary = useMemo(() => {
    if (!selectedModel) return null;
    const entries = Object.entries(selectedModel.metrics || {});
    if (entries.length === 0) return null;
    const avgR2 = entries.reduce((acc, [, m]) => acc + (m.loocv_r2 || 0), 0) / entries.length;
    const avgCov =
      entries.reduce((acc, [, m]) => acc + (m.calibration_coverage_95 || 0), 0) / entries.length;
    return { entries, avgR2, avgCov };
  }, [selectedModel]);

  const heatmapStats = useMemo(() => {
    if (!surfaceData) return null;
    const grid = surfaceMode === 'mean' ? surfaceData.mean_grid : surfaceData.std_grid;
    let lo = Infinity;
    let hi = -Infinity;
    for (const row of grid) {
      for (const v of row) {
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    if (!Number.isFinite(lo) || !Number.isFinite(hi)) return null;
    return { grid, lo, hi, span: Math.max(hi - lo, 1e-12) };
  }, [surfaceData, surfaceMode]);

  return (
    <div dir="ltr" className="mx-auto max-w-7xl space-y-6 text-slate-100">
      {/* Header Banner */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-slate-800 bg-slate-900/90 p-5">
        <div className="flex items-center gap-3.5">
          <div className="flex h-11 w-11 items-center justify-center rounded-xl border border-violet-500/40 bg-violet-500/15 text-violet-300">
            <Sparkles className="h-5 w-5" />
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-base font-bold text-slate-100">
                Hybrid Physics-AI Surrogate Studio (Exact Gaussian Process / Kriging + UQ)
              </h1>
              <span className="rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                VERIFIED SOLVER PROVENANCE
              </span>
            </div>
            <p className="mt-0.5 text-xs text-slate-400">
              ARD Matérn 5/2 &amp; RBF Kriging trained strictly on completed Docker solver runs · Exact LOOCV trust metrics · Millisecond What-If UQ · Closed-Loop Active Learning
            </p>
          </div>
        </div>
        <button
          type="button"
          onClick={() => void loadWorkspaceSurrogateData()}
          disabled={loadingInit}
          className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
        >
          <RefreshCw className={`h-3.5 w-3.5 ${loadingInit ? 'animate-spin' : ''}`} />
          Refresh Workspace Runs
        </button>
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

      {/* Section 1: Real Training Provenance & Builder */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-5">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-sky-300">
              <Database className="h-4 w-4" />
              1. Real Docker Training Provenance &amp; Builder
            </div>
            <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-300">
              {candidates?.completed_job_count ?? 0} real runs
            </span>
          </div>

          {!loadingInit && candidates && !candidates.ready_to_train && (
            <div className="space-y-2.5 rounded-xl border border-amber-500/40 bg-amber-950/25 p-3.5 text-xs text-amber-200">
              <div className="flex items-center gap-2 font-semibold text-amber-300">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                Insufficient Real Completed Runs ({candidates.completed_job_count} / {candidates.minimum_required_samples})
              </div>
              <p className="text-[11px] leading-relaxed text-amber-200/85">
                Trained strictly on verified workspace simulation runs. Complete at least{' '}
                <strong>{candidates.minimum_required_samples}</strong> completed simulations (or execute a Parametric Sweep) in this workspace to unlock exact Gaussian Process surrogate training.
              </p>
              {onOpenParametricSweep && !readOnly && (
                <button
                  type="button"
                  onClick={onOpenParametricSweep}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-amber-500/50 bg-amber-500/15 px-3 py-1.5 text-[11px] font-semibold text-amber-200 hover:bg-amber-500/25"
                >
                  <Sliders className="h-3.5 w-3.5" />
                  Launch Parametric Sweep (DOE)
                </button>
              )}
            </div>
          )}

          <form onSubmit={handleTrainSurrogate} className="space-y-3">
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[10.5px] font-medium text-slate-400">
                  Surrogate Model Name
                </label>
                <input
                  type="text"
                  value={modelName}
                  onChange={(e) => setModelName(e.target.value)}
                  disabled={readOnly}
                  placeholder="e.g. Heat Sink ΔP & Nu Kriging"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-[10.5px] font-medium text-slate-400">
                  Covariance Kernel (ARD)
                </label>
                <select
                  value={kernel}
                  onChange={(e) => setKernel(e.target.value as SurrogateKernel)}
                  disabled={readOnly}
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-xs text-slate-100"
                >
                  <option value="matern52">Matérn 5/2 (Recommended CAE)</option>
                  <option value="rbf">RBF (Squared Exponential)</option>
                </select>
              </div>
            </div>

            {candidates && candidates.available_features.length > 0 && (() => {
              const physicsFeatures = candidates.available_features.filter((f) => f.category !== 'mesh_quality');
              const meshQualityFeatures = candidates.available_features.filter((f) => f.category === 'mesh_quality');
              const skewNum = qualityGateEnabled && maxSkewnessLimit.trim() !== '' ? Number(maxSkewnessLimit) : null;
              const orthoNum =
                qualityGateEnabled && minOrthoQualityLimit.trim() !== '' ? Number(minOrthoQualityLimit) : null;
              const gateStats = candidates.candidates.reduce(
                (acc, c) => {
                  const mq = c.mesh_quality || {};
                  const failsSkew =
                    skewNum !== null &&
                    Number.isFinite(skewNum) &&
                    typeof mq.mesh_max_skewness === 'number' &&
                    mq.mesh_max_skewness > skewNum;
                  const failsOrtho =
                    orthoNum !== null &&
                    Number.isFinite(orthoNum) &&
                    typeof mq.mesh_min_orthogonal_quality === 'number' &&
                    mq.mesh_min_orthogonal_quality < orthoNum;
                  if (failsSkew || failsOrtho) acc.excluded += 1;
                  else acc.passed += 1;
                  return acc;
                },
                { passed: 0, excluded: 0 },
              );

              return (
                <div className="space-y-3">
                  <div>
                    <div className="mb-1.5 text-[10.5px] font-medium text-slate-400">
                      Physical Input Design Variables ({selectedFeatures.length} total selected)
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {physicsFeatures.map((feat) => {
                        const active = selectedFeatures.includes(feat.name);
                        return (
                          <button
                            key={feat.name}
                            type="button"
                            disabled={readOnly}
                            onClick={() => toggleFeature(feat.name)}
                            className={`rounded-md border px-2 py-1 font-mono text-[10.5px] transition-colors ${
                              active
                                ? 'border-sky-500/60 bg-sky-500/20 text-sky-200'
                                : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                            }`}
                          >
                            {feat.name}
                            {feat.unit ? ` (${feat.unit})` : ''} · {feat.sample_count}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {meshQualityFeatures.length > 0 && (
                    <div className="rounded-xl border border-cyan-500/25 bg-cyan-950/15 p-2.5">
                      <div className="mb-1.5 flex items-center justify-between text-[10.5px] font-medium text-cyan-300">
                        <span>Mesh Quality Sensitivity Inputs (Gmsh / checkMesh)</span>
                        <span className="font-mono text-[9.5px] text-cyan-400/80">Optional</span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {meshQualityFeatures.map((feat) => {
                          const active = selectedFeatures.includes(feat.name);
                          const noVariance = feat.has_variance === false;
                          return (
                            <button
                              key={feat.name}
                              type="button"
                              disabled={readOnly || noVariance}
                              title={
                                noVariance
                                  ? 'Constant value across all completed runs (0 variance — identical mesh). Vary mesh sizing or geometry to measure mesh sensitivity.'
                                  : `Real range: ${formatEngineeringNumber(feat.min)} .. ${formatEngineeringNumber(feat.max)}`
                              }
                              onClick={() => toggleFeature(feat.name)}
                              className={`rounded-md border px-2 py-1 font-mono text-[10.5px] transition-colors ${
                                noVariance
                                  ? 'cursor-not-allowed border-slate-800 bg-slate-950/50 text-slate-600'
                                  : active
                                    ? 'border-cyan-400/70 bg-cyan-500/20 text-cyan-200'
                                    : 'border-slate-700 bg-slate-950 text-slate-300 hover:border-cyan-500/50'
                              }`}
                            >
                              {feat.name}
                              {feat.unit && feat.unit !== '-' ? ` (${feat.unit})` : ''} · {feat.sample_count}
                              {noVariance ? ' · constant mesh' : ''}
                            </button>
                          );
                        })}
                      </div>

                      <div className="mt-2.5 border-t border-cyan-500/15 pt-2">
                        <label className="flex cursor-pointer items-center gap-2 text-[10.5px] text-slate-300">
                          <input
                            type="checkbox"
                            checked={qualityGateEnabled}
                            disabled={readOnly}
                            onChange={(e) => setQualityGateEnabled(e.target.checked)}
                            className="h-3.5 w-3.5 rounded border-slate-600 bg-slate-900 text-cyan-500"
                          />
                          <span>Enable Mesh Quality Gate (exclude poor-mesh runs before training)</span>
                        </label>
                        {qualityGateEnabled && (
                          <div className="mt-2 space-y-1.5">
                            <div className="grid grid-cols-2 gap-2">
                              <div>
                                <label className="mb-0.5 block text-[9.5px] text-slate-400">
                                  Max Skewness ≤
                                </label>
                                <input
                                  type="number"
                                  step="0.05"
                                  min="0.05"
                                  max="10"
                                  value={maxSkewnessLimit}
                                  disabled={readOnly}
                                  onChange={(e) => setMaxSkewnessLimit(e.target.value)}
                                  className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100"
                                />
                              </div>
                              <div>
                                <label className="mb-0.5 block text-[9.5px] text-slate-400">
                                  Min Orthogonal Quality ≥
                                </label>
                                <input
                                  type="number"
                                  step="0.05"
                                  min="0"
                                  max="1"
                                  value={minOrthoQualityLimit}
                                  disabled={readOnly}
                                  onChange={(e) => setMinOrthoQualityLimit(e.target.value)}
                                  className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100"
                                />
                              </div>
                            </div>
                            <div className="font-mono text-[10px] text-cyan-300/90">
                              Gate preview: {gateStats.passed} pass · {gateStats.excluded} excluded
                              {gateStats.passed < candidates.minimum_required_samples
                                ? ` (needs ≥ ${candidates.minimum_required_samples} passing runs)`
                                : ''}
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  )}
                </div>
              );
            })()}

            {candidates && candidates.available_targets.length > 0 && (
              <div>
                <div className="mb-1.5 text-[10.5px] font-medium text-slate-400">
                  Solver Output Targets ({selectedTargets.length} selected)
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {candidates.available_targets.map((tgt) => {
                    const active = selectedTargets.includes(tgt.name);
                    return (
                      <button
                        key={tgt.name}
                        type="button"
                        disabled={readOnly}
                        onClick={() => toggleTarget(tgt.name)}
                        className={`rounded-md border px-2 py-1 font-mono text-[10.5px] transition-colors ${
                          active
                            ? 'border-emerald-500/60 bg-emerald-500/20 text-emerald-200'
                            : 'border-slate-700 bg-slate-950 text-slate-400 hover:border-slate-600'
                        }`}
                      >
                        {tgt.name}
                        {tgt.unit ? ` (${tgt.unit})` : ''} · {tgt.sample_count}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <button
              type="submit"
              disabled={readOnly || trainingBusy || !candidates?.ready_to_train}
              className="flex w-full items-center justify-center gap-2 rounded-lg bg-violet-600 px-3 py-2 text-xs font-semibold text-white transition-colors hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {trainingBusy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
              {readOnly ? 'Viewer Role (Training Restricted)' : 'Train Physics-AI Surrogate'}
            </button>
          </form>
        </div>

        {/* Section 2: Model Library & LOOCV Trust Scorecard */}
        <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-7">
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-300">
              <ShieldCheck className="h-4 w-4" />
              2. Workspace Surrogate Library &amp; Exact LOOCV Trust Scorecard
            </div>
            <span className="rounded bg-slate-800 px-2 py-0.5 font-mono text-[10px] text-slate-300">
              {models.length} saved
            </span>
          </div>

          {models.length === 0 ? (
            <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-slate-800 bg-slate-950/50 p-8 text-center text-xs text-slate-500">
              <Cpu className="mb-2 h-6 w-6 text-slate-600" />
              No trained Physics-AI surrogate models exist in this workspace yet.
            </div>
          ) : (
            <div className="space-y-2.5">
              {models.map((m) => {
                const isSelected = selectedModel?.id === m.id;
                const firstMetric = Object.values(m.metrics || {})[0];
                return (
                  <div
                    key={m.id}
                    onClick={() => void handleSelectModel(m.id)}
                    className={`cursor-pointer rounded-xl border p-3 transition-colors ${
                      isSelected
                        ? 'border-violet-500/60 bg-violet-950/25'
                        : 'border-slate-800 bg-slate-950/60 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-slate-100">{m.name}</span>
                          <span className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] uppercase text-sky-300">
                            {m.kernel}
                          </span>
                          <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
                            N = {m.sample_count} real runs
                          </span>
                        </div>
                        <div className="mt-1 font-mono text-[10px] text-slate-400">
                          SHA-256: {m.sha256.slice(0, 16)}… · {m.physics_type}
                        </div>
                      </div>

                      <div className="flex items-center gap-3">
                        {firstMetric && (
                          <div className="text-right font-mono text-[10.5px]">
                            <div className="text-emerald-300">
                              LOOCV R²: {firstMetric.loocv_r2.toFixed(4)}
                            </div>
                            <div className="text-slate-400">
                              95% CI Cal: {(firstMetric.calibration_coverage_95 * 100).toFixed(0)}%
                            </div>
                          </div>
                        )}
                        {!readOnly && (confirmDeleteModelId === m.id ? (
                          <div className="inline-flex items-center gap-1 rounded border border-rose-500/60 bg-rose-950/80 px-1.5 py-0.5" onClick={(e) => e.stopPropagation()}>
                            <button type="button" onClick={() => { setConfirmDeleteModelId(null); void handleDeleteModel(m.id); }} className="rounded bg-rose-600 px-1.5 py-0.5 text-[10px] font-bold text-white hover:bg-rose-500">Confirm</button>
                            <button type="button" onClick={() => setConfirmDeleteModelId(null)} className="rounded bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-300 hover:bg-slate-700">Cancel</button>
                          </div>
                        ) : (
                          <button type="button" onClick={(e) => { e.stopPropagation(); setConfirmDeleteModelId(m.id); }} title="Delete surrogate model" className="rounded border border-slate-700 p-1.5 text-slate-400 hover:border-rose-500/50 hover:text-rose-300"><Trash2 className="h-3.5 w-3.5" /></button>
                        ))}
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          {selectedModel && primaryLoocvSummary && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-3">
              <div className="mb-2 flex items-center justify-between text-[11px] font-semibold text-slate-300">
                <span>Leave-One-Out Cross-Validation (LOOCV) Per Target</span>
                <span className="font-mono text-[10px] text-emerald-300">
                  Mean R² = {primaryLoocvSummary.avgR2.toFixed(4)} · Mean 95% Coverage ={' '}
                  {(primaryLoocvSummary.avgCov * 100).toFixed(1)}%
                </span>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left font-mono text-[11px]">
                  <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-500">
                    <tr>
                      <th className="py-1.5 pr-3">Target</th>
                      <th className="py-1.5 pr-3">LOOCV R²</th>
                      <th className="py-1.5 pr-3">RMSE</th>
                      <th className="py-1.5 pr-3">NRMSE %</th>
                      <th className="py-1.5">95% CI Calibration</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {primaryLoocvSummary.entries.map(([tname, m]) => (
                      <tr key={tname}>
                        <td className="py-1.5 pr-3 font-semibold text-slate-200">{tname}</td>
                        <td
                          className={`py-1.5 pr-3 font-bold ${
                            m.loocv_r2 >= 0.95
                              ? 'text-emerald-300'
                              : m.loocv_r2 >= 0.8
                                ? 'text-amber-300'
                                : 'text-rose-300'
                          }`}
                        >
                          {m.loocv_r2.toFixed(4)}
                        </td>
                        <td className="py-1.5 pr-3 text-slate-300">
                          {formatEngineeringNumber(m.loocv_rmse)}
                        </td>
                        <td className="py-1.5 pr-3 text-slate-300">
                          {m.loocv_nrmse_pct.toFixed(2)}%
                        </td>
                        <td className="py-1.5 text-sky-300">
                          {(m.calibration_coverage_95 * 100).toFixed(1)}%
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              {/* Exact ARD Sensitivity Breakdown (highlights mesh sensitivity when mesh-quality inputs are included) */}
              {primaryLoocvSummary.entries.some(([, m]) => m.ard_sensitivity && Object.keys(m.ard_sensitivity).length > 0) && (
                <div className="mt-3 border-t border-slate-800 pt-2.5">
                  <div className="mb-1.5 text-[10.5px] font-semibold text-slate-300">
                    ARD Kernel Sensitivity (Physics vs. Mesh Quality Influence)
                  </div>
                  <div className="space-y-2">
                    {primaryLoocvSummary.entries.map(([tname, m]) => {
                      const sens = m.ard_sensitivity || {};
                      const entries = Object.entries(sens).sort((a, b) => b[1] - a[1]);
                      if (entries.length === 0) return null;
                      return (
                        <div key={tname} className="space-y-1">
                          <div className="font-mono text-[10px] font-semibold text-slate-400">{tname}</div>
                          <div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                            {entries.map(([fname, weight]) => {
                              const isMesh =
                                selectedModel.input_features.find((f) => f.name === fname)?.category ===
                                  'mesh_quality' || fname.startsWith('mesh_');
                              const pct = Math.max(0, Math.min(100, weight * 100));
                              return (
                                <div key={fname} className="flex items-center gap-2 font-mono text-[10px]">
                                  <span
                                    className={`w-36 truncate ${isMesh ? 'text-cyan-300' : 'text-slate-300'}`}
                                    title={fname}
                                  >
                                    {fname}
                                  </span>
                                  <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-slate-800">
                                    <div
                                      className={`h-full rounded-full ${isMesh ? 'bg-cyan-400' : 'bg-violet-400'}`}
                                      style={{ width: `${pct.toFixed(1)}%` }}
                                    />
                                  </div>
                                  <span className="w-10 text-right text-slate-400">{pct.toFixed(0)}%</span>
                                </div>
                              );
                            })}
                          </div>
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

      {/* Sections 3 & 4: Real-Time Millisecond What-If Explorer + 2D Response Surface */}
      {selectedModel && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* What-If Explorer */}
          <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-5">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-amber-300">
                <Zap className="h-4 w-4" />
                3. Real-Time Millisecond What-If Explorer
              </div>
              {prediction && (
                <span className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                  <Gauge className="h-3 w-3" />
                  {prediction.inference_time_ms.toFixed(2)} ms
                </span>
              )}
            </div>

            {prediction && !prediction.in_domain && prediction.extrapolation_warning && (
              <div className="flex items-start gap-2 rounded-xl border border-amber-500/50 bg-amber-950/35 p-3 text-[11px] text-amber-200">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-400" />
                <div>
                  <div className="font-semibold text-amber-300">
                    Extrapolation Warning (+{(prediction.extrapolation_ratio * 100).toFixed(1)}% beyond training box)
                  </div>
                  <div className="mt-0.5 text-amber-200/85">{prediction.extrapolation_warning}</div>
                </div>
              </div>
            )}

            <div className="space-y-3">
              {selectedModel.input_features.map((feat) => {
                const span = Math.max(feat.max - feat.min, Math.abs(feat.mean) * 0.2 || 1);
                const sliderMin = feat.min - 0.25 * span;
                const sliderMax = feat.max + 0.25 * span;
                const val = sliderValues[feat.name] ?? feat.mean;
                const outOfBounds = val < feat.min - 1e-9 || val > feat.max + 1e-9;
                return (
                  <div key={feat.name} className="rounded-lg border border-slate-800 bg-slate-950/60 p-2.5">
                    <div className="mb-1 flex items-center justify-between text-[11px]">
                      <span className="font-mono font-semibold text-slate-200">
                        {feat.name}{' '}
                        {feat.unit && <span className="text-slate-500">({feat.unit})</span>}
                      </span>
                      <div className="flex items-center gap-1.5">
                        {outOfBounds && (
                          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[9.5px] font-bold text-amber-300">
                            EXTRAP
                          </span>
                        )}
                        <input
                          type="number"
                          step="any"
                          value={Number.isFinite(val) ? Number(val.toPrecision(5)) : 0}
                          onChange={(e) => {
                            const parsed = Number(e.target.value);
                            if (Number.isFinite(parsed)) handleSliderChange(feat.name, parsed);
                          }}
                          className="w-24 rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 text-right font-mono text-[11px] text-sky-300"
                        />
                      </div>
                    </div>
                    <input
                      type="range"
                      min={sliderMin}
                      max={sliderMax}
                      step={span / 100}
                      value={val}
                      onChange={(e) => handleSliderChange(feat.name, Number(e.target.value))}
                      className="w-full accent-violet-500"
                    />
                    <div className="flex justify-between font-mono text-[9.5px] text-slate-500">
                      <span>Verified min: {formatEngineeringNumber(feat.min)}</span>
                      <span>Verified max: {formatEngineeringNumber(feat.max)}</span>
                    </div>
                  </div>
                );
              })}
            </div>

            {/* Instant UQ Predictions */}
            {prediction && (
              <div className="space-y-2 rounded-xl border border-slate-800 bg-slate-950/80 p-3">
                <div className="flex items-center justify-between text-[10.5px] font-semibold uppercase tracking-wider text-slate-400">
                  <span>Predicted Output ± 95% Confidence Interval</span>
                  {predictBusy && <Loader2 className="h-3.5 w-3.5 animate-spin text-sky-400" />}
                </div>
                {Object.entries(prediction.predictions).map(([tname, p]) => {
                  const halfCi = Math.max(0, (p.ci95_high - p.ci95_low) / 2);
                  const relUncPct = Math.abs(p.mean) > 1e-9 ? (halfCi / Math.abs(p.mean)) * 100 : 0;
                  return (
                    <div
                      key={tname}
                      className="rounded-lg border border-slate-800/80 bg-slate-900/70 p-2.5"
                    >
                      <div className="flex items-baseline justify-between">
                        <span className="font-mono text-xs font-semibold text-slate-200">{tname}</span>
                        <span className="font-mono text-sm font-bold text-sky-300">
                          {formatEngineeringNumber(p.mean)}{' '}
                          <span className="text-[10.5px] font-normal text-slate-400">{p.unit}</span>
                        </span>
                      </div>
                      <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-slate-400">
                        <span>
                          95% CI: [{formatEngineeringNumber(p.ci95_low)},{' '}
                          {formatEngineeringNumber(p.ci95_high)}]
                        </span>
                        <span className={relUncPct > 15 ? 'text-amber-300' : 'text-emerald-300'}>
                          ±{formatEngineeringNumber(halfCi)} (σ={formatEngineeringNumber(p.std)})
                        </span>
                      </div>
                      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                        <div
                          className={`h-full rounded-full ${
                            relUncPct > 15 ? 'bg-amber-400' : 'bg-emerald-400'
                          }`}
                          style={{ width: `${Math.max(8, Math.min(100, 100 - relUncPct * 2))}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            <button
              type="button"
              disabled={readOnly || verifyingLive}
              onClick={() => void handleVerifyLiveViaDocker()}
              className="flex w-full items-center justify-center gap-2 rounded-lg border border-emerald-500/50 bg-emerald-600 px-3 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-45"
            >
              {verifyingLive ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Play className="h-4 w-4" />
              )}
              {readOnly ? 'Viewer Role (Solver Dispatch Restricted)' : 'Verify Live via Docker Solver'}
            </button>

            {liveVerifyProgress && (
              <div className="flex items-center gap-2 rounded-lg border border-sky-500/30 bg-sky-950/30 px-3 py-2 font-mono text-[11px] text-sky-200">
                <Activity className="h-3.5 w-3.5 animate-pulse text-sky-400" />
                <span>{liveVerifyProgress}</span>
              </div>
            )}
          </div>

          {/* 2D Response Surface & Uncertainty Map */}
          <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-4 lg:col-span-7">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-sky-300">
                <Flame className="h-4 w-4" />
                4. 2D Response Surface &amp; Uncertainty Map
              </div>
              <div className="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-[10.5px]">
                <button
                  type="button"
                  onClick={() => setSurfaceMode('mean')}
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    surfaceMode === 'mean'
                      ? 'bg-sky-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Mean (μ)
                </button>
                <button
                  type="button"
                  onClick={() => setSurfaceMode('std')}
                  className={`rounded-md px-2.5 py-1 font-medium ${
                    surfaceMode === 'std'
                      ? 'bg-amber-600 text-white'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Uncertainty (σ)
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <div>
                <label className="mb-1 block text-[10px] text-slate-400">X-Axis Parameter</label>
                <select
                  value={surfaceX}
                  onChange={(e) => setSurfaceX(e.target.value)}
                  className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-200"
                >
                  {selectedModel.input_features.map((f) => (
                    <option key={f.name} value={f.name}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[10px] text-slate-400">Y-Axis Parameter</label>
                <select
                  value={surfaceY}
                  onChange={(e) => setSurfaceY(e.target.value)}
                  className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-200"
                >
                  {selectedModel.input_features.map((f) => (
                    <option key={f.name} value={f.name}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[10px] text-slate-400">Response Metric</label>
                <select
                  value={surfaceTarget}
                  onChange={(e) => setSurfaceTarget(e.target.value)}
                  className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-200"
                >
                  {selectedModel.target_metrics.map((t) => (
                    <option key={t.name} value={t.name}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div className="relative rounded-xl border border-slate-800 bg-slate-950 p-3">
              {surfaceBusy ? (
                <div className="flex h-72 items-center justify-center gap-2 text-xs text-slate-400">
                  <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
                  Evaluating 25×25 exact Gaussian Process surface…
                </div>
              ) : surfaceData && heatmapStats ? (
                <div className="space-y-2">
                  <svg
                    viewBox="0 0 420 300"
                    className="h-72 w-full rounded-lg border border-slate-800/80 bg-slate-950"
                    role="img"
                    aria-label="2D Gaussian Process Response Surface"
                  >
                    {(() => {
                      const padL = 48;
                      const padR = 16;
                      const padT = 14;
                      const padB = 34;
                      const plotW = 420 - padL - padR;
                      const plotH = 300 - padT - padB;
                      const g = surfaceData.grid_size;
                      const cellW = plotW / g;
                      const cellH = plotH / g;
                      const xMin = surfaceData.x_values[0];
                      const xMax = surfaceData.x_values[surfaceData.x_values.length - 1];
                      const yMin = surfaceData.y_values[0];
                      const yMax = surfaceData.y_values[surfaceData.y_values.length - 1];
                      const xSpan = Math.max(xMax - xMin, 1e-12);
                      const ySpan = Math.max(yMax - yMin, 1e-12);
                      const curX = sliderValues[surfaceX] ?? xMin;
                      const curY = sliderValues[surfaceY] ?? yMin;
                      const curPx = padL + ((curX - xMin) / xSpan) * plotW;
                      const curPy = padT + plotH - ((curY - yMin) / ySpan) * plotH;

                      return (
                        <>
                          {heatmapStats.grid.map((row, rIdx) =>
                            row.map((val, cIdx) => {
                              const norm = (val - heatmapStats.lo) / heatmapStats.span;
                              const px = padL + cIdx * cellW;
                              const py = padT + (g - 1 - rIdx) * cellH;
                              return (
                                <rect
                                  key={`${rIdx}-${cIdx}`}
                                  x={px}
                                  y={py}
                                  width={cellW + 0.6}
                                  height={cellH + 0.6}
                                  fill={interpolateHeatmapColor(norm, surfaceMode)}
                                />
                              );
                            }),
                          )}

                          {/* Real Docker Training Points Overlay */}
                          {surfaceData.training_points_2d.map((pt, idx) => {
                            const cx = padL + ((pt.x - xMin) / xSpan) * plotW;
                            const cy = padT + plotH - ((pt.y - yMin) / ySpan) * plotH;
                            return (
                              <circle
                                key={idx}
                                cx={cx}
                                cy={cy}
                                r={4.2}
                                fill="#0f172a"
                                stroke="#ffffff"
                                strokeWidth={1.6}
                              >
                                <title>
                                  Real Docker Point #{idx + 1}: ({formatEngineeringNumber(pt.x)},{' '}
                                  {formatEngineeringNumber(pt.y)}) → {formatEngineeringNumber(pt.target)}
                                </title>
                              </circle>
                            );
                          })}

                          {/* Current What-If Slider Crosshair */}
                          {curPx >= padL && curPx <= padL + plotW && curPy >= padT && curPy <= padT + plotH && (
                            <g>
                              <line
                                x1={curPx - 7}
                                y1={curPy}
                                x2={curPx + 7}
                                y2={curPy}
                                stroke="#fde047"
                                strokeWidth={1.8}
                              />
                              <line
                                x1={curPx}
                                y1={curPy - 7}
                                x2={curPx}
                                y2={curPy + 7}
                                stroke="#fde047"
                                strokeWidth={1.8}
                              />
                              <circle
                                cx={curPx}
                                cy={curPy}
                                r={3}
                                fill="none"
                                stroke="#fde047"
                                strokeWidth={1.5}
                              />
                            </g>
                          )}

                          {/* Axis Labels & Bounds */}
                          <text x={padL} y={292} fill="#94a3b8" fontSize="9" fontFamily="monospace">
                            {formatEngineeringNumber(xMin)}
                          </text>
                          <text
                            x={padL + plotW / 2}
                            y={292}
                            textAnchor="middle"
                            fill="#e2e8f0"
                            fontSize="10"
                            fontFamily="monospace"
                          >
                            {surfaceX} {surfaceData.x_unit ? `(${surfaceData.x_unit})` : ''}
                          </text>
                          <text
                            x={padL + plotW}
                            y={292}
                            textAnchor="end"
                            fill="#94a3b8"
                            fontSize="9"
                            fontFamily="monospace"
                          >
                            {formatEngineeringNumber(xMax)}
                          </text>
                          <text
                            x={padL - 5}
                            y={padT + 8}
                            textAnchor="end"
                            fill="#94a3b8"
                            fontSize="9"
                            fontFamily="monospace"
                          >
                            {formatEngineeringNumber(yMax)}
                          </text>
                          <text
                            x={padL - 5}
                            y={padT + plotH}
                            textAnchor="end"
                            fill="#94a3b8"
                            fontSize="9"
                            fontFamily="monospace"
                          >
                            {formatEngineeringNumber(yMin)}
                          </text>
                        </>
                      );
                    })()}
                  </svg>

                  <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[10.5px] text-slate-400">
                    <div className="flex items-center gap-2">
                      <span className="inline-block h-2.5 w-2.5 rounded-full border-2 border-white bg-slate-900" />
                      <span>Real Docker Training Runs ({surfaceData.training_points_2d.length})</span>
                    </div>
                    <div>
                      {surfaceMode === 'mean' ? 'Mean Range:' : 'Std (σ) Range:'}{' '}
                      <span className="text-slate-200">
                        {formatEngineeringNumber(heatmapStats.lo)} → {formatEngineeringNumber(heatmapStats.hi)}
                      </span>{' '}
                      {surfaceData.target_unit}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="flex h-72 items-center justify-center text-xs text-slate-500">
                  Select a trained surrogate model to render its 2D Gaussian Process surface.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Section 5: Closed-Loop AI vs. Real Docker Solver Verification & Active Learning */}
      {selectedModel && (
        <div className="space-y-4 rounded-2xl border border-slate-800 bg-slate-900/70 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-emerald-300">
              <Layers className="h-4 w-4" />
              5. Closed-Loop AI vs. Real Docker Solver Verification &amp; Active Learning
            </div>
            {activeVerification && (
              <span
                className={`rounded border px-2 py-0.5 font-mono text-[10px] font-semibold ${
                  activeVerification.status === 'VERIFIED'
                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                    : activeVerification.status === 'FAILED'
                      ? 'border-rose-500/40 bg-rose-500/15 text-rose-300'
                      : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                }`}
              >
                {activeVerification.status} · Job {activeVerification.task_id.slice(0, 10)}
              </span>
            )}
          </div>

          {!activeVerification ? (
            <div className="rounded-xl border border-dashed border-slate-800 bg-slate-950/50 p-5 text-center text-xs text-slate-500">
              Move the What-If sliders to any candidate design point and click{' '}
              <strong className="text-slate-300">Verify Live via Docker Solver</strong> to benchmark the surrogate against real physics and retrain via Active Learning.
            </div>
          ) : (
            <div className="space-y-3">
              {activeVerification.status === 'VERIFIED' &&
                activeVerification.comparison &&
                !('error' in activeVerification.comparison) && (
                  <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/70 p-3">
                    <table className="w-full text-left font-mono text-xs">
                      <thead className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                        <tr>
                          <th className="py-1.5 pr-3">Target Metric</th>
                          <th className="py-1.5 pr-3">AI Predicted (μ)</th>
                          <th className="py-1.5 pr-3">Real Docker Solver</th>
                          <th className="py-1.5 pr-3">Rel Error %</th>
                          <th className="py-1.5">Within 95% CI</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/70">
                        {Object.entries(
                          activeVerification.comparison as Record<string, SurrogateVerificationComparison>,
                        ).map(([tname, comp]) => (
                          <tr key={tname}>
                            <td className="py-2 pr-3 font-semibold text-slate-200">{tname}</td>
                            <td className="py-2 pr-3 text-sky-300">
                              {formatEngineeringNumber(comp.predicted_mean)}
                            </td>
                            <td className="py-2 pr-3 text-emerald-300">
                              {formatEngineeringNumber(comp.actual)}
                            </td>
                            <td className="py-2 pr-3 text-slate-200">
                              {comp.rel_error_pct.toFixed(2)}%
                            </td>
                            <td className="py-2">
                              <span
                                className={`inline-flex items-center gap-1 rounded border px-2 py-0.5 text-[10px] font-semibold ${
                                  comp.within_95_ci
                                    ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                                    : 'border-amber-500/40 bg-amber-500/15 text-amber-300'
                                }`}
                              >
                                {comp.within_95_ci ? 'YES (CALIBRATED)' : 'OUTSIDE 95% CI'}
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="font-mono text-[11px] text-slate-400">
                  Query:{' '}
                  {Object.entries(activeVerification.query_parameters)
                    .map(([k, v]) => `${k}=${formatEngineeringNumber(v)}`)
                    .join(' · ')}
                </div>

                {activeVerification.status === 'VERIFIED' && !readOnly && (
                  <button
                    type="button"
                    disabled={
                      activeVerification.augmented_into_model ||
                      augmentingId === activeVerification.id
                    }
                    onClick={() => void handleAugmentWithVerification(activeVerification.id)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-violet-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-violet-500 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {augmentingId === activeVerification.id ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="h-3.5 w-3.5" />
                    )}
                    {activeVerification.augmented_into_model
                      ? 'Already Retrained into Surrogate'
                      : 'Retrain Surrogate with Verified Run'}
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
};
