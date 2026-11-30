import { withEnterpriseAuthHeaders } from './enterpriseAuth';
import { extractApiError, readJson } from './apiError';

export type SurrogateKernel = 'matern52' | 'rbf';

export interface SurrogateFeatureSpec {
  name: string;
  unit: string;
  category?: 'physics' | 'mesh_quality';
  min: number;
  max: number;
  mean: number;
  std: number;
}

export interface SurrogateTargetSpec {
  name: string;
  unit: string;
}

export interface SurrogateLoocvMetrics {
  loocv_r2: number;
  loocv_rmse: number;
  loocv_mae: number;
  loocv_nrmse_pct: number;
  calibration_coverage_95: number;
  ard_sensitivity?: Record<string, number>;
}

export interface SurrogateCandidateJob {
  task_id: string;
  project_id: string;
  physics_type: string;
  solver: string;
  completed_at: string | null;
  parameters: Record<string, number>;
  mesh_quality?: Record<string, number>;
  outputs: Record<string, number>;
}

export interface SurrogateAvailableFeature {
  name: string;
  unit: string;
  category?: 'physics' | 'mesh_quality';
  sample_count: number;
  min?: number;
  max?: number;
  has_variance?: boolean;
}

export interface SurrogateCandidatesResponse {
  workspace_id: string;
  completed_job_count: number;
  minimum_required_samples: number;
  ready_to_train: boolean;
  available_features: SurrogateAvailableFeature[];
  available_targets: Array<{ name: string; unit: string; sample_count: number }>;
  candidates: SurrogateCandidateJob[];
}

export interface SurrogatePredictionEntry {
  mean: number;
  std: number;
  ci95_low: number;
  ci95_high: number;
  unit: string;
}

export interface SurrogatePredictResponse {
  model_id: string;
  model_name: string;
  kernel: SurrogateKernel;
  sha256: string;
  predictions: Record<string, SurrogatePredictionEntry>;
  query_parameters: Record<string, number>;
  in_domain: boolean;
  extrapolation_ratio: number;
  extrapolation_warning: string | null;
  inference_time_ms: number;
}

export interface SurrogateResponseSurface {
  model_id: string;
  x_param: string;
  y_param: string;
  target_metric: string;
  x_unit: string;
  y_unit: string;
  target_unit: string;
  grid_size: number;
  x_values: number[];
  y_values: number[];
  mean_grid: number[][];
  std_grid: number[][];
  min_mean: number;
  max_mean: number;
  max_std: number;
  training_points_2d: Array<{ x: number; y: number; target: number }>;
}

export interface SurrogateVerificationComparison {
  predicted_mean: number;
  actual: number;
  abs_error: number;
  rel_error_pct: number;
  within_95_ci: boolean;
  ci95_low: number;
  ci95_high: number;
}

export interface SurrogateVerificationRecord {
  id: string;
  model_id: string;
  workspace_id: string;
  task_id: string;
  query_parameters: Record<string, number>;
  predicted: Record<string, SurrogatePredictionEntry>;
  actual: Record<string, number> | null;
  comparison: Record<string, SurrogateVerificationComparison> | { error?: string } | null;
  status: 'PENDING' | 'VERIFIED' | 'FAILED';
  augmented_into_model: boolean;
  created_at: string | null;
  updated_at: string | null;
}

export interface SurrogateModelSummary {
  id: string;
  workspace_id: string;
  project_id: string | null;
  name: string;
  physics_type: string;
  kernel: SurrogateKernel;
  input_features: SurrogateFeatureSpec[];
  target_metrics: SurrogateTargetSpec[];
  training_task_ids: string[];
  sample_count: number;
  metrics: Record<string, SurrogateLoocvMetrics>;
  sha256: string;
  created_by: string;
  created_at: string | null;
  updated_at: string | null;
  verifications?: SurrogateVerificationRecord[];
  excluded_by_quality_gate?: Array<{ task_id: string; reason: string }>;
}

export interface VerifyPointDispatchResponse {
  verification_id: string;
  task_id: string;
  predicted: Record<string, SurrogatePredictionEntry>;
  query_parameters: Record<string, number>;
  in_domain: boolean;
  extrapolation_ratio: number;
  extrapolation_warning: string | null;
  status: string;
}

export async function fetchSurrogateCandidates(projectId?: string): Promise<SurrogateCandidatesResponse> {
  const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
  const res = await fetch(`/api/surrogate/candidates${qs}`, {
    headers: withEnterpriseAuthHeaders(),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Failed to load real training candidates (${res.status})`));
  }
  return data as SurrogateCandidatesResponse;
}

export async function fetchSurrogateModels(projectId?: string): Promise<SurrogateModelSummary[]> {
  const qs = projectId ? `?project_id=${encodeURIComponent(projectId)}` : '';
  const res = await fetch(`/api/surrogate/models${qs}`, {
    headers: withEnterpriseAuthHeaders(),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Failed to load surrogate models (${res.status})`));
  }
  return Array.isArray(data?.models) ? (data.models as SurrogateModelSummary[]) : [];
}

