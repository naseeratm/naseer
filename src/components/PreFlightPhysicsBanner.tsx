import React, { useMemo, useState } from 'react';
import {
  ShieldCheck,
  AlertTriangle,
  ShieldAlert,
  Wrench,
  ChevronDown,
  ChevronUp,
  Info,
} from 'lucide-react';
import type { SimulationInputs } from '../types/studio';
import { evaluatePreFlightPhysics } from '../utils/preflightPhysics';
import type { StudioLocale } from '../utils/i18n';

interface PreFlightPhysicsBannerProps {
  inputs: SimulationInputs;
  locale: StudioLocale;
  readOnly?: boolean;
  onApplyPatch: (patch: Partial<SimulationInputs>, label?: string) => void;
}

export const PreFlightPhysicsBanner: React.FC<PreFlightPhysicsBannerProps> = ({
  inputs,
  locale,
  readOnly = false,
  onApplyPatch,
}) => {
  const isAr = locale === 'ar';
  const [expanded, setExpanded] = useState(false);

  const report = useMemo(() => evaluatePreFlightPhysics(inputs), [inputs]);
  const fixableIssues = useMemo(() => report.issues.filter((i) => i.patch), [report.issues]);

  const handleFixAll = () => {
    if (readOnly || fixableIssues.length === 0) return;
    const merged: Partial<SimulationInputs> = {};
    for (const issue of fixableIssues) {
      if (issue.patch) Object.assign(merged, issue.patch);
    }
    onApplyPatch(
      merged,
      isAr
        ? `تم تطبيق ${fixableIssues.length} إصلاحات فيزيائية مسبقة بنجاح.`
        : `Applied ${fixableIssues.length} pre-flight physics fixes.`,
    );
  };

  if (report.issues.length === 0) {
    // Minimal healthy badge strip when physics & mesh checks pass
    const hasMetrics =
      report.metrics.reynolds !== undefined || report.metrics.estimatedCells !== undefined;
    if (!hasMetrics) return null;
    return (
      <div
        dir={isAr ? 'rtl' : 'ltr'}
        className="flex flex-wrap items-center justify-between gap-2 border-b border-emerald-500/20 bg-emerald-950/25 px-4 py-1.5 text-[11px] text-emerald-200"
      >
        <div className="flex items-center gap-2">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
          <span className="font-semibold">
            {isAr ? 'الفحص الفيزيائي قبل التشغيل: سليم وجاهز' : 'Pre-Flight Physics Check: Healthy & Ready'}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-3 font-mono text-[10px] text-emerald-300/90">
          {report.metrics.reynolds !== undefined && (
            <span>Re ≈ {Math.round(report.metrics.reynolds).toLocaleString()}</span>
          )}
          {report.metrics.courant !== undefined && <span>Co ≈ {report.metrics.courant.toFixed(2)}</span>}
          {report.metrics.estimatedCells !== undefined && (
            <span>~{report.metrics.estimatedCells.toLocaleString()} cells</span>
          )}
        </div>
      </div>
    );
  }

  const isCritical = report.status === 'critical';
  const isWarning = report.status === 'warning';
  const barClasses = isCritical
    ? 'border-rose-500/35 bg-rose-950/40 text-rose-100'
    : isWarning
      ? 'border-amber-500/35 bg-amber-950/35 text-amber-100'
      : 'border-sky-500/30 bg-sky-950/30 text-sky-100';

  return (
    <div dir={isAr ? 'rtl' : 'ltr'} className={`border-b px-4 py-2 text-xs ${barClasses}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="flex items-center gap-2 text-start font-semibold hover:opacity-90"
        >
          {isCritical ? (
            <ShieldAlert className="h-4 w-4 shrink-0 text-rose-400" />
          ) : isWarning ? (
            <AlertTriangle className="h-4 w-4 shrink-0 text-amber-400" />
          ) : (
            <Info className="h-4 w-4 shrink-0 text-sky-400" />
          )}
          <span>
            {isAr
              ? `الحارس الفيزيائي قبل التشغيل (${report.issues.length} ${report.issues.length === 1 ? 'ملاحظة' : 'ملاحظات'})`
              : `Pre-Flight Physics Guard (${report.issues.length} ${report.issues.length === 1 ? 'advisory' : 'advisories'})`}
          </span>
          <span className="hidden text-[11px] font-normal opacity-80 sm:inline">
            — {isAr ? report.issues[0].titleAr : report.issues[0].titleEn}
          </span>
          {expanded ? <ChevronUp className="h-3.5 w-3.5" /> : <ChevronDown className="h-3.5 w-3.5" />}
        </button>

        <div className="flex items-center gap-2">
          {!readOnly && fixableIssues.length > 0 && (
            <button
              type="button"
              onClick={handleFixAll}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white transition hover:bg-emerald-500"
            >
              <Wrench className="h-3 w-3" />
              <span>
                {fixableIssues.length > 1
                  ? isAr
                    ? `إصلاح الكل (${fixableIssues.length})`
                    : `Auto-Fix All (${fixableIssues.length})`
                  : isAr
                    ? fixableIssues[0].fixLabelAr || 'إصلاح تلقائي'
                    : fixableIssues[0].fixLabelEn || 'Auto-Fix'}
              </span>
            </button>
          )}
        </div>
      </div>

      {expanded && (
        <div className="mt-2.5 space-y-2 border-t border-white/10 pt-2.5">
          {report.issues.map((issue) => (
            <div
              key={issue.id}
              className="flex flex-col justify-between gap-2 rounded-lg border border-white/10 bg-slate-950/60 px-3 py-2 sm:flex-row sm:items-center"
            >
              <div>
                <div className="font-semibold text-white">
                  {isAr ? issue.titleAr : issue.titleEn}
                </div>
                <div className="mt-0.5 text-[11px] text-slate-300">
                  {isAr ? issue.detailAr : issue.detailEn}
                </div>
              </div>
              {!readOnly && issue.patch && (
                <button
                  type="button"
                  onClick={() =>
                    onApplyPatch(
                      issue.patch!,
                      isAr ? `تم التطبيق: ${issue.fixLabelAr}` : `Applied: ${issue.fixLabelEn}`,
                    )
                  }
                  className="inline-flex shrink-0 items-center gap-1 rounded-md border border-emerald-500/40 bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-200 transition hover:bg-emerald-500/25"
                >
                  <Wrench className="h-3 w-3" />
                  <span>{isAr ? issue.fixLabelAr : issue.fixLabelEn}</span>
                </button>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};