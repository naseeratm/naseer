import React, { useEffect, useRef, useState } from 'react';
import {
  Play,
  Square,
  Menu,
  Loader2,
  Box,
  Server,
  Cpu,
  ShieldCheck,
  Gauge,
  Languages,
  LogOut,
  Lock,
} from 'lucide-react';
import { JobStatus } from '../types/studio';
import type { ComputeMeteringSummary, EnterpriseSessionActor } from '../hooks/useEnterpriseSession';
import { STUDIO_I18N, StudioLocale } from '../utils/i18n';

export interface HeaderMenuItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  onClick: () => void;
  disabled?: boolean;
  title?: string;
}

export interface HeaderMenuGroup {
  id: string;
  label: string;
  items: HeaderMenuItem[];
}

interface StudioHeaderProps {
  projectTitle?: string | null;
  status: JobStatus;
  progress: number | null;
  canRun: boolean;
  runDisabledReason?: string;
  engineLabel: string;
  menuGroups: HeaderMenuGroup[];
  onRun: () => void;
  onCancel: () => void;
  onHome: () => void;
  onOpenClusterMonitor?: () => void;
  currentUser?: EnterpriseSessionActor | null;
  workspaceId?: string;
  isReadOnlyViewer?: boolean;
  computeMetering?: ComputeMeteringSummary | null;
  onOpenEnterprise?: () => void;
  onSignOut?: () => void;
  locale?: StudioLocale;
  onToggleLocale?: () => void;
}

interface ClusterQuickTelemetry {
  connected: boolean;
  status: string;
  workers_online: number;
  total_cluster_cores: number;
  active_tasks_count: number;
  queued_tasks_count: number;
}

const STATUS_STYLES: Record<JobStatus, { label: string; dot: string; text: string }> = {
  idle: { label: 'Idle', dot: 'bg-slate-500', text: 'text-slate-400' },
  queued: { label: 'Queued', dot: 'bg-amber-400', text: 'text-amber-300' },
  running: { label: 'Running', dot: 'bg-sky-400', text: 'text-sky-300' },
  completed: { label: 'Completed', dot: 'bg-emerald-400', text: 'text-emerald-300' },
  failed: { label: 'Failed', dot: 'bg-red-500', text: 'text-red-300' },
  cancelled: { label: 'Cancelled', dot: 'bg-orange-400', text: 'text-orange-300' },
};