export async function fetchSurrogateModelDetail(modelId: string): Promise<SurrogateModelSummary> {
  const res = await fetch(`/api/surrogate/models/${encodeURIComponent(modelId)}`, {
    headers: withEnterpriseAuthHeaders(),
  });
  const data = await readJson(res);
  if (!res.ok || !data?.model) {
    throw new Error(extractApiError(data, `Failed to fetch surrogate model (${res.status})`));
  }
  return data.model as SurrogateModelSummary;
}

export async function trainSurrogateModel(payload: {
  name: string;
  input_features: string[];
  target_metrics: string[];
  kernel: SurrogateKernel;
  job_ids?: string[];
  project_id?: string;
  physics_type?: string;
  max_skewness_limit?: number | null;
  min_orthogonal_quality_limit?: number | null;
}): Promise<SurrogateModelSummary> {
  const res = await fetch('/api/surrogate/train', {
    method: 'POST',
    headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const data = await readJson(res);
  if (!res.ok || !data?.model) {
    throw new Error(extractApiError(data, `Surrogate training failed (${res.status})`));
  }
  return data.model as SurrogateModelSummary;
}

export async function deleteSurrogateModel(modelId: string): Promise<void> {
  const res = await fetch(`/api/surrogate/models/${encodeURIComponent(modelId)}`, {
    method: 'DELETE',
    headers: withEnterpriseAuthHeaders(),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Failed to delete surrogate model (${res.status})`));
  }
}

export async function predictSurrogatePoint(
  modelId: string,
  parameters: Record<string, number>,
): Promise<SurrogatePredictResponse> {
  const res = await fetch(`/api/surrogate/models/${encodeURIComponent(modelId)}/predict`, {
    method: 'POST',
    headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ parameters }),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Prediction failed (${res.status})`));
  }
  return data as SurrogatePredictResponse;
}

export async function fetchSurrogateResponseSurface(
  modelId: string,
  payload: {
    x_param: string;
    y_param: string;
    target_metric: string;
    fixed_params: Record<string, number>;
    grid_size?: number;
  },
): Promise<SurrogateResponseSurface> {
  const res = await fetch(`/api/surrogate/models/${encodeURIComponent(modelId)}/response-surface`, {
    method: 'POST',
    headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Response surface failed (${res.status})`));
  }
  return data as SurrogateResponseSurface;
}

export async function verifySurrogatePointLive(
  modelId: string,
  payload: {
    parameters: Record<string, number>;
    base_payload?: Record<string, unknown>;
    execution_mode?: 'celery' | 'direct';
  },
): Promise<VerifyPointDispatchResponse> {
  const res = await fetch(`/api/surrogate/models/${encodeURIComponent(modelId)}/verify-point`, {
    method: 'POST',
    headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(payload),
  });
  const data = await readJson(res);
  if (!res.ok) {
    throw new Error(extractApiError(data, `Verification dispatch failed (${res.status})`));
  }
  return data as VerifyPointDispatchResponse;
}

export async function fetchSurrogateVerification(
  modelId: string,
  verificationId: string,
): Promise<SurrogateVerificationRecord> {
  const res = await fetch(
    `/api/surrogate/models/${encodeURIComponent(modelId)}/verifications/${encodeURIComponent(verificationId)}`,
    {
      headers: withEnterpriseAuthHeaders(),
    },
  );
  const data = await readJson(res);
  if (!res.ok || !data?.verification) {
    throw new Error(extractApiError(data, `Failed to load verification (${res.status})`));
  }
  return data.verification as SurrogateVerificationRecord;
}

export async function augmentSurrogateWithVerification(
  modelId: string,
  verificationId: string,
): Promise<{ model: SurrogateModelSummary; verification: SurrogateVerificationRecord; already_augmented?: boolean }> {
  const res = await fetch(
    `/api/surrogate/models/${encodeURIComponent(modelId)}/verifications/${encodeURIComponent(verificationId)}/augment`,
    {
      method: 'POST',
      headers: withEnterpriseAuthHeaders(),
    },
  );
  const data = await readJson(res);
  if (!res.ok || !data?.model) {
    throw new Error(extractApiError(data, `Active learning retrain failed (${res.status})`));
  }
  return data as { model: SurrogateModelSummary; verification: SurrogateVerificationRecord; already_augmented?: boolean };
}
