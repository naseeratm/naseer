import { useCallback, useEffect, useRef, useState } from 'react';
import {
  setEnterpriseAuthToken as syncEnterpriseAuthToken,
  withEnterpriseAuthHeaders,
} from '../utils/enterpriseAuth';
import { extractApiError, readJson } from '../utils/apiError';

export type EnterpriseAuthMode = 'local_open' | 'enforced' | 'unknown';

export interface EnterpriseSessionActor {
  sub?: string;
  email: string;
  full_name: string;
  role: 'admin' | 'engineer' | 'viewer';
  workspace_id: string;
  authenticated?: boolean;
}

export interface ClusterHealthSnapshot {
  online: boolean;
  dockerOnline: boolean;
  status: string;
  redisOnline: boolean;
  workerCount: number;
  mpiCores: number;
  mpiCoresPerWorker: number;
  activeTasksCount: number;
  queuedTasksCount: number;
  solverVersions: Record<string, unknown>;
  fsi2WayReady: boolean;
  chtMultiregionReady: boolean;
  lastCheckedAt: string | null;
  offlineReason: string | null;
}

const DEFAULT_CLUSTER_HEALTH: ClusterHealthSnapshot = {
  online: false,
  dockerOnline: false,
  status: 'CHECKING',
  redisOnline: false,
  workerCount: 0,
  mpiCores: 1,
  mpiCoresPerWorker: 1,
  activeTasksCount: 0,
  queuedTasksCount: 0,
  solverVersions: {},
  fsi2WayReady: false,
  chtMultiregionReady: false,
  lastCheckedAt: null,
  offlineReason: null,
};

export interface UseEnterpriseSessionOptions {
  /** Health poll interval in milliseconds (defaults to 15000 ms). */
  healthPollIntervalMs?: number;
  /** Optional callback fired whenever the active auth token or workspace changes. */
  onWorkspaceChange?: (workspaceId: string, token: string | null) => void;
}

export interface ComputeMeteringEntry {
  id: string;
  workspace_id: string;
  task_id: string;
  project_id?: string | null;
  actor_email: string;
  solver_type: string;
  parallel_cores: number;
  wall_clock_sec: number;
  core_hours: number;
  status: string;
  created_at: string;
}

export interface ComputeMeteringSummary {
  workspace_id: string;
  billing_period: string;
  plan_tier: 'starter' | 'pro' | 'enterprise' | string;
  monthly_core_hours_limit: number;
  core_hours_used_month: number;
  core_hours_total: number;
  remaining_core_hours: number;
  percent_used: number;
  quota_exceeded: boolean;
  jobs_metered: number;
  recent_entries: ComputeMeteringEntry[];
}

export interface UseEnterpriseSessionReturn {
  enterpriseAuthToken: string | null;
  setEnterpriseAuthToken: (token: string | null) => void;
  authMode: EnterpriseAuthMode;
  hasUsers: boolean;
  adminPasscodeRequired: boolean;
  currentUser: EnterpriseSessionActor | null;
  workspaceId: string;
  workspaceVersion: number;
  isReadOnlyViewer: boolean;
  sessionLoading: boolean;
  sessionError: string | null;
  clusterHealth: ClusterHealthSnapshot;
  computeMetering: ComputeMeteringSummary | null;
  refreshSession: () => Promise<void>;
  refreshClusterHealth: () => Promise<void>;
  refreshMetering: () => Promise<void>;
  signIn: (email: string, password: string) => Promise<EnterpriseSessionActor>;
  registerUser: (params: {
    email: string;
    fullName: string;
    password: string;
    role?: 'admin' | 'engineer' | 'viewer';
  }) => Promise<Record<string, unknown>>;
  changePassword: (currentPassword: string, newPassword: string) => Promise<void>;
  signOut: () => void;
}

function detectSolverCapability(solvers: Record<string, unknown>, keys: string[]): boolean {
  for (const key of keys) {
    const val = solvers[key];
    if (val === true) return true;
    if (typeof val === 'string' && val.trim() !== '' && !/missing|unavailable|false/i.test(val)) {
      return true;
    }
    if (val && typeof val === 'object') {
      const obj = val as Record<string, unknown>;
      if (obj.available === true || obj.installed === true || obj.ready === true) return true;
    }
  }
  return false;
}

/**
 * Domain hook encapsulating Enterprise RBAC session state (strictly in React memory,
 * never localStorage/sessionStorage) and live Docker/Celery cluster health polling (/api/health).
 */
