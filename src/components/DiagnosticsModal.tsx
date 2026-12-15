import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Loader2,
  Play,
  RefreshCw,
  ShieldAlert,
  Wrench,
  X,
} from 'lucide-react';
import { withEnterpriseAuthHeaders } from '../utils/enterpriseAuth';

export interface DiagnosticIssue {
  id: string;
  code: string;
  severity: 'critical' | 'warning' | 'info';
  title: string;
  evidence_lines: string[];
  root_cause: string;
  recommendation: string;
  parameter_patch: Record<string, unknown>;
}

export interface DiagnosticParameterDiff {
  field: string;
  current: unknown;
  proposed: unknown;
}

export interface JobDiagnosticsResponse {
  success: boolean;
  task_id: string;
  job_status: string;
  overall_status: 'HEALTHY' | 'WARNING' | 'CRITICAL';
  summary: string;
  issues: DiagnosticIssue[];
  merged_patch: Record<string, unknown>;
  parameter_diff: DiagnosticParameterDiff[];
  can_apply_fix: boolean;
}

interface DiagnosticsModalProps {
  isOpen: boolean;
  taskId: string;
  readOnly?: boolean;
  onClose: () => void;
  locale?: 'en' | 'ar';
  onApplyFix: (taskId: string, customPatch?: Record<string, unknown>) => Promise<void>;
}

function formatPatchValue(val: unknown): string {
  if (val === null || val === undefined) return 'default';
  if (typeof val === 'boolean') return val ? 'true' : 'false';
  if (typeof val === 'number') {
    if (Math.abs(val) > 0 && (Math.abs(val) < 1e-3 || Math.abs(val) >= 1e5)) {
      return val.toExponential(2);
    }
    return String(val);
  }
  return String(val);
}