export const StudioHeader: React.FC<StudioHeaderProps> = ({
  projectTitle,
  status,
  progress,
  canRun,
  runDisabledReason,
  engineLabel,
  menuGroups,
  onRun,
  onCancel,
  onHome,
  onOpenClusterMonitor,
  currentUser = null,
  workspaceId = 'ws-default',
  isReadOnlyViewer = false,
  computeMetering = null,
  onOpenEnterprise,
  onSignOut,
  locale = 'en',
  onToggleLocale,
}) => {
  const tr = STUDIO_I18N[locale];
  const [menuOpen, setMenuOpen] = useState(false);
  const [clusterInfo, setClusterInfo] = useState<ClusterQuickTelemetry | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const isRunning = status === 'queued' || status === 'running';
  const statusStyle = STATUS_STYLES[status];

  useEffect(() => {
    let active = true;
    const fetchCluster = async () => {
      try {
        const res = await fetch('/api/cluster/status');
        if (!res.ok) return;
        const data = await res.json();
        if (active && data) {
          setClusterInfo({
            connected: Boolean(data.connected),
            status: String(data.status || 'DEGRADED'),
            workers_online: Number(data.workers_online || 0),
            total_cluster_cores: Number(data.total_cluster_cores || data.host_cpu_cores || 1),
            active_tasks_count: Number(data.active_tasks_count || 0),
            queued_tasks_count: Number(data.queued_tasks_count || 0),
          });
        }
      } catch {
        // Keep last state silently
      }
    };
    fetchCluster();
    const timer = window.setInterval(fetchCluster, 8000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [status]);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const clusterOnline = Boolean(clusterInfo?.connected && clusterInfo.workers_online > 0);

  return (
    <header className="relative z-30 flex h-11 shrink-0 items-center gap-3 border-b border-slate-800 bg-slate-950 px-3 print:hidden">
      <button onClick={onHome} className="flex shrink-0 items-center gap-2 whitespace-nowrap pr-2 text-left" title="Back to start page">
        <span className="flex h-6 w-6 items-center justify-center rounded bg-gradient-to-br from-sky-500 to-indigo-600 shadow shadow-sky-500/30">
          <Box className="h-3.5 w-3.5 text-white" />
        </span>
        <span className="text-[13px] font-semibold tracking-wide text-slate-100 flex items-center gap-2">
          NASEER <span className="font-normal text-slate-400">Universal CAE Studio</span>
          <span className="hidden xl:inline-block px-1.5 py-0.5 text-[9.5px] font-mono tracking-wider text-sky-300 bg-sky-950/70 border border-sky-800/60 rounded">Simulation & Consultancy Hub</span>
        </span>
      </button>

      <div className="relative" ref={menuRef}>
        <button
          onClick={() => setMenuOpen((open) => !open)}
          className={`flex h-7 items-center gap-1.5 rounded border px-2 text-[11px] font-medium transition-colors ${
            menuOpen
              ? 'border-sky-500/60 bg-sky-500/10 text-sky-200'
              : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-slate-600 hover:text-white'
          }`}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
        >
          <Menu className="h-3.5 w-3.5" />
          {tr.menuProject}
        </button>
        {menuOpen && (
          <div
            role="menu"
            className="absolute left-0 top-9 z-50 max-h-[80vh] w-64 overflow-y-auto rounded-md border border-slate-700 bg-slate-900 py-1 shadow-2xl shadow-black/60"
          >
            {menuGroups.map((group) => (
              <div key={group.id} className="border-b border-slate-800 py-1 last:border-b-0">
                <div className="px-3 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  {group.label}
                </div>
                {group.items.map((item) => (
                  <button
                    key={item.id}
                    role="menuitem"
                    disabled={item.disabled}
                    title={item.title || item.label}
                    onClick={() => {
                      setMenuOpen(false);
                      item.onClick();
                    }}
                    className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left text-[12px] text-slate-300 hover:bg-slate-800 hover:text-white disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent"
                  >
                    <span className="flex items-center gap-2 truncate">
                      <span className="flex h-4 w-4 shrink-0 items-center justify-center text-slate-400">{item.icon}</span>
                      <span className="truncate">{item.label}</span>
                    </span>
                    {item.disabled && (
                      <span className="text-[9.5px] font-mono text-slate-500 shrink-0 bg-slate-800/80 px-1 py-0.2 rounded border border-slate-700/50">
                        Requires Project
                      </span>
                    )}
                  </button>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="mx-1 hidden h-5 w-px bg-slate-800 md:block" />
      <div className="hidden min-w-0 flex-1 items-center gap-2 text-[12px] md:flex">
        <span className="truncate text-slate-300" title={projectTitle || undefined}>
          {projectTitle || 'No active project'}
        </span>
      </div>

      <div className="ml-auto flex shrink-0 items-center gap-2 whitespace-nowrap">
        <span className="hidden text-[11px] text-slate-500 2xl:inline">{engineLabel}</span>

        {computeMetering && onOpenEnterprise && (
          <button
            type="button"
            onClick={onOpenEnterprise}
            title={`Compute Core-Hours (${computeMetering.plan_tier.toUpperCase()} Plan): ${computeMetering.core_hours_used_month.toFixed(2)} / ${computeMetering.monthly_core_hours_limit} Core-Hrs`}
            className={`hidden h-7 items-center gap-1.5 rounded border px-2 text-[11px] font-mono tabular-nums transition-colors lg:flex ${
              computeMetering.quota_exceeded
                ? 'border-red-500/50 bg-red-950/40 text-red-200'
                : 'border-indigo-500/35 bg-indigo-950/30 text-indigo-200 hover:border-indigo-400/60'
            }`}
          >
            <Gauge className="h-3.5 w-3.5 text-indigo-400" />
            <span>
              {computeMetering.core_hours_used_month.toFixed(2)}/{computeMetering.monthly_core_hours_limit} CH
            </span>
          </button>
        )}

        {onOpenClusterMonitor && (
          <button
            type="button"
            onClick={onOpenClusterMonitor}
            title="Open HPC Cluster Telemetry, Parallel Workers & Cloud Scaling Setup"
            className={`flex h-7 items-center gap-1.5 rounded border px-2 text-[11px] font-mono tabular-nums transition-colors ${
              clusterOnline
                ? 'border-emerald-500/40 bg-emerald-950/30 text-emerald-300 hover:bg-emerald-950/60'
                : 'border-slate-700 bg-slate-900 text-slate-300 hover:border-sky-500/50 hover:text-sky-200'
            }`}
          >
            <Server className={`h-3.5 w-3.5 ${clusterOnline ? 'text-emerald-400' : 'text-sky-400'}`} />
            <span>
              Workers: {clusterInfo ? clusterInfo.workers_online : 0}
            </span>
            <span aria-hidden="true" className="text-slate-600">·</span>
            <Cpu className="h-3 w-3 text-sky-400" />
            <span>
              {clusterInfo ? clusterInfo.total_cluster_cores : 4} Cores
            </span>
            {clusterInfo && (clusterInfo.active_tasks_count > 0 || clusterInfo.queued_tasks_count > 0) && (
              <>
                <span aria-hidden="true" className="text-slate-600">·</span>
                <span className="text-amber-300">
                  Jobs: {clusterInfo.active_tasks_count + clusterInfo.queued_tasks_count}
                </span>
              </>
            )}
          </button>
        )}

        {onOpenEnterprise && (
          <div className="hidden items-center gap-1 xl:flex">
            <button
              type="button"
              onClick={onOpenEnterprise}
              title={
                currentUser?.authenticated
                  ? `${currentUser.full_name} (${currentUser.email}) · Workspace: ${workspaceId} · Role: ${currentUser.role}`
                  : `Workspace: ${workspaceId} · Click to manage Enterprise RBAC, Quotas & Billing`
              }
              className={`flex h-7 items-center gap-1.5 rounded border px-2 text-[11px] transition-colors ${
                isReadOnlyViewer
                  ? 'border-amber-500/40 bg-amber-950/30 text-amber-200'
                  : 'border-slate-700 bg-slate-900 text-slate-200 hover:border-sky-500/50'
              }`}
            >
              {isReadOnlyViewer ? (
                <Lock className="h-3 w-3 text-amber-400" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />
              )}
              <span className="max-w-[115px] truncate font-medium">
                {currentUser?.authenticated ? currentUser.email.split('@')[0] : workspaceId}
              </span>
              <span className="rounded bg-slate-800 px-1 py-0.2 font-mono text-[9.5px] uppercase text-slate-300">
                {isReadOnlyViewer ? tr.readOnlyViewer : currentUser?.role || 'local'}
              </span>
            </button>
            {currentUser?.authenticated && onSignOut && (
              <button
                type="button"
                onClick={onSignOut}
                title="Sign out of Enterprise session"
                className="flex h-7 w-7 items-center justify-center rounded border border-slate-700 bg-slate-900 text-slate-400 hover:border-rose-500/50 hover:text-rose-300"
              >
                <LogOut className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}

        {onToggleLocale && (
          <button
            type="button"
            onClick={onToggleLocale}
            title="Switch interface language (English / العربية)"
            className="flex h-7 items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 text-[11px] font-semibold text-slate-300 transition-colors hover:border-sky-500/50 hover:text-white"
          >
            <Languages className="h-3.5 w-3.5 text-sky-400" />
            <span>{locale === 'en' ? 'عربي' : 'EN'}</span>
          </button>
        )}

        <div className="flex items-center gap-2 rounded border border-slate-800 bg-slate-900 px-2 py-1" aria-live="polite">
          <span className={`h-2 w-2 rounded-full ${statusStyle.dot}`} />
          <span className={`text-[11px] font-medium ${statusStyle.text}`}>{statusStyle.label}</span>
          {isRunning && typeof progress === 'number' && (
            <span className="font-mono text-[10px] text-slate-400">{Math.round(progress)}%</span>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            onClick={onRun}
            disabled={!canRun || isRunning || isReadOnlyViewer}
            title={
              isReadOnlyViewer
                ? 'Viewer role is read-only — Engineer or Admin role required to run simulations'
                : !canRun
                  ? runDisabledReason
                  : tr.runSimulation
            }
            className="flex h-7 items-center gap-1.5 rounded bg-gradient-to-b from-emerald-500 to-emerald-600 px-3 text-[12px] font-semibold text-white shadow shadow-emerald-900/50 ring-1 ring-emerald-400/40 transition hover:from-emerald-400 hover:to-emerald-600 active:translate-y-px disabled:cursor-not-allowed disabled:from-slate-700 disabled:to-slate-700 disabled:text-slate-400 disabled:shadow-none disabled:ring-slate-600"
          >
            {isRunning ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5 fill-current" />}
            {tr.runSimulation}
          </button>
          <button
            onClick={onCancel}
            disabled={!isRunning || isReadOnlyViewer}
            title="Cancel the running simulation"
            className="flex h-7 items-center gap-1.5 rounded border border-red-500/40 bg-red-500/10 px-3 text-[12px] font-semibold text-red-300 transition hover:bg-red-500/20 active:translate-y-px disabled:cursor-not-allowed disabled:border-slate-700 disabled:bg-slate-900 disabled:text-slate-600"
          >
            <Square className="h-3.5 w-3.5 fill-current" />
            {tr.cancelSimulation}
          </button>
        </div>
      </div>

      {isRunning && (
        <div className="absolute inset-x-0 bottom-0 h-px overflow-hidden bg-slate-800">
          <div
            className="h-full bg-sky-400 transition-all duration-500"
            style={{ width: `${typeof progress === 'number' ? Math.max(5, progress) : 30}%` }}
          />
        </div>
      )}
    </header>
  );
};
