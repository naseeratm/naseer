import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  CadAssemblyInspection,
  MeshStudyResult,
  SimulationRunRecord,
  ThesisProject,
  isCurrentMeshStudy,
} from '../types/thesis';
import {
  ConsoleIssue,
  ConsoleTab,
  JobStatus,
  SimulationInputs,
  buildSimulationRequest,
} from '../types/studio';
import { LiveJobTelemetry } from '../components/ViewportHealthDashboard';
import { BoundaryMarker } from '../components/Interactive3DViewport';
import { LiveCourantTelemetry, ResidualSeries } from '../components/SolverConsole';
import type { SweepCaseRow } from '../components/PhysicsSetupStudio';
import { withEnterpriseAuthHeaders } from '../utils/enterpriseAuth';
import { readJsonSafe, streamJobUntilDone } from '../utils/jobStream';
import { normalizeSolverResponse } from '../utils/normalizedSolverResults';
import { extractApiError, readJson, toRealTemperatureMatrix } from '../utils/apiError';
import { formatPreflightOrBackpressureError, requestPreflightEstimate } from '../utils/preflightApi';
import type { UploadedCadAsset } from './useCadPreparation';

export interface SimulationResults {
  temperature_matrix?: number[][];
  physics_type?: string;
  classified_type?: string;
  recommended_solver?: string;
  solver_engine?: string;
  parallel_cores?: number;
  process_time?: number;
  process_time_ms?: number;
  temperature_min?: number;
  temperature_max?: number;
  max_temperature?: number;
  center_temperature?: number;
  calculated_heat_flux?: number;
}

class SimulationCancelledError extends Error {
  constructor() {
    super('Simulation cancelled by user');
    this.name = 'SimulationCancelledError';
  }
}

export interface UseSolverExecutionOptions {
  currentProject: ThesisProject | null;
  setCurrentProject: React.Dispatch<React.SetStateAction<ThesisProject | null>>;
  simulationInputs: SimulationInputs;
  appliedPhysicsOverrides: Record<string, unknown> | null;
  viewportBoundaryMarkers: BoundaryMarker[];
  viewportRegionBox: { min: [number, number, number]; max: [number, number, number] } | null;
  uploadedCadStl: UploadedCadAsset | null;
  preparedCadPath: string | null;
  cadUnitOverride: string;
  cadAssembly: CadAssemblyInspection | null;
  onNotify: (message: string, durationMs?: number) => void;
}

export interface UseSolverExecutionReturn {
  results: SimulationResults | null;
  realTemperatureMatrix: number[][] | undefined;
  solverJobStatus: JobStatus;
  setSolverJobStatus: React.Dispatch<React.SetStateAction<JobStatus>>;
  isSolverRunning: boolean;
  solverLogs: string[];
  appendSolverLog: (line: string) => void;
  solverProgress: number | null;
  solverCurrentIteration: number | null;
  activeTaskId: string | null;
  liveJobTelemetry: LiveJobTelemetry | null;
  liveCourant: LiveCourantTelemetry | null;
  jobWallClockSec: number | null;
  lastCompletedDurationSec: number | null;
  solverResidualSeries: ResidualSeries[];
  meshStudyRunning: boolean;
  meshStudyError: string | null;
  consoleTab: ConsoleTab;
  setConsoleTab: React.Dispatch<React.SetStateAction<ConsoleTab>>;
  consoleIssues: ConsoleIssue[];
  clearConsoleIssues: () => void;
  recordIssue: (message: string, severity?: 'error' | 'warning') => void;
  runSimulation: () => Promise<void>;
  cancelSimulation: () => void;
  handleResumeCheckpoint: (parentTaskId: string) => Promise<void>;
  handleApplyDiagnosticFix: (parentTaskId: string, customPatch?: Record<string, unknown>) => Promise<void>;
  runMeshStudy: (keyResultId: string) => Promise<void>;
  handleRunRealWizardBatch: (
    cases: SweepCaseRow[],
    onRowUpdate: (id: string, patch: Partial<SweepCaseRow>) => void,
  ) => Promise<void>;
  resetSolverState: () => void;
}

function parseLiveResiduals(rawMap: unknown): ResidualSeries[] {
  if (!rawMap || typeof rawMap !== 'object') return [];
  return Object.entries(rawMap as Record<string, any>)
    .map(([name, raw]) => {
      const iters: number[] = Array.isArray(raw?.iterations) ? raw.iterations : [];
      const vals: number[] = Array.isArray(raw?.values) ? raw.values : [];
      const points = vals
        .map((value, idx) => ({ iteration: Number(iters[idx] ?? idx + 1), value: Number(value) }))
        .filter((pt) => Number.isFinite(pt.iteration) && Number.isFinite(pt.value) && pt.value > 0);
      return { name, points };
    })
    .filter((s) => s.points.length >= 2);
}

/**
 * Domain hook encapsulating simulation dispatch, live SSE streaming with clean
 * AbortController teardown, cancellation, OpenFOAM checkpoint resume, Roache GCI
 * mesh independence studies, live residual/Courant telemetry, and result normalization.
 */