export function useEnterpriseSession(
  options: UseEnterpriseSessionOptions = {},
): UseEnterpriseSessionReturn {
  const { healthPollIntervalMs = 15_000, onWorkspaceChange } = options;

  // Security invariant: JWT Bearer token lives strictly in React memory.
  const [enterpriseAuthToken, setTokenState] = useState<string | null>(null);
  const [authMode, setAuthMode] = useState<EnterpriseAuthMode>('unknown');
  const [hasUsers, setHasUsers] = useState<boolean>(true);
  const [adminPasscodeRequired, setAdminPasscodeRequired] = useState<boolean>(false);
  const [currentUser, setCurrentUser] = useState<EnterpriseSessionActor | null>(null);
  const [workspaceVersion, setWorkspaceVersion] = useState<number>(0);
  const [sessionLoading, setSessionLoading] = useState<boolean>(false);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [clusterHealth, setClusterHealth] = useState<ClusterHealthSnapshot>(DEFAULT_CLUSTER_HEALTH);
  const [computeMetering, setComputeMetering] = useState<ComputeMeteringSummary | null>(null);

  const onWorkspaceChangeRef = useRef(onWorkspaceChange);
  onWorkspaceChangeRef.current = onWorkspaceChange;
  const lastWorkspaceRef = useRef<string>('ws-default');

  const workspaceId = currentUser?.workspace_id || 'ws-default';
  const isReadOnlyViewer = Boolean(currentUser?.authenticated && currentUser.role === 'viewer');

  const setEnterpriseAuthToken = useCallback((token: string | null) => {
    const normalized = token && token.trim() ? token.trim() : null;
    syncEnterpriseAuthToken(normalized);
    setTokenState(normalized);
    setWorkspaceVersion((v) => v + 1);
  }, []);

  const refreshSession = useCallback(async () => {
    setSessionLoading(true);
    try {
      const [statusRes, meRes] = await Promise.all([
        fetch('/api/enterprise/status', { headers: withEnterpriseAuthHeaders() }),
        fetch('/api/enterprise/auth/me', { headers: withEnterpriseAuthHeaders() }),
      ]);

      if (statusRes.ok) {
        const statusBody = await readJson(statusRes);
        const mode = statusBody?.security?.auth_mode ?? statusBody?.auth_mode;
        if (mode === 'local_open' || mode === 'enforced') {
          setAuthMode(mode);
        }
        if (typeof statusBody?.security?.has_users === 'boolean') {
          setHasUsers(statusBody.security.has_users);
        }
        if (typeof statusBody?.security?.admin_passcode_required === 'boolean') {
          setAdminPasscodeRequired(statusBody.security.admin_passcode_required);
        }
      }

      if (meRes.ok) {
        const meBody = await readJson(meRes);
        const actor = (meBody?.actor ?? meBody?.user ?? meBody) as EnterpriseSessionActor | null;
        if (actor && typeof actor === 'object' && typeof actor.workspace_id === 'string') {
          setCurrentUser(actor);
          if (actor.workspace_id !== lastWorkspaceRef.current) {
            lastWorkspaceRef.current = actor.workspace_id;
            setWorkspaceVersion((v) => v + 1);
            onWorkspaceChangeRef.current?.(actor.workspace_id, enterpriseAuthToken);
          }
        }
        setSessionError(null);
      } else if (meRes.status === 401) {
        setCurrentUser(null);
        setAuthMode((prev) => (prev === 'unknown' ? 'enforced' : prev));
      }
    } catch (err) {
      setSessionError(err instanceof Error ? err.message : 'Unable to reach enterprise session service');
    } finally {
      setSessionLoading(false);
    }
  }, [enterpriseAuthToken]);

  const refreshClusterHealth = useCallback(async () => {
    try {
      const res = await fetch('/api/health', { headers: withEnterpriseAuthHeaders() });
      const data = await readJson(res);
      if (!res.ok || !data || typeof data !== 'object') {
        setClusterHealth((prev) => ({
          ...prev,
          online: false,
          dockerOnline: false,
          status: 'OFFLINE',
          lastCheckedAt: new Date().toISOString(),
          offlineReason: `Health probe returned HTTP ${res.status}`,
        }));
        return;
      }

      const solvers =
        data.solvers && typeof data.solvers === 'object'
          ? (data.solvers as Record<string, unknown>)
          : {};
      const status = String(data.status || 'DEGRADED').toUpperCase();
      const workersOnline = Number(data.workers_online ?? 0);
      const redisOnline = Boolean(data.redis);
      const dockerOnline = status === 'ONLINE' && workersOnline > 0;
      const fsi2WayReady = Boolean(
        data.fsi_2way_ready ??
          solvers.fsi_2way_ready ??
          detectSolverCapability(solvers, ['precice', 'preCICE', 'fsi_2way', 'openfoam_precice']),
      );
      const chtMultiregionReady = Boolean(
        data.cht_multiregion_ready ??
          solvers.cht_multiregion_ready ??
          detectSolverCapability(solvers, ['chtMultiRegionFoam', 'chtMultiRegionSimpleFoam', 'openfoam']),
      );

      setClusterHealth({
        online: status === 'ONLINE' || status === 'API_ONLY_NO_WORKER',
        dockerOnline,
        status,
        redisOnline,
        workerCount: Number.isFinite(workersOnline) ? workersOnline : 0,
        mpiCores: Number(data.total_cluster_cores || data.host_cpu_cores || 1),
        mpiCoresPerWorker: Number(data.mpi_cores_per_worker || 1),
        activeTasksCount: Number(data.active_tasks_count || 0),
        queuedTasksCount: Number(data.queued_tasks_count || 0),
        solverVersions: solvers,
        fsi2WayReady,
        chtMultiregionReady,
        lastCheckedAt: new Date().toISOString(),
        offlineReason: dockerOnline
          ? null
          : status === 'API_ONLY_NO_WORKER'
            ? 'API reachable but no Celery solver workers are online'
            : `Cluster status: ${status}`,
      });
    } catch (err) {
      setClusterHealth((prev) => ({
        ...prev,
        online: false,
        dockerOnline: false,
        status: 'OFFLINE',
        lastCheckedAt: new Date().toISOString(),
        offlineReason: err instanceof Error ? err.message : 'Backend cluster unreachable',
      }));
    }
  }, []);

  const signIn = useCallback(
    async (email: string, password: string): Promise<EnterpriseSessionActor> => {
      setSessionError(null);
      const res = await fetch('/api/enterprise/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      const data = await readJson(res);
      if (!res.ok || !data?.access_token) {
        const msg = extractApiError(data, `Sign-in failed (${res.status})`);
        setSessionError(msg);
        throw new Error(msg);
      }
      const token = String(data.access_token);
      const rawActor = (data.user ?? data.actor) as EnterpriseSessionActor;
      const actor = rawActor ? { ...rawActor, authenticated: true } : rawActor;
      syncEnterpriseAuthToken(token);
      setTokenState(token);
      setHasUsers(true);
      if (actor) {
        setCurrentUser(actor);
        lastWorkspaceRef.current = actor.workspace_id || 'ws-default';
      }
      setWorkspaceVersion((v) => v + 1);
      onWorkspaceChangeRef.current?.(actor?.workspace_id || 'ws-default', token);
      return actor;
    },
    [],
  );

  const registerUser = useCallback(
    async (params: {
      email: string;
      fullName: string;
      password: string;
      role?: 'admin' | 'engineer' | 'viewer';
    }): Promise<Record<string, unknown>> => {
      setSessionError(null);
      const res = await fetch('/api/enterprise/users', {
        method: 'POST',
        headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          email: params.email,
          full_name: params.fullName,
          password: params.password,
          role: params.role ?? 'engineer',
        }),
      });
      const data = await readJson(res);
      if (!res.ok) {
        const msg = extractApiError(data, `User registration failed (${res.status})`);
        setSessionError(msg);
        throw new Error(msg);
      }
      return data as Record<string, unknown>;
    },
    [],
  );

  const refreshMetering = useCallback(async () => {
    try {
      const res = await fetch('/api/enterprise/metering', {
        headers: withEnterpriseAuthHeaders(),
      });
      if (!res.ok) return;
      const data = await readJson(res);
      if (data?.metering && typeof data.metering === 'object') {
        setComputeMetering(data.metering as ComputeMeteringSummary);
      }
    } catch {
      // Keep last known metering state silently when offline
    }
  }, []);

  const changePassword = useCallback(
    async (currentPassword: string, newPassword: string): Promise<void> => {
      const res = await fetch('/api/enterprise/auth/change-password', {
        method: 'POST',
        headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ current_password: currentPassword, new_password: newPassword }),
      });
      const data = await readJson(res);
      if (!res.ok) {
        throw new Error(extractApiError(data, `Password change failed (${res.status})`));
      }
    },
    [],
  );

  const signOut = useCallback(() => {
    const authHeaders = withEnterpriseAuthHeaders();
    if (authHeaders.Authorization) {
      void fetch('/api/enterprise/auth/logout', {
        method: 'POST',
        headers: authHeaders,
      }).catch(() => {});
    }
    syncEnterpriseAuthToken(null);
    setTokenState(null);
    setCurrentUser(null);
    setComputeMetering(null);
    lastWorkspaceRef.current = 'ws-default';
    setWorkspaceVersion((v) => v + 1);
    onWorkspaceChangeRef.current?.('ws-default', null);
  }, []);

  useEffect(() => {
    void refreshSession();
    void refreshMetering();
  }, [enterpriseAuthToken, refreshSession, refreshMetering]);

  useEffect(() => {
    void refreshClusterHealth();
    if (healthPollIntervalMs <= 0) return;
    const timer = window.setInterval(() => {
      void refreshClusterHealth();
    }, healthPollIntervalMs);
    return () => {
      window.clearInterval(timer);
    };
  }, [healthPollIntervalMs, refreshClusterHealth]);

  return {
    enterpriseAuthToken,
    setEnterpriseAuthToken,
    authMode,
    hasUsers,
    adminPasscodeRequired,
    currentUser,
    workspaceId,
    workspaceVersion,
    isReadOnlyViewer,
    sessionLoading,
    sessionError,
    clusterHealth,
    computeMetering,
    refreshSession,
    refreshClusterHealth,
    refreshMetering,
    signIn,
    registerUser,
    changePassword,
    signOut,
  };
}
