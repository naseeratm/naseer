import { withEnterpriseAuthHeaders } from './enterpriseAuth';
import { extractApiError, readJson } from './apiError';

export type OptimizationMode = 'bayesian_docker' | 'surrogate_guided' | 'adjoint_openfoam';
export type OptimizationAlgorithm = 'gp_ei' | 'gp_ucb' | 'parego_pareto' | 'optuna_tpe' | 'adjoint_topology';

export interface DesignVariableInput {
  name: string;
  min: number;
  max: number;
  unit?: string;
}

export interface OptimizationObjectiveInput {
  metric: string;
  direction: 'minimize' | 'maximize';
  weight?: number;
}

export interface OptimizationConstraintInput {
  metric: string;
  operator: '<=' | '>=';
  threshold: number;
}

export interface OptimizationConvergencePoint {
  trial_number: number;
  trial_id: string;
  objective_value: number | null;
  best_feasible: number | null;
  feasible: boolean;
}

export interface OptimizationTrialRecord {
  id: string;
  study_id: string;
  workspace_id: string;
  trial_number: number;
  parameters: Record<string, number>;
  outputs: Record<string, number | string>;
  objective_values: Record<string, number>;
  feasible: boolean;
  constraint_violation: number;
  is_pareto_optimal: boolean;
  evaluation_source: 'docker_solver' | 'surrogate_model' | 'adjoint_openfoam';
  linked_task_id: string | null;
  verified_by_docker: boolean;
  acquisition_value: number | null;
  duration_sec: number | null;
  status: string;
  created_at: string | null;
}

export interface OptimizationStudySummary {
  id: string;
  workspace_id: string;
  project_id: string | null;
  name: string;
  task_id: string | null;
  mode: OptimizationMode;
  algorithm: OptimizationAlgorithm;
  surrogate_model_id: string | null;
  status: 'QUEUED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED';
  design_variables: DesignVariableInput[];
  objectives: OptimizationObjectiveInput[];
  constraints: OptimizationConstraintInput[];
  max_trials: number;
  completed_trials: number;
  best_trial_id: string | null;
  pareto_trial_ids: string[];
  summary: {
    feasible_count?: number;
    hypervolume_2d?: number | null;
    convergence?: OptimizationConvergencePoint[];
    pareto_points?: Array<{
      trial_id: string;
      trial_number: number;
      parameters: Record<string, number>;
      outputs: Record<string, number>;
      objective_values: Record<string, number>;
    }>;
    surrogate_name?: string;
    surrogate_sha256?: string;
    adjoint_result?: {
      initial_objective?: number | null;
      final_objective?: number | null;
      improvement_pct?: number | null;
      cycle_count?: number;
      case_directory?: string;
      primal_iterations?: number;
      adjoint_iterations?: number;
    };
  };
  error: string | null;
  created_by: string;
  created_at: string | null;
  updated_at: string | null;
  trials?: OptimizationTrialRecord[];
  best_trial?: OptimizationTrialRecord | null;
}

export interface OptimizationHealthCapabilities {
  adjoint_optimisation_ready: boolean;
  optuna_available: boolean;
}

export async function fetchOptimizationCapabilities(): Promise<OptimizationHealthCapabilities> {
  try {
    const res = await fetch('/api/health', { headers: withEnterpriseAuthHeaders() });
    const data = await readJson(res);
    return {
      adjoint_optimisation_ready: Boolean(
        data?.adjoint_optimisation_ready ||
          data?.solvers?.adjoint_optimisation_ready ||
          data?.solvers?.openfoam_adjoint_optimisation?.available,
      ),
      optuna_available: Boolean(data?.optuna_available),
    };
  } catch {
    return { adjoint_optimisation_ready: false, optuna_available: false };
  }
}

export async function fetchOptimizationStudies(projectId?: string): Promise<OptimizationStudySummary[]> {
  const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
  const res = await fetch(`/api/optimization/studies${qs}`, {
    headers: withEnterpriseAuthHeaders(),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Failed to list optimization studies (${res.status})`));
  }
  return Array.isArray(data?.studies) ? (data.studies as OptimizationStudySummary[]) : [];
}

export async function fetchOptimizationStudyDetail(studyId: string): Promise<OptimizationStudySummary> {
  const res = await fetch(`/api/optimization/studies/${encodeURIComponent(studyId)}`, {
    headers: withEnterpriseAuthHeaders(),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Failed to load study details (${res.status})`));
  }
  return data.study as OptimizationStudySummary;
}

export async function createOptimizationStudy(payload: {
  name: string;
  mode: 'bayesian_docker' | 'surrogate_guided';
  algorithm: 'gp_ei' | 'gp_ucb' | 'parego_pareto' | 'optuna_tpe';
  surrogate_model_id?: string | null;
  project_id?: string | null;
  design_variables: DesignVariableInput[];
  objectives: OptimizationObjectiveInput[];
  constraints: OptimizationConstraintInput[];
  max_trials: number;
  base_payload?: Record<string, unknown>;
}): Promise<{ study: OptimizationStudySummary; task_id?: string }> {
  const res = await fetch('/api/optimization/studies', {
    method: 'POST',
    headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Failed to launch optimization study (${res.status})`));
  }
  return { study: data.study as OptimizationStudySummary, task_id: data.task_id };
}

export async function launchAdjointOptimization(payload: {
  name: string;
  project_id?: string | null;
  objective_type: 'PtLoss' | 'drag';
  manager_mode: 'singleRun' | 'steadyOptimisation';
  domain_length: number;
  domain_height: number;
  inlet_velocity: number;
  n_primal_iters: number;
  n_adjoint_iters: number;
  n_design_cycles: number;
}): Promise<{ study: OptimizationStudySummary; task_id: string }> {
  const res = await fetch('/api/optimization/adjoint', {
    method: 'POST',
    headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Failed to dispatch OpenFOAM adjoint job (${res.status})`));
  }
  return { study: data.study as OptimizationStudySummary, task_id: data.task_id };
}

export async function verifyBestOptimizationTrial(
  studyId: string,
  payload: { trial_id?: string; base_payload?: Record<string, unknown>; execution_mode?: 'celery' | 'direct' } = {},
): Promise<{ task_id: string; trial_id: string; status: string }> {
  const res = await fetch(`/api/optimization/studies/${encodeURIComponent(studyId)}/verify-best`, {
    method: 'POST',
    headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Failed to dispatch Docker verification (${res.status})`));
  }
  return { task_id: data.task_id, trial_id: data.trial_id, status: data.status };
}

export async function deleteOptimizationStudy(studyId: string): Promise<void> {
  const res = await fetch(`/api/optimization/studies/${encodeURIComponent(studyId)}`, {
    method: 'DELETE',
    headers: withEnterpriseAuthHeaders(),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Failed to delete optimization study (${res.status})`));
  }
}
