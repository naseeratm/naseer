import { withEnterpriseAuthHeaders } from './enterpriseAuth';

export type QueueTierName = 'queue_fast' | 'queue_standard' | 'queue_heavy';

export interface QueueDepthTelemetry {
  available: boolean;
  depths: Record<string, number>;
  limits: Record<string, number>;
  saturated: Record<string, boolean>;
  total_queued: number;
}

export interface PreflightReport {
  allowed: boolean;
  action: string;
  tier: 'fast' | 'standard' | 'heavy' | 'rejected' | string;
  queue: QueueTierName | string;
  physics_type: string;
  is_3d: boolean;
  estimated_cells: number;
  estimated_ram_mb: number;
  recommended_cores: number;
  suggested_min_mesh_size?: number | null;
  warnings: string[];
  recommendations: string[];
  rejection_code?: string | null;
  http_status?: number;
}

export async function requestPreflightEstimate(
  payload: Record<string, unknown>,
  action = 'simulation',
): Promise<PreflightReport | null> {
  try {
    const res = await fetch('/api/preflight-estimate', {
      method: 'POST',
      headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ ...payload, action }),
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (data && data.success && data.preflight) {
      return data.preflight as PreflightReport;
    }
    return null;
  } catch {
    return null;
  }
}

export function formatPreflightOrBackpressureError(
  payload: any,
  status: number,
  retryAfterHeader?: string | null,
): string | null {
  const body = payload?.detail && typeof payload.detail === 'object' ? payload.detail : payload;
  const code = String(body?.code || '');

  if (code === 'QUEUE_SATURATED' || status === 503 && body?.queue) {
    const q = String(body?.queue || 'queue_heavy');
    const depth = Number(body?.depth ?? 0);
    const maxDepth = Number(body?.max_depth ?? 0);
    const retrySec = Number(body?.retry_after_seconds ?? retryAfterHeader ?? 30);
    return `Compute queue "${q}" is saturated (${depth}/${maxDepth} pending jobs). Retry after ${retrySec}s.`;
  }

  if (
    code === 'PREFLIGHT_CELL_LIMIT_EXCEEDED' ||
    code === 'PREFLIGHT_MEMORY_LIMIT_EXCEEDED' ||
    code === 'PREFLIGHT_INVALID_DOMAIN' ||
    code === 'PREFLIGHT_INVALID_MESH_SIZE' ||
    code === 'PREFLIGHT_REJECTED'
  ) {
    const pf: PreflightReport | undefined = body?.preflight;
    const baseMsg = String(body?.error || 'Simulation rejected by Pre-Flight Gatekeeper.');
    if (pf?.suggested_min_mesh_size) {
      return `[${code}] ${baseMsg} (Estimated: ${pf.estimated_cells.toLocaleString()} cells, ${pf.estimated_ram_mb} MB RAM; recommended mesh_size >= ${pf.suggested_min_mesh_size} m)`;
    }
    return `[${code}] ${baseMsg}`;
  }

  return null;
}