export const DiagnosticsModal: React.FC<DiagnosticsModalProps> = ({
  isOpen,
  taskId,
  readOnly = false,
  onClose,
  onApplyFix,
  locale = 'en',
}) => {
  const isAr = locale === 'ar';
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<JobDiagnosticsResponse | null>(null);

  const loadDiagnostics = useCallback(async () => {
    if (!taskId) return;
    setLoading(true);
    setError(null);
    try {
      const resp = await fetch(`/api/jobs/${encodeURIComponent(taskId)}/diagnostics`, {
        headers: withEnterpriseAuthHeaders(),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok || data?.success === false) {
        const msg =
          data?.detail?.error ||
          data?.error ||
          `Diagnostics unavailable (HTTP ${resp.status})`;
        throw new Error(String(msg));
      }
      setReport(data as JobDiagnosticsResponse);
    } catch (err: any) {
      setError(err?.message || 'Failed to load solver diagnostics');
    } finally {
      setLoading(false);
    }
  }, [taskId]);

  useEffect(() => {
    if (isOpen && taskId) {
      loadDiagnostics();
    }
  }, [isOpen, taskId, loadDiagnostics]);

  if (!isOpen) return null;

  const handleApplyAndRerun = async () => {
    if (!report?.can_apply_fix || readOnly || applying) return;
    setApplying(true);
    setError(null);
    try {
      await onApplyFix(taskId, report.merged_patch);
      onClose();
    } catch (err: any) {
      setError(err?.message || 'Failed to apply diagnostic fix');
    } finally {
      setApplying(false);
    }
  };

  const statusBadge =
    report?.overall_status === 'HEALTHY'
      ? 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
      : report?.overall_status === 'WARNING'
        ? 'border-amber-500/40 bg-amber-500/15 text-amber-300'
        : 'border-red-500/40 bg-red-500/15 text-red-300';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-label="Closed-Loop Solver Diagnostics"
    >
      <div className="flex max-h-[86vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-slate-700 bg-slate-900 shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Wrench className="h-4 w-4 text-sky-400" />
            <div>
              <h2 className="text-sm font-semibold text-slate-100">
                Closed-Loop Solver Diagnostics & Auto-Remediation
              </h2>
              <p className="font-mono text-[11px] text-slate-400">job: {taskId}</p>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={loadDiagnostics}
              disabled={loading}
              title={isAr ? 'إعادة فحص سجلات الحلّال' : 'Re-scan solver logs'}
              className="rounded-md border border-slate-700 bg-slate-800 p-1.5 text-slate-300 hover:bg-slate-700 disabled:opacity-50"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close diagnostics"
              className="rounded-md p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto p-5">
          {loading && !report && (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-slate-400">
              <Loader2 className="h-4 w-4 animate-spin text-sky-400" />
              <span>Scanning real solver.log, checkMesh.log, Courant & residual histories…</span>
            </div>
          )}

          {error && (
            <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200">
              {error}
            </div>
          )}

          {report && (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-950/70 px-4 py-3">
                <div className="flex items-center gap-2.5">
                  {report.overall_status === 'HEALTHY' ? (
                    <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                  ) : report.overall_status === 'WARNING' ? (
                    <AlertTriangle className="h-5 w-5 text-amber-400" />
                  ) : (
                    <ShieldAlert className="h-5 w-5 text-red-400" />
                  )}
                  <div>
                    <div className="flex items-center gap-2">
                      <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${statusBadge}`}>
                        {report.overall_status}
                      </span>
                      <span className="font-mono text-[11px] text-slate-400">
                        job status: {report.job_status}
                      </span>
                    </div>
                    <p className="mt-1 text-xs text-slate-200">{report.summary}</p>
                  </div>
                </div>
              </div>

              {report.issues.length === 0 ? (
                <div className="flex flex-col items-center justify-center gap-2 rounded-lg border border-emerald-500/20 bg-emerald-500/5 py-8 text-center">
                  <Activity className="h-6 w-6 text-emerald-400" />
                  <p className="text-xs font-medium text-emerald-200">
                    Clean Converged Run — No Numerical Remediation Required
                  </p>
                  <p className="max-w-md text-[11px] text-slate-400">
                    All verified solver logs, residuals, Courant limits, and mesh quality checks passed cleanly.
                  </p>
                </div>
              ) : (
                <div className="space-y-3">
                  {report.issues.map((issue) => (
                    <div
                      key={issue.id}
                      className="rounded-lg border border-slate-800 bg-slate-950/60 p-3.5"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-semibold text-slate-100">{issue.title}</span>
                        <span
                          className={`rounded px-1.5 py-0.5 font-mono text-[10px] uppercase ${
                            issue.severity === 'critical'
                              ? 'bg-red-500/20 text-red-300'
                              : 'bg-amber-500/20 text-amber-300'
                          }`}
                        >
                          {issue.code}
                        </span>
                      </div>
                      <p className="mt-1.5 text-[11.5px] text-slate-300">
                        <span className="font-semibold text-slate-200">Root Cause: </span>
                        {issue.root_cause}
                      </p>
                      <p className="mt-1 text-[11.5px] text-sky-200">
                        <span className="font-semibold text-sky-300">Recommendation: </span>
                        {issue.recommendation}
                      </p>
                      {issue.evidence_lines.length > 0 && (
                        <div className="mt-2.5 rounded border border-slate-800 bg-[#050914] p-2.5 font-mono text-[10.5px] text-slate-300">
                          <div className="mb-1 text-[9.5px] uppercase tracking-wider text-slate-500">
                            Verbatim Solver Evidence
                          </div>
                          {issue.evidence_lines.map((line, idx) => (
                            <div key={idx} className="whitespace-pre-wrap break-words leading-relaxed">
                              {line}
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {report.parameter_diff.length > 0 && (
                <div className="rounded-lg border border-sky-500/30 bg-sky-950/20 p-3.5">
                  <h3 className="mb-2 text-xs font-semibold text-sky-200">
                    Proposed Parameter Patch (Review Before Re-Run)
                  </h3>
                  <div className="overflow-x-auto">
                    <table className="w-full text-left font-mono text-[11px]">
                      <thead>
                        <tr className="border-b border-slate-800 text-[10px] uppercase text-slate-400">
                          <th className="py-1.5 pr-3">Parameter</th>
                          <th className="py-1.5 pr-3">Current</th>
                          <th className="py-1.5 pr-2" />
                          <th className="py-1.5">Proposed Fix</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60">
                        {report.parameter_diff.map((row) => (
                          <tr key={row.field}>
                            <td className="py-1.5 pr-3 text-slate-200">{row.field}</td>
                            <td className="py-1.5 pr-3 text-slate-400">{formatPatchValue(row.current)}</td>
                            <td className="py-1.5 pr-2 text-slate-500">
                              <ArrowRight className="h-3 w-3" />
                            </td>
                            <td className="py-1.5 font-semibold text-emerald-300">
                              {formatPatchValue(row.proposed)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-slate-800 bg-slate-950/60 px-5 py-3">
          <span className="text-[11px] text-slate-400">
            {readOnly
              ? isAr ? 'دور المشاهد: فحص تشخيصي للقراءة فقط.' : 'Viewer role: read-only diagnostics inspection.'
              : 'Approving dispatches a new tracked Docker solver job linked to this parent run.'}
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-slate-700 bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700"
            >
              {isAr ? 'إغلاق' : 'Close'}
            </button>
            <button
              type="button"
              onClick={handleApplyAndRerun}
              disabled={readOnly || applying || !report?.can_apply_fix}
              className="inline-flex items-center gap-1.5 rounded-md bg-sky-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {applying ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
              <span>{isAr ? 'تطبيق الإصلاح وإعادة التشغيل' : 'Apply Fix & Re-Run'}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default DiagnosticsModal;
