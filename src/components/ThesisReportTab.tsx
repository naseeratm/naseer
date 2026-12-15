import React, { useMemo, useState } from 'react';
import { AlertTriangle, FileCode, FileSpreadsheet, FileText, Globe, Printer, FileX } from 'lucide-react';
import { ThesisProject } from '../types/thesis';
import {
  REPORT_CSS,
  buildInlineAssets,
  buildRealReport,
  exportToCSV,
  exportToJournalHTML,
  exportToLatex,
  exportToWordDocument,
  hasRealSimulationRun,
  renderReportBody,
} from '../utils/exporter';

import { StudioLocale } from '../utils/i18n';
import { sanitizeReportHtml } from '../utils/htmlSanitizer';

interface ThesisReportTabProps {
  project: ThesisProject;
  onPrint: () => void;
  locale?: StudioLocale;
}

const buttonBase =
  'flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40';

// The report shown (and printed) here is rendered by the same code as the exported Word/HTML files,
// from the stored backend run only.
export const ThesisReportTab: React.FC<ThesisReportTabProps> = ({ project, onPrint, locale = 'en' }) => {
  const isAr = locale === 'ar';
  const [exportError, setExportError] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [reportFormat, setReportFormat] = useState<'industrial' | 'academic'>('industrial');
  const hasRun = hasRealSimulationRun(project);

  const reportHtml = useMemo(() => {
    try {
      const report = buildRealReport(project);
      return renderReportBody(report, buildInlineAssets(report));
    } catch (e) {
      console.error('Error compiling engineering simulation report:', e);
      return null;
    }
  }, [project]);

  const runExport = async (action: () => void | Promise<void>) => {
    if (isExporting) return;
    setExportError(null); setIsExporting(true);
    try {
      await action();
    } catch (error) {
      setExportError(error instanceof Error ? error.message : isAr ? 'فشل التصدير' : 'Export failed');
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div dir="ltr" className="mx-auto max-w-5xl space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-800 bg-slate-900/80 px-4 py-3 print:hidden">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-[13px] font-semibold text-slate-100">
              {reportFormat === 'industrial'
                ? hasRun
                  ? 'Certified Engineering Simulation & Design Verification Report (ASME V&V 20)'
                  : 'Engineering Simulation Specification & Pre-Run Verification Dossier'
                : hasRun
                  ? 'Certified Academic Research Monograph'
                  : 'Academic Research Monograph (Pre-Run Framework)'}
            </h2>
            <span
              className={`px-2 py-0.5 rounded text-[10px] font-semibold ${
                hasRun
                  ? 'bg-emerald-500/10 text-emerald-300 border border-emerald-500/20'
                  : 'bg-amber-500/10 text-amber-300 border border-amber-500/20'
              }`}
            >
              {hasRun ? 'Solved & Certified' : 'Pre-Run Dossier'}
            </span>
          </div>
          <p className="text-[11px] text-slate-400">
            {reportFormat === 'industrial'
              ? hasRun
                ? 'Audit-grade industrial simulation report with solved solver fields, GCI mesh verification, boundary audit, and compliance summary.'
                : 'Governing physics equations, turbulence/material justifications, boundary audit, and verification checklist ready for engineering review.'
              : 'Extended academic monograph format including governing derivations, y+ physics justification, and technical Q&A review notes.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex rounded-lg border border-slate-700 bg-slate-950 p-0.5 text-[11px]">
            <button
              type="button"
              onClick={() => setReportFormat('industrial')}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                reportFormat === 'industrial'
                  ? 'bg-sky-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Industrial B2B
            </button>
            <button
              type="button"
              onClick={() => setReportFormat('academic')}
              className={`rounded-md px-2.5 py-1 font-medium transition ${
                reportFormat === 'academic'
                  ? 'bg-indigo-600 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Academic
            </button>
          </div>
          <button type="button" disabled={isExporting} onClick={onPrint} className={`${buttonBase} bg-amber-500 text-slate-950 hover:bg-amber-400`}>
            <Printer className="h-3.5 w-3.5" /> {isAr ? 'طباعة / PDF' : 'Print / PDF'}
          </button>
          <button type="button" disabled={isExporting} onClick={() => runExport(() => exportToWordDocument(project))} className={`${buttonBase} bg-sky-600 text-white hover:bg-sky-500`}>
            <FileText className="h-3.5 w-3.5" /> {isAr ? 'وورد (.doc)' : 'Word (.doc)'}
          </button>
          <button type="button" disabled={isExporting} onClick={() => runExport(() => exportToJournalHTML(project))} className={`${buttonBase} bg-indigo-600 text-white hover:bg-indigo-500`}>
            <Globe className="h-3.5 w-3.5" /> HTML
          </button>
          <button type="button" disabled={isExporting} onClick={() => runExport(() => exportToLatex(project))} className={`${buttonBase} border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700`}>
            <FileCode className="h-3.5 w-3.5" /> LaTeX
          </button>
          <button type="button" disabled={isExporting} onClick={() => runExport(() => exportToCSV(project))} className={`${buttonBase} bg-emerald-700 text-white hover:bg-emerald-600`}>
            <FileSpreadsheet className="h-3.5 w-3.5" /> CSV
          </button>
        </div>
      </div>

      {!hasRun && (
        <div
          dir={isAr ? 'rtl' : 'ltr'}
          className="rounded-lg border border-sky-500/30 bg-sky-950/40 px-4 py-2.5 text-xs text-sky-200 print:hidden flex items-center justify-between"
        >
          <span>
            {isAr ? (
              <>
                <strong>ملف التحقق التصميمي المبدئي (Pre-Run Verification Dossier) جاهز الآن:</strong> يتضمن التقرير معادلات الحفظ، مبررات نموذج الاضطراب، تدقيق الشروط الحدية، واستقلالية الشبكة. لتضمين مصفوفات المحاكاة الحقيقية وسجلات التقارب، اضغط على <strong>Run Simulation</strong> في الشريط العلوي.
              </>
            ) : (
              <>
                <strong>Pre-Run Verification Dossier ready:</strong> includes governing conservation equations, turbulence model rationale, boundary condition audit, and mesh independence plan. To embed live solver field matrices and convergence logs, click <strong>Run Simulation</strong> in the top toolbar.
              </>
            )}
          </span>
        </div>
      )}

      {exportError && (
        <div role="alert" className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-950/40 px-3 py-2 text-[12px] text-red-200 print:hidden">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span className="whitespace-pre-wrap break-words">{exportError}</span>
        </div>
      )}

      {reportHtml ? (
        <>
          <style>{REPORT_CSS}</style>
          <div
            className="rounded-lg bg-white px-10 py-9 shadow-2xl shadow-black/40 print:rounded-none print:p-0 print:shadow-none"
            dangerouslySetInnerHTML={{ __html: sanitizeReportHtml(reportHtml) }}
          />
        </>
      ) : (
        <div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-slate-700 bg-slate-900/50 px-6 py-14 text-center">
          <FileX className="h-7 w-7 text-slate-600" />
          <p className="text-[13px] font-medium text-slate-300">No completed simulation run for this project</p>
          <p className="max-w-md text-[11.5px] text-slate-500">
            Run a simulation from the header. When the backend job completes, this report is generated from its real parameters,
            results, convergence data and logs.
          </p>
        </div>
      )}
    </div>
  );
};