export function useSolverExecution(options: UseSolverExecutionOptions): UseSolverExecutionReturn {
  const {
    currentProject,
    setCurrentProject,
    simulationInputs,
    appliedPhysicsOverrides,
    viewportBoundaryMarkers,
    viewportRegionBox,
    uploadedCadStl,
    preparedCadPath,
    cadUnitOverride,
    cadAssembly,
    onNotify,
  } = options;

  const [results, setResults] = useState<SimulationResults | null>(null);
  const [solverJobStatus, setSolverJobStatus] = useState<JobStatus>('idle');
  const [solverLogs, setSolverLogs] = useState<string[]>([]);
  const [solverProgress, setSolverProgress] = useState<number | null>(null);
  const [solverCurrentIteration, setSolverCurrentIteration] = useState<number | null>(null);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [liveJobTelemetry, setLiveJobTelemetry] = useState<LiveJobTelemetry | null>(null);
  const [liveCourant, setLiveCourant] = useState<LiveCourantTelemetry | null>(null);
  const [jobWallClockSec, setJobWallClockSec] = useState<number | null>(null);
  const [lastCompletedDurationSec, setLastCompletedDurationSec] = useState<number | null>(null);
  const [meshStudyRunning, setMeshStudyRunning] = useState<boolean>(false);
  const [meshStudyError, setMeshStudyError] = useState<string | null>(null);
  const [solverResidualSeries, setSolverResidualSeries] = useState<ResidualSeries[]>([]);
  const [consoleTab, setConsoleTab] = useState<ConsoleTab>('logs');
  const [consoleIssues, setConsoleIssues] = useState<ConsoleIssue[]>([]);

  const runIdRef = useRef(0);
  const issueIdRef = useRef(0);
  const activeTaskIdRef = useRef<string | null>(null);
  const simAbortRef = useRef<AbortController | null>(null);
  const meshStudyAbortRef = useRef<AbortController | null>(null);

  const isSolverRunning = solverJobStatus === 'queued' || solverJobStatus === 'running';

  const appendSolverLog = useCallback((line: string) => {
    setSolverLogs((prev) => [...prev, line]);
  }, []);

  const recordIssue = useCallback((message: string, severity: 'error' | 'warning' = 'error') => {
    const id = ++issueIdRef.current;
    setConsoleIssues((prev) => [
      ...prev,
      { id, message, severity, time: new Date().toISOString() },
    ]);
  }, []);

  const clearConsoleIssues = useCallback(() => {
    setConsoleIssues([]);
  }, []);

  const resetSolverState = useCallback(() => {
    runIdRef.current += 1;
    simAbortRef.current?.abort();
    simAbortRef.current = null;
    meshStudyAbortRef.current?.abort();
    meshStudyAbortRef.current = null;
    activeTaskIdRef.current = null;
    setActiveTaskId(null);
    setResults(null);
    setSolverResidualSeries([]);
    setSolverLogs([]);
    setSolverProgress(null);
    setSolverCurrentIteration(null);
    setLiveCourant(null);
    setLiveJobTelemetry(null);
    setJobWallClockSec(null);
    setSolverJobStatus('idle');
    setMeshStudyError(null);
  }, []);

  // Clean SSE / AbortController teardown on unmount
  useEffect(
    () => () => {
      runIdRef.current += 1;
      simAbortRef.current?.abort();
      meshStudyAbortRef.current?.abort();
    },
    [],
  );

  const executeSimulationInternal = useCallback(async (): Promise<unknown> => {
    if (!currentProject) throw new Error('No active engineering project');
    const runId = ++runIdRef.current;
    const assertActive = () => {
      if (runIdRef.current !== runId) throw new SimulationCancelledError();
    };

    const baseRequest = buildSimulationRequest(simulationInputs);
    const boundaryPatchesPayload = (currentProject.boundaryConditions || [])
      .filter((bc) => Boolean(bc.patchName && bc.patchName.trim()))
      .map((bc) => ({
        patchName: bc.patchName!.trim(),
        name: bc.name,
        type: bc.type,
        value: bc.value,
        unit: bc.unit,
      }));
    const requestBody: Record<string, unknown> = {
      ...baseRequest,
      project_id: currentProject.id,
      ...(currentProject.material ? { material: currentProject.material } : {}),
      ...(appliedPhysicsOverrides || {}),
      ...(viewportBoundaryMarkers.length > 0 ? { boundary_markers: viewportBoundaryMarkers } : {}),
      ...(boundaryPatchesPayload.length > 0 ? { boundary_patches: boundaryPatchesPayload } : {}),
      ...(viewportRegionBox ? { region_box: viewportRegionBox } : {}),
      ...(uploadedCadStl
        ? {
            cad_file_b64: uploadedCadStl.base64,
            cad_stl_b64: uploadedCadStl.base64,
            cad_filename: uploadedCadStl.name,
          }
        : {}),
      ...(preparedCadPath ? { prepared_cad_path: preparedCadPath } : {}),
      ...(cadUnitOverride && cadUnitOverride !== 'auto'
        ? { cad_unit_override: cadUnitOverride }
        : {}),
      ...(cadAssembly && cadAssembly.bodies.length > 0
        ? {
            body_assignments: cadAssembly.bodies.map((b) => ({
              body_id: b.body_id,
              occ_tag: b.occ_tag,
              name: b.name,
              role: b.role,
            })),
          }
        : {}),
    };
    const simulationType = String(requestBody.simulation_type);

    setSolverJobStatus('queued');
    setSolverProgress(null);
    setSolverCurrentIteration(null);
    setLiveCourant(null);
    setResults(null);
    setSolverResidualSeries([]);
    activeTaskIdRef.current = null;
    setCurrentProject((project) =>
      project ? { ...project, simulationRun: undefined, normalizedSolverResult: undefined } : project,
    );
    let latestLogs = [
      `[${new Date().toISOString()}] Submitting ${currentProject.field} simulation (${simulationType}) to Docker Engine (:8000)`,
    ];
    setSolverLogs(latestLogs);

    const pfEstimate = await requestPreflightEstimate(requestBody as unknown as Record<string, unknown>, 'simulation');
    assertActive();
    if (pfEstimate) {
      latestLogs = [
        ...latestLogs,
        `[${new Date().toISOString()}] Pre-Flight Gatekeeper: ~${pfEstimate.estimated_cells.toLocaleString()} cells · ${pfEstimate.estimated_ram_mb} MB RAM · target=${pfEstimate.queue} (${pfEstimate.recommended_cores}c)`,
      ];
      setSolverLogs(latestLogs);
    }

    const submitResponse = await fetch('/api/run-simulation', {
      method: 'POST',
      headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify(requestBody),
    });
    const submitPayload = await readJson(submitResponse);
    assertActive();
    if (!submitResponse.ok || submitPayload?.success === false) {
      const pfErr = formatPreflightOrBackpressureError(submitPayload, submitResponse.status, submitResponse.headers.get('retry-after'));
      throw new Error(
        pfErr ?? extractApiError(submitPayload, `Simulation request failed (${submitResponse.status})`),
      );
    }

    const isDirect =
      requestBody.execution_mode === 'direct' ||
      (!submitPayload?.task_id && Boolean(submitPayload?.result || submitPayload?.data));

    let job: any;
    let completedTaskId: string | undefined;
    if (isDirect) {
      const directResult = submitPayload?.result ?? submitPayload?.data ?? submitPayload;
      job = { status: 'COMPLETED', result: directResult, logs: [] };
      latestLogs = [...latestLogs, `[${new Date().toISOString()}] Direct solver execution completed`];
      setSolverLogs(latestLogs);
    } else {
      const taskId = submitPayload?.task_id as string | undefined;
      if (!taskId) throw new Error('Simulation backend did not return a task_id');
      completedTaskId = taskId;
      activeTaskIdRef.current = taskId;
      setActiveTaskId(taskId);
      setLiveJobTelemetry(null);
      setJobWallClockSec(0);

      simAbortRef.current?.abort();
      const abortController = new AbortController();
      simAbortRef.current = abortController;

      const applyJobSnapshot = (snap: any) => {
        if (runIdRef.current !== runId) return;
        const jobStatus = String(snap?.status ?? 'QUEUED').toUpperCase();
        setSolverJobStatus(
          jobStatus === 'RUNNING'
            ? 'running'
            : jobStatus === 'COMPLETED'
              ? 'completed'
              : jobStatus === 'FAILED'
                ? 'failed'
                : jobStatus === 'CANCELLED'
                  ? 'cancelled'
                  : 'queued',
        );
        if (typeof snap?.progress === 'number') setSolverProgress(snap.progress);
        if (typeof snap?.current_iteration === 'number' && snap.current_iteration > 0) {
          setSolverCurrentIteration(snap.current_iteration);
        }
        if (typeof snap?.wall_clock_sec === 'number' && Number.isFinite(snap.wall_clock_sec)) {
          setJobWallClockSec(snap.wall_clock_sec);
        }
        if (snap?.telemetry && typeof snap.telemetry === 'object') {
          setLiveJobTelemetry(snap.telemetry as LiveJobTelemetry);
        }
        if (snap?.live_courant && typeof snap.live_courant === 'object') {
          setLiveCourant(snap.live_courant as LiveCourantTelemetry);
        }
        if (Array.isArray(snap?.logs) && snap.logs.length > 0) {
          latestLogs = snap.logs.map(String);
          setSolverLogs(latestLogs);
        }
        const liveSeries = parseLiveResiduals(snap?.live_residuals);
        if (liveSeries.length > 0) {
          setSolverResidualSeries(liveSeries);
        }
      };

      try {
        job = await streamJobUntilDone(taskId, {
          signal: abortController.signal,
          pollIntervalMs: 1000,
          onProgress: applyJobSnapshot,
        });
      } catch (streamErr: any) {
        if (streamErr?.name === 'AbortError' || runIdRef.current !== runId) {
          throw new SimulationCancelledError();
        }
        throw streamErr;
      } finally {
        if (simAbortRef.current === abortController) {
          simAbortRef.current = null;
        }
      }

      assertActive();
      const finalStatus = String(job?.status ?? 'FAILED').toUpperCase();
      activeTaskIdRef.current = null;
      setActiveTaskId(null);

      if (finalStatus === 'COMPLETED') {
        const finalDur =
          typeof job?.wall_clock_sec === 'number'
            ? job.wall_clock_sec
            : typeof job?.result?.process_time === 'number'
              ? job.result.process_time
              : null;
        if (finalDur !== null) setLastCompletedDurationSec(finalDur);
      } else {
        const backendError =
          typeof job?.error === 'string' && job.error.trim() !== '' ? job.error : undefined;
        if (backendError && !latestLogs.includes(backendError)) {
          latestLogs = [...latestLogs, backendError];
          setSolverLogs(latestLogs);
        }
        throw new Error(extractApiError(job, `Solver job ${finalStatus.toLowerCase()}`));
      }
    }

    const payload = job.result && typeof job.result === 'object' ? job.result : {};
    const solverData = payload?.data?.solver_results ?? payload?.data ?? payload;
    setResults({
      ...payload,
      ...solverData,
      temperature_matrix: toRealTemperatureMatrix(solverData?.temperature_matrix),
    });
    onNotify(`Solver completed: ${payload.solver || payload.recommended_solver || simulationType}`);
    const normalized = normalizeSolverResponse(payload, currentProject);
    normalized.logs = latestLogs;
    setSolverResidualSeries(normalized.residualSeries ?? []);
    const optionalText = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
    const simulationRun: SimulationRunRecord = {
      taskId: completedTaskId || optionalText(job?.task_id),
      executionMode: isDirect ? 'direct' : 'celery',
      submittedRequest: requestBody,
      backendPayload:
        job?.payload && typeof job.payload === 'object' ? job.payload : undefined,
      result: payload,
      logs: latestLogs,
      progress: typeof job?.progress === 'number' ? job.progress : undefined,
      createdAt: optionalText(job?.created_at),
      startedAt: optionalText(job?.started_at),
      completedAt: optionalText(job?.completed_at),
      recordedAt: new Date().toISOString(),
    };
    const courantHist = payload?.courant_history ?? solverData?.courant_history;
    if (courantHist && typeof courantHist === 'object' && courantHist.available) {
      setLiveCourant({
        co_max:
          typeof courantHist.max_co_final === 'number'
            ? courantHist.max_co_final
            : courantHist.max_co_peak,
        delta_t:
          typeof courantHist.final_delta_t === 'number' ? courantHist.final_delta_t : null,
      });
    }
    setCurrentProject((project) =>
      project
        ? {
            ...project,
            normalizedSolverResult: normalized,
            simulationRun,
            scriptExecutionLog: [...(project.scriptExecutionLog || []), ...latestLogs],
          }
        : project,
    );
    setSolverJobStatus('completed');
    setSolverProgress(100);
    return payload;
  }, [
    appliedPhysicsOverrides,
    cadAssembly,
    cadUnitOverride,
    currentProject,
    onNotify,
    preparedCadPath,
    setCurrentProject,
    simulationInputs,
    uploadedCadStl,
    viewportBoundaryMarkers,
    viewportRegionBox,
  ]);

  const runSimulation = useCallback(async () => {
    try {
      await executeSimulationInternal();
    } catch (error) {
      if (error instanceof SimulationCancelledError) return;
      const message = error instanceof Error ? error.message : 'Simulation execution failed';
      setSolverJobStatus('failed');
      setSolverLogs((prev) => [...prev, `[${new Date().toISOString()}] ERROR: ${message}`]);
      recordIssue(message);
      setConsoleTab('errors');
    }
  }, [executeSimulationInternal, recordIssue]);

  const cancelSimulation = useCallback(() => {
    const taskId = activeTaskIdRef.current;
    activeTaskIdRef.current = null;
    runIdRef.current += 1;
    simAbortRef.current?.abort();
    simAbortRef.current = null;
    setActiveTaskId(null);
    setSolverJobStatus('cancelled');
    setSolverProgress(null);
    setSolverLogs((prev) => [...prev, `[${new Date().toISOString()}] Simulation cancelled by user.`]);
    if (taskId) {
      fetch(`/api/jobs/${encodeURIComponent(taskId)}/cancel`, {
        method: 'POST',
        headers: withEnterpriseAuthHeaders(),
      }).catch(() => {});
    }
  }, []);

  const handleResumeCheckpoint = useCallback(
    async (parentTaskId: string) => {
      if (!currentProject || !parentTaskId || isSolverRunning) return;
      const runId = ++runIdRef.current;
      const assertActive = () => {
        if (runIdRef.current !== runId) throw new SimulationCancelledError();
      };
      setSolverJobStatus('queued');
      setSolverProgress(null);
      setSolverCurrentIteration(null);
      setLiveCourant(null);
      let latestLogs = [
        `[${new Date().toISOString()}] Requesting OpenFOAM latestTime checkpoint resume from parent job ${parentTaskId}...`,
      ];
      setSolverLogs(latestLogs);

      try {
        const resumeBody: Record<string, unknown> = {
          execution_mode: simulationInputs.executionMode,
        };
        if (
          simulationInputs.timeMode === 'transient' &&
          simulationInputs.endTime.trim() !== '' &&
          Number(simulationInputs.endTime) > 0
        ) {
          resumeBody.extra_end_time = Number(simulationInputs.endTime);
        } else if (
          simulationInputs.solverIterations.trim() !== '' &&
          Number(simulationInputs.solverIterations) > 0
        ) {
          resumeBody.extra_iterations = Math.round(Number(simulationInputs.solverIterations));
        }
        if (simulationInputs.adaptiveTimeStepping) {
          resumeBody.adaptive_time_stepping = true;
          if (simulationInputs.maxCo.trim() !== '' && Number(simulationInputs.maxCo) > 0) {
            resumeBody.max_co = Number(simulationInputs.maxCo);
          }
          if (simulationInputs.maxDeltaT.trim() !== '' && Number(simulationInputs.maxDeltaT) > 0) {
            resumeBody.max_delta_t = Number(simulationInputs.maxDeltaT);
          }
        }

        const response = await fetch(`/api/jobs/${encodeURIComponent(parentTaskId)}/resume`, {
          method: 'POST',
          headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(resumeBody),
        });
        const submitPayload = await readJson(response);
        assertActive();
        if (!response.ok || submitPayload?.success === false) {
          throw new Error(extractApiError(submitPayload, `Checkpoint resume failed (${response.status})`));
        }

        const isDirect =
          simulationInputs.executionMode === 'direct' ||
          (!submitPayload?.task_id && Boolean(submitPayload?.result));
        let job: any;
        const childTaskId: string | undefined = submitPayload?.task_id;

        if (isDirect) {
          job = { status: 'COMPLETED', result: submitPayload?.result ?? submitPayload, logs: [] };
        } else {
          if (!childTaskId) {
            throw new Error('Backend did not return a child task_id for checkpoint resume');
          }
          activeTaskIdRef.current = childTaskId;
          setActiveTaskId(childTaskId);
          setLiveJobTelemetry(null);
          setJobWallClockSec(0);

          simAbortRef.current?.abort();
          const abortController = new AbortController();
          simAbortRef.current = abortController;

          try {
            job = await streamJobUntilDone(childTaskId, {
              signal: abortController.signal,
              pollIntervalMs: 1000,
              onProgress: (snap: any) => {
                if (runIdRef.current !== runId) return;
                const st = String(snap?.status ?? 'QUEUED').toUpperCase();
                setSolverJobStatus(
                  st === 'RUNNING'
                    ? 'running'
                    : st === 'COMPLETED'
                      ? 'completed'
                      : st === 'FAILED'
                        ? 'failed'
                        : st === 'CANCELLED'
                          ? 'cancelled'
                          : 'queued',
                );
                if (typeof snap?.progress === 'number') setSolverProgress(snap.progress);
                if (typeof snap?.current_iteration === 'number' && snap.current_iteration > 0) {
                  setSolverCurrentIteration(snap.current_iteration);
                }
                if (typeof snap?.wall_clock_sec === 'number' && Number.isFinite(snap.wall_clock_sec)) {
                  setJobWallClockSec(snap.wall_clock_sec);
                }
                if (snap?.telemetry && typeof snap.telemetry === 'object') {
                  setLiveJobTelemetry(snap.telemetry as LiveJobTelemetry);
                }
                if (snap?.live_courant && typeof snap.live_courant === 'object') {
                  setLiveCourant(snap.live_courant as LiveCourantTelemetry);
                }
                if (Array.isArray(snap?.logs) && snap.logs.length > 0) {
                  latestLogs = snap.logs.map(String);
                  setSolverLogs(latestLogs);
                }
                const liveSeries = parseLiveResiduals(snap?.live_residuals);
                if (liveSeries.length > 0) setSolverResidualSeries(liveSeries);
              },
            });
          } finally {
            if (simAbortRef.current === abortController) simAbortRef.current = null;
          }
          assertActive();
          activeTaskIdRef.current = null;
          setActiveTaskId(null);
          const finalStatus = String(job?.status ?? 'FAILED').toUpperCase();
          if (finalStatus !== 'COMPLETED') {
            throw new Error(extractApiError(job, `Resumed job ${finalStatus.toLowerCase()}`));
          }
        }

        const payload = job.result && typeof job.result === 'object' ? job.result : {};
        const solverData = payload?.data?.solver_results ?? payload?.data ?? payload;
        setResults({
          ...payload,
          ...solverData,
          temperature_matrix: toRealTemperatureMatrix(solverData?.temperature_matrix),
        });
        const courantHist = payload?.courant_history ?? solverData?.courant_history;
        if (courantHist && typeof courantHist === 'object' && courantHist.available) {
          setLiveCourant({
            co_max:
              typeof courantHist.max_co_final === 'number'
                ? courantHist.max_co_final
                : courantHist.max_co_peak,
            delta_t:
              typeof courantHist.final_delta_t === 'number' ? courantHist.final_delta_t : null,
          });
        }
        const normalized = normalizeSolverResponse(payload, currentProject);
        normalized.logs = latestLogs;
        setSolverResidualSeries(normalized.residualSeries ?? []);
        const simulationRun: SimulationRunRecord = {
          taskId: childTaskId || (typeof job?.task_id === 'string' ? job.task_id : undefined),
          executionMode: isDirect ? 'direct' : 'celery',
          submittedRequest: { action: 'resume', parent_task_id: parentTaskId, ...resumeBody },
          result: payload,
          logs: latestLogs,
          recordedAt: new Date().toISOString(),
        };
        setCurrentProject((project) =>
          project
            ? {
                ...project,
                normalizedSolverResult: normalized,
                simulationRun,
                scriptExecutionLog: [...(project.scriptExecutionLog || []), ...latestLogs],
              }
            : project,
        );
        setSolverJobStatus('completed');
        setSolverProgress(100);
        onNotify(
          `Checkpoint resumed from t=${submitPayload?.resumed_from_time ?? 'latestTime'} and completed.`,
          4000,
        );
      } catch (err) {
        if (err instanceof SimulationCancelledError) return;
        const msg = err instanceof Error ? err.message : 'Checkpoint resume failed';
        setSolverJobStatus('failed');
        setSolverLogs((prev) => [...prev, `[${new Date().toISOString()}] ERROR: ${msg}`]);
        recordIssue(msg);
        setConsoleTab('errors');
      }
    },
    [currentProject, isSolverRunning, onNotify, recordIssue, setCurrentProject, simulationInputs],
  );

  const handleApplyDiagnosticFix = useCallback(
    async (parentTaskId: string, customPatch?: Record<string, unknown>): Promise<void> => {
      if (!parentTaskId || isSolverRunning) return;
      const runId = ++runIdRef.current;
      const assertActive = () => {
        if (runIdRef.current !== runId) throw new SimulationCancelledError();
      };

      setSolverJobStatus('queued');
      setSolverProgress(4);
      setSolverCurrentIteration(null);
      setConsoleTab('logs');
      let latestLogs: string[] = [
        `[${new Date().toISOString()}] Applying verified diagnostic remediation patch to job ${parentTaskId}…`,
      ];
      setSolverLogs(latestLogs);

      try {
        const response = await fetch(
          `/api/jobs/${encodeURIComponent(parentTaskId)}/diagnostics/apply-fix`,
          {
            method: 'POST',
            headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify({
              ...(customPatch ? { custom_patch: customPatch } : {}),
              execution_mode: simulationInputs.executionMode === 'direct' ? 'direct' : 'celery',
            }),
          },
        );
        const submitPayload = await readJson(response);
        assertActive();
        if (!response.ok || submitPayload?.success === false) {
          throw new Error(extractApiError(submitPayload, `Diagnostic apply-fix failed (${response.status})`));
        }

        const isDirect =
          simulationInputs.executionMode === 'direct' ||
          (!submitPayload?.task_id && Boolean(submitPayload?.result));
        let job: any;
        const childTaskId: string | undefined = submitPayload?.task_id;

        if (isDirect) {
          job = { status: 'COMPLETED', result: submitPayload?.result ?? submitPayload, logs: [] };
        } else {
          if (!childTaskId) {
            throw new Error('Backend did not return a child task_id for diagnostic fix re-run');
          }
          activeTaskIdRef.current = childTaskId;
          setActiveTaskId(childTaskId);
          setLiveJobTelemetry(null);
          setJobWallClockSec(0);

          simAbortRef.current?.abort();
          const abortController = new AbortController();
          simAbortRef.current = abortController;

          try {
            job = await streamJobUntilDone(childTaskId, {
              signal: abortController.signal,
              pollIntervalMs: 1000,
              onProgress: (snap: any) => {
                if (runIdRef.current !== runId) return;
                const st = String(snap?.status ?? 'QUEUED').toUpperCase();
                setSolverJobStatus(
                  st === 'RUNNING'
                    ? 'running'
                    : st === 'COMPLETED'
                      ? 'completed'
                      : st === 'FAILED'
                        ? 'failed'
                        : st === 'CANCELLED'
                          ? 'cancelled'
                          : 'queued',
                );
                if (typeof snap?.progress === 'number') setSolverProgress(snap.progress);
                if (typeof snap?.current_iteration === 'number' && snap.current_iteration > 0) {
                  setSolverCurrentIteration(snap.current_iteration);
                }
                if (typeof snap?.wall_clock_sec === 'number' && Number.isFinite(snap.wall_clock_sec)) {
                  setJobWallClockSec(snap.wall_clock_sec);
                }
                if (snap?.telemetry && typeof snap.telemetry === 'object') {
                  setLiveJobTelemetry(snap.telemetry as LiveJobTelemetry);
                }
                if (snap?.live_courant && typeof snap.live_courant === 'object') {
                  setLiveCourant(snap.live_courant as LiveCourantTelemetry);
                }
                if (Array.isArray(snap?.logs) && snap.logs.length > 0) {
                  latestLogs = snap.logs.map(String);
                  setSolverLogs(latestLogs);
                }
                const liveSeries = parseLiveResiduals(snap?.live_residuals);
                if (liveSeries.length > 0) setSolverResidualSeries(liveSeries);
              },
            });
          } finally {
            if (simAbortRef.current === abortController) simAbortRef.current = null;
          }
          assertActive();
          activeTaskIdRef.current = null;
          setActiveTaskId(null);
          const finalStatus = String(job?.status ?? 'FAILED').toUpperCase();
          if (finalStatus !== 'COMPLETED') {
            throw new Error(extractApiError(job, `Remediated job ${finalStatus.toLowerCase()}`));
          }
        }

        const payload = job.result && typeof job.result === 'object' ? job.result : {};
        const solverData = payload?.data?.solver_results ?? payload?.data ?? payload;
        setResults({
          ...payload,
          ...solverData,
          temperature_matrix: toRealTemperatureMatrix(solverData?.temperature_matrix),
        });
        if (currentProject) {
          const normalized = normalizeSolverResponse(payload, currentProject);
          normalized.logs = latestLogs;
          setSolverResidualSeries(normalized.residualSeries ?? []);
          const simulationRun: SimulationRunRecord = {
            taskId: childTaskId || (typeof job?.task_id === 'string' ? job.task_id : undefined),
            executionMode: isDirect ? 'direct' : 'celery',
            submittedRequest: {
              action: 'diagnostic_fix',
              parent_task_id: parentTaskId,
              applied_patch: submitPayload?.applied_patch,
            },
            result: payload,
            logs: latestLogs,
            recordedAt: new Date().toISOString(),
          };
          setCurrentProject((project) =>
            project
              ? {
                  ...project,
                  normalizedSolverResult: normalized,
                  simulationRun,
                  scriptExecutionLog: [...(project.scriptExecutionLog || []), ...latestLogs],
                }
              : project,
          );
        }
        setSolverJobStatus('completed');
        setSolverProgress(100);
        onNotify('Diagnostic remediation applied and re-run completed.', 4000);
      } catch (err) {
        if (err instanceof SimulationCancelledError) return;
        const msg = err instanceof Error ? err.message : 'Diagnostic remediation failed';
        setSolverJobStatus('failed');
        setSolverLogs((prev) => [...prev, `[${new Date().toISOString()}] ERROR: ${msg}`]);
        recordIssue(msg);
        setConsoleTab('errors');
      }
    },
    [currentProject, isSolverRunning, onNotify, recordIssue, setCurrentProject, simulationInputs],
  );

  const runMeshStudy = useCallback(
    async (keyResultId: string): Promise<void> => {
      if (!currentProject || meshStudyRunning) return;
      const studiedProjectId = currentProject.id;
      setMeshStudyRunning(true);
      setMeshStudyError(null);
      setConsoleTab('logs');
      const baseLogPrefix = `[${new Date().toISOString()}] Starting mesh independence study (${keyResultId}, 3 grid levels)`;
      setSolverLogs((previous) => [...previous, baseLogPrefix]);

      meshStudyAbortRef.current?.abort();
      const abortController = new AbortController();
      meshStudyAbortRef.current = abortController;

      try {
        const boundaryPatchesPayload = (currentProject.boundaryConditions || [])
          .filter((bc) => Boolean(bc.patchName && bc.patchName.trim()))
          .map((bc) => ({
            patchName: bc.patchName!.trim(),
            name: bc.name,
            type: bc.type,
            value: bc.value,
            unit: bc.unit,
          }));
        const requestBody = {
          ...buildSimulationRequest(simulationInputs),
          project_id: currentProject.id,
          ...(viewportBoundaryMarkers.length > 0 ? { boundary_markers: viewportBoundaryMarkers } : {}),
          ...(boundaryPatchesPayload.length > 0 ? { boundary_patches: boundaryPatchesPayload } : {}),
          ...(viewportRegionBox ? { region_box: viewportRegionBox } : {}),
          ...(uploadedCadStl
            ? {
                cad_file_b64: uploadedCadStl.base64,
                cad_stl_b64: uploadedCadStl.base64,
                cad_filename: uploadedCadStl.name,
              }
            : {}),
          key_result: keyResultId,
        };
        const response = await fetch('/api/mesh-study', {
          method: 'POST',
          headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
          body: JSON.stringify(requestBody),
          signal: abortController.signal,
        });
        const parsed = await readJsonSafe<any>(response);
        const payload = parsed.data;
        if (!response.ok || payload?.success === false) {
          throw new Error(
            payload
              ? extractApiError(payload, `Mesh study failed (${response.status})`)
              : parsed.diagnosticMessage || `Mesh study failed (${response.status})`,
          );
        }

        let rawStudy: any = payload?.study;

        if (!rawStudy && typeof payload?.task_id === 'string' && payload.task_id) {
          const taskId: string = payload.task_id;
          setSolverJobStatus('queued');
          setSolverProgress(5);
          setSolverLogs((previous) => [
            ...previous,
            `[${new Date().toISOString()}] Mesh study queued (task ${taskId.slice(0, 8)}) — streaming live level-by-level solver output...`,
          ]);
          const seenLogSet = new Set<string>();
          const finalJob = await streamJobUntilDone(taskId, {
            signal: abortController.signal,
            pollIntervalMs: 1000,
            onProgress: (snap: any) => {
              const st = String(snap?.status || 'QUEUED').toUpperCase();
              setSolverJobStatus(
                st === 'RUNNING'
                  ? 'running'
                  : st === 'COMPLETED'
                    ? 'completed'
                    : st === 'FAILED'
                      ? 'failed'
                      : st === 'CANCELLED'
                        ? 'cancelled'
                        : 'queued',
              );
              if (typeof snap?.progress === 'number') setSolverProgress(snap.progress);
              if (snap?.telemetry && typeof snap.telemetry === 'object') {
                setLiveJobTelemetry(snap.telemetry as LiveJobTelemetry);
              }
              if (typeof snap?.wall_clock_sec === 'number' && Number.isFinite(snap.wall_clock_sec)) {
                setJobWallClockSec(snap.wall_clock_sec);
              }
              if (Array.isArray(snap?.logs) && snap.logs.length > 0) {
                const incoming: string[] = [];
                for (const line of snap.logs) {
                  const text = String(line);
                  if (!seenLogSet.has(text)) {
                    seenLogSet.add(text);
                    incoming.push(text);
                  }
                }
                if (incoming.length > 0) {
                  setSolverLogs((previous) => [...previous, ...incoming]);
                }
              }
            },
          });

          const finalStatus = String(finalJob?.status || 'FAILED').toUpperCase();
          if (finalStatus !== 'COMPLETED') {
            throw new Error(
              extractApiError(
                finalJob?.result || finalJob,
                `Mesh study job ${finalStatus.toLowerCase()}`,
              ),
            );
          }
          const jobRes = finalJob?.result;
          if (jobRes?.success === false) {
            throw new Error(extractApiError(jobRes, 'Mesh study failed on worker'));
          }
          rawStudy = jobRes?.study ?? finalJob?.study;
        }

        if (!isCurrentMeshStudy(rawStudy)) {
          throw new Error(
            'The mesh study backend returned an unrecognised response (expected schema version 2).',
          );
        }
        const study = rawStudy;
        const meshStudyResult: MeshStudyResult = { ...study, recordedAt: new Date().toISOString() };
        setCurrentProject((project) =>
          project && project.id === studiedProjectId ? { ...project, meshStudyResult } : project,
        );
        const outcome =
          study.gci_fine_percent !== null
            ? `GCI (fine) = ${study.gci_fine_percent}%`
            : `no GCI (${study.convergence_type})`;
        setSolverJobStatus('completed');
        setSolverProgress(100);
        setSolverLogs((previous) => [
          ...previous,
          `[${new Date().toISOString()}] Mesh study complete: ${study.key_result.label}, ${study.convergence_type}, ${outcome}` +
            (study.observed_order !== null ? `, observed order p = ${study.observed_order}` : ''),
        ]);
        onNotify(`Mesh independence study complete — ${outcome}`, 4000);
      } catch (error: any) {
        if (error?.name === 'AbortError') return;
        const message = error instanceof Error ? error.message : 'Mesh study failed';
        setMeshStudyError(message);
        setSolverJobStatus('failed');
        setSolverLogs((previous) => [...previous, `[${new Date().toISOString()}] ERROR: ${message}`]);
        recordIssue(message);
        setConsoleTab('errors');
      } finally {
        if (meshStudyAbortRef.current === abortController) {
          meshStudyAbortRef.current = null;
        }
        setMeshStudyRunning(false);
      }
    },
    [
      currentProject,
      meshStudyRunning,
      onNotify,
      recordIssue,
      setCurrentProject,
      simulationInputs,
      uploadedCadStl,
      viewportBoundaryMarkers,
      viewportRegionBox,
    ],
  );

  const handleRunRealWizardBatch = useCallback(
    async (
      cases: SweepCaseRow[],
      onRowUpdate: (id: string, patch: Partial<SweepCaseRow>) => void,
    ) => {
      for (const c of cases) {
        onRowUpdate(c.id, { status: 'Running' });
        try {
          const isFea = c.geometryMode === 'structural_fea';
          const isCht = !isFea && (c.heatFlux > 0 || (c.wallTempK ?? 0) > c.inletTempK + 0.1);
          if (isFea && (!Number.isFinite(c.elasticModulusGpa) || !Number.isFinite(c.poissonRatio))) {
            throw new Error(
              `Sweep case "${c.caseName}" has no elastic modulus / Poisson ratio; refusing to run with the solver default material.`,
            );
          }
          const payload: Record<string, unknown> = isFea
            ? {
                project_id: currentProject?.id || '',
                simulation_type: 'Structural_Static',
                execution_mode: 'celery',
                width_x: c.domainLengthM,
                height_y: c.dhMeters,
                geometry_mode: c.geometryMode,
                domain_length: c.domainLengthM,
                domain_height: c.dhMeters,
                pressure_load_mpa: c.velocity,
                elastic_modulus_gpa: c.elasticModulusGpa,
                young_modulus: Number(c.elasticModulusGpa) * 1e9,
                poisson_ratio: c.poissonRatio,
                yield_strength_mpa: c.yieldStrengthMpa,
                support_type: c.supportType,
              }
            : {
                project_id: currentProject?.id || '',
                simulation_type: isCht ? 'CHT_Coupled' : 'CFD_Incompressible',
                execution_mode: 'celery',
                width_x: c.domainLengthM,
                height_y: c.dhMeters,
                geometry_mode: c.geometryMode,
                domain_length: c.domainLengthM,
                domain_height: c.dhMeters,
                hydraulic_diameter: c.dhMeters,
                velocity: c.velocity,
                temperature: c.inletTempK,
                inlet_temperature: c.inletTempK,
                heat_flux: c.heatFlux,
                wall_temperature: c.wallTempK,
                density: c.rhoEff,
                viscosity: c.muEff,
                fluid_density: c.rhoEff,
                dynamic_viscosity: c.muEff,
                thermal_conductivity: c.kEff,
                thermal_conductivity_k: c.kEff,
                specific_heat: c.cpEff,
                turbulence_model: c.regime,
                wave_count: c.waveCount,
                wave_amplitude_ratio: c.waveAmplitudeRatio,
              };

          const response = await fetch('/api/run-simulation', {
            method: 'POST',
            headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
            body: JSON.stringify(payload),
          });
          const data = await readJson(response);
          if (!response.ok || data?.success === false) {
            const pfErr = formatPreflightOrBackpressureError(data, response.status, response.headers.get('retry-after'));
            throw new Error(pfErr ?? extractApiError(data, `Solver error (${response.status})`));
          }

          let raw: any = data?.result ?? data?.data ?? data;
          if (data?.task_id) {
            for (;;) {
              await new Promise((resolve) => setTimeout(resolve, 1200));
              const statusResp = await fetch(`/api/jobs/${encodeURIComponent(data.task_id)}`, {
                headers: withEnterpriseAuthHeaders(),
              });
              const jobBody = await readJson(statusResp);
              if (!statusResp.ok) {
                throw new Error(extractApiError(jobBody, `Job ${data.task_id} failed`));
              }
              const st = String(jobBody?.status || '').toUpperCase();
              if (st === 'COMPLETED') {
                raw = jobBody?.result ?? jobBody;
                break;
              }
              if (st === 'FAILED' || st === 'CANCELLED') {
                throw new Error(jobBody?.error || `Solver job ${st.toLowerCase()}`);
              }
            }
          }
          const res = raw?.data?.solver_results ?? raw?.solver_results ?? raw?.data ?? raw;

          if (isFea) {
            const stressVal = Number(res?.max_von_mises_mpa ?? res?.max_von_mises_stress ?? 0);
            const dispVal = Number(res?.max_displacement_mm ?? res?.max_displacement ?? 0);
            onRowUpdate(c.id, {
              status: 'Completed',
              nuResult: stressVal,
              deltaPResult: dispVal,
              resultSummary: `σ_vm=${stressVal.toFixed(2)} MPa, δ=${dispVal.toFixed(3)} mm`,
            });
          } else {
            const nuVal = Number(res?.nusselt_number ?? 0);
            const dpVal = Number(res?.pressure_drop_pa ?? res?.pressure_drop ?? 0);
            const hVal = Number(res?.heat_transfer_coeff_h ?? 0);
            const tMaxVal = Number(res?.temperature_max ?? res?.max_temperature ?? c.inletTempK);
            onRowUpdate(c.id, {
              status: 'Completed',
              nuResult: nuVal,
              deltaPResult: dpVal,
              hResult: hVal,
              tMaxResult: tMaxVal,
              resultSummary: `Nu=${nuVal.toFixed(2)}, ΔP=${dpVal.toFixed(2)} Pa`,
            });
          }

          setResults(res);
          if (currentProject) {
            const norm = normalizeSolverResponse(raw, currentProject);
            setCurrentProject((proj) => (proj ? { ...proj, normalizedSolverResult: norm } : proj));
          }
        } catch (err: any) {
          onRowUpdate(c.id, {
            status: 'Error',
            resultSummary: err?.message || 'Execution failed',
          });
          throw err;
        }
      }
    },
    [currentProject, setCurrentProject],
  );

  const realTemperatureMatrix = useMemo(
    () => toRealTemperatureMatrix(results?.temperature_matrix),
    [results?.temperature_matrix],
  );

  return {
    results,
    realTemperatureMatrix,
    solverJobStatus,
    setSolverJobStatus,
    isSolverRunning,
    solverLogs,
    appendSolverLog,
    solverProgress,
    solverCurrentIteration,
    activeTaskId,
    liveJobTelemetry,
    liveCourant,
    jobWallClockSec,
    lastCompletedDurationSec,
    solverResidualSeries,
    meshStudyRunning,
    meshStudyError,
    consoleTab,
    setConsoleTab,
    consoleIssues,
    clearConsoleIssues,
    recordIssue,
    runSimulation,
    cancelSimulation,
    handleResumeCheckpoint,
    handleApplyDiagnosticFix,
    runMeshStudy,
    handleRunRealWizardBatch,
    resetSolverState,
  };
}
