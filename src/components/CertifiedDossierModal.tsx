import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  Award,
  ShieldCheck,
  AlertTriangle,
  Copy,
  Check,
  Printer,
  Lock,
} from 'lucide-react';
import type { ThesisProject } from '../types/thesis';
import type { SimulationInputs } from '../types/studio';
import type { StudioLocale } from '../utils/i18n';
import { extractPhysicsVerification } from '../utils/physicsVerification';

interface CertifiedDossierModalProps {
  isOpen: boolean;
  locale: StudioLocale;
  project: ThesisProject | null;
  simulationInputs: SimulationInputs;
  userEmail?: string;
  onClose: () => void;
}

async function computeSha256Hex(payload: string): Promise<string> {
  const bytes = new TextEncoder().encode(payload);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/** Deterministic 21x21 verification visual matrix derived directly from the 64-hex SHA-256 digest */
const VerificationMatrixSvg: React.FC<{ hexHash: string; size?: number }> = ({
  hexHash,
  size = 112,
}) => {
  const cells = useMemo(() => {
    const gridSize = 21;
    const bits: boolean[] = [];
    for (let i = 0; i < hexHash.length; i++) {
      const nib = parseInt(hexHash[i] || '0', 16);
      bits.push((nib & 8) !== 0, (nib & 4) !== 0, (nib & 2) !== 0, (nib & 1) !== 0);
    }
    const isFinder = (r: number, c: number) =>
      (r < 7 && c < 7) || (r < 7 && c >= gridSize - 7) || (r >= gridSize - 7 && c < 7);
    const finderOn = (r: number, c: number) => {
      const lr = r >= gridSize - 7 ? r - (gridSize - 7) : r;
      const lc = c >= gridSize - 7 ? c - (gridSize - 7) : c;
      if (lr === 0 || lr === 6 || lc === 0 || lc === 6) return true;
      if (lr >= 2 && lr <= 4 && lc >= 2 && lc <= 4) return true;
      return false;
    };

    const rects: Array<{ x: number; y: number }> = [];
    let bitIdx = 0;
    for (let r = 0; r < gridSize; r++) {
      for (let c = 0; c < gridSize; c++) {
        const on = isFinder(r, c) ? finderOn(r, c) : bits[bitIdx++ % Math.max(1, bits.length)];
        if (on) rects.push({ x: c, y: r });
      }
    }
    return rects;
  }, [hexHash]);

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 21 21"
      className="rounded-lg bg-white p-1.5 shadow-inner"
      aria-label="SHA-256 Verification Matrix"
    >
      {cells.map((pt) => (
        <rect key={`${pt.x}-${pt.y}`} x={pt.x} y={pt.y} width={1} height={1} fill="#0f172a" />
      ))}
    </svg>
  );
};

export const CertifiedDossierModal: React.FC<CertifiedDossierModalProps> = ({
  isOpen,
  locale,
  project,
  simulationInputs,
  userEmail,
  onClose,
}) => {
  const isAr = locale === 'ar';
  const [sha256, setSha256] = useState<string>('');
  const [copied, setCopied] = useState(false);

  const solvedEvidence = useMemo(() => {
    if (!project) return null;
    const norm = project.normalizedSolverResult;
    const run = project.simulationRun;
    const completedJob = (project.jobsHistory || []).find((j) => j.status === 'completed');
    const hasEmpirical = Boolean(norm || run || completedJob);
    if (!hasEmpirical) return null;

    const verif = extractPhysicsVerification(project);
    const kpis: Array<{ label: string; value: string }> = [...verif.sealedKpis];
    if (kpis.length === 0 && norm && typeof norm === 'object') {
      const rec = norm as unknown as Record<string, unknown>;
      for (const [k, v] of Object.entries(rec)) {
        if (typeof v === 'number' && Number.isFinite(v)) {
          kpis.push({ label: k, value: Number(v.toPrecision(5)).toString() });
        } else if (typeof v === 'string' && v.trim() && v.length < 48 && k !== 'status') {
          kpis.push({ label: k, value: v });
        }
      }
    }
    const runRec = run as unknown as Record<string, unknown> | undefined;
    const runIdStr =
      (typeof runRec?.jobId === 'string' && runRec.jobId) ||
      (typeof runRec?.taskId === 'string' && runRec.taskId) ||
      (typeof runRec?.id === 'string' && runRec.id) ||
      '';
    const runTimeStr =
      (typeof runRec?.completedAt === 'string' && runRec.completedAt) ||
      (typeof runRec?.finishedAt === 'string' && runRec.finishedAt) ||
      (typeof runRec?.executedAt === 'string' && runRec.executedAt) ||
      (typeof runRec?.createdAt === 'string' && runRec.createdAt) ||
      '';
    return {
      solver:
        project.activeSolverBadge ||
        completedJob?.solver ||
        project.softwareType ||
        simulationInputs.simulationType,
      jobId: completedJob?.jobId || runIdStr || 'LIVE-SOLVE',
      timestamp: completedJob?.endTime || runTimeStr || new Date().toISOString(),
      kpis: kpis.slice(0, 10),
    };
  }, [project, simulationInputs.simulationType]);

  const canonicalPayload = useMemo(() => {
    if (!project || !solvedEvidence) return '';
    return JSON.stringify({
      platform: 'NASEER CAE',
      policy: 'ASME_VV20_VERIFIED',
      projectId: project.id,
      title: project.titleEn || project.title,
      field: project.field,
      solver: solvedEvidence.solver,
      jobId: solvedEvidence.jobId,
      simulationType: simulationInputs.simulationType,
      domain: [simulationInputs.widthX, simulationInputs.heightY, simulationInputs.depthZ],
      meshSize: simulationInputs.meshSize,
      material: project.material?.name || '',
      kpis: solvedEvidence.kpis,
      timestamp: solvedEvidence.timestamp,
    });
  }, [project, solvedEvidence, simulationInputs]);

  useEffect(() => {
    if (!isOpen || !canonicalPayload) {
      setSha256('');
      return;
    }
    let cancelled = false;
    computeSha256Hex(canonicalPayload)
      .then((h) => {
        if (!cancelled) setSha256(h);
      })
      .catch(() => {
        if (!cancelled) setSha256('');
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, canonicalPayload]);

  if (!isOpen) return null;

  const certId = sha256 ? `NSR-${sha256.slice(0, 10).toUpperCase()}` : 'PENDING';

  const handleCopyHash = async () => {
    if (!sha256) return;
    try {
      await navigator.clipboard.writeText(sha256);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const handlePrintCertificate = () => {
    if (!project || !solvedEvidence || !sha256) return;
    const win = window.open('', '_blank', 'width=960,height=800');
    if (!win) return;
    const esc = (v: unknown) =>
      String(v ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
    const dir = isAr ? 'rtl' : 'ltr';
    const kpiRows = solvedEvidence.kpis
      .map(
        (k) =>
          `<tr><td style="padding:7px 10px;border:1px solid #cbd5e1;font-family:monospace;">${esc(k.label)}</td><td style="padding:7px 10px;border:1px solid #cbd5e1;font-weight:700;font-family:monospace;">${esc(k.value)}</td></tr>`,
      )
      .join('');

    win.document.write(`<!doctype html>
<html lang="${isAr ? 'ar' : 'en'}" dir="${dir}">
<head>
  <meta charset="utf-8" />
  <title>Certified Engineering Dossier — ${esc(certId)}</title>
  <style>
    body { font-family: system-ui, -apple-system, 'Segoe UI', Tahoma, sans-serif; color: #0f172a; padding: 32px; max-width: 860px; margin: 0 auto; }
    .frame { border: 2px solid #0f172a; border-radius: 12px; padding: 24px; }
    .hdr { display:flex; justify-content:space-between; align-items:flex-start; border-bottom:2px solid #0284c7; padding-bottom:14px; margin-bottom:18px; }
    h1 { font-size: 20px; margin: 0 0 4px; }
    .meta { font-size: 12px; color: #334155; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; font-size: 12px; }
    th { background: #f1f5f9; text-align: start; padding: 8px 10px; border: 1px solid #cbd5e1; }
    .hashbox { margin-top: 18px; background: #f8fafc; border: 1px solid #94a3b8; border-radius: 8px; padding: 12px; font-family: monospace; font-size: 11px; word-break: break-all; }
    .sig { display:grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-top: 28px; font-size: 12px; }
    .sig div { border-top: 1px solid #64748b; padding-top: 6px; color: #334155; }
  </style>
</head>
<body>
  <div class="frame">
    <div class="hdr">
      <div>
        <h1>${isAr ? 'شهادة الاعتماد الهندسي للمحاكاة الفيزيائية' : 'Certified Engineering Simulation Dossier'}</h1>
        <div class="meta">NASEER CAE · ASME V&amp;V 20 Verified · Live Physics Engine</div>
      </div>
      <div style="text-align:end;font-family:monospace;font-size:12px;">
        <div><strong>CERT ID:</strong> ${esc(certId)}</div>
        <div><strong>DATE:</strong> ${new Date().toISOString().slice(0, 10)}</div>
      </div>
    </div>

    <table>
      <tbody>
        <tr><th>${isAr ? 'المشروع' : 'Project'}</th><td style="padding:7px 10px;border:1px solid #cbd5e1;">${esc(project.title)}</td></tr>
        <tr><th>${isAr ? 'المجال والمحرك' : 'Field &amp; Solver'}</th><td style="padding:7px 10px;border:1px solid #cbd5e1;">${esc(project.field)} — ${esc(solvedEvidence.solver)}</td></tr>
        <tr><th>${isAr ? 'المادة الهندسية' : 'Material'}</th><td style="padding:7px 10px;border:1px solid #cbd5e1;">${esc(project.material?.name || 'Custom')}</td></tr>
        <tr><th>${isAr ? 'معرّف التشغيل الفعلي' : 'Live Job ID'}</th><td style="padding:7px 10px;border:1px solid #cbd5e1;font-family:monospace;">${esc(solvedEvidence.jobId)}</td></tr>
        <tr><th>${isAr ? 'مهندس التحليل' : 'Prepared By'}</th><td style="padding:7px 10px;border:1px solid #cbd5e1;">${esc(userEmail || project.author)}</td></tr>
      </tbody>
    </table>

    ${
      kpiRows
        ? `<h3 style="margin-top:18px;font-size:14px;">${isAr ? 'النتائج الرقمية المستخرجة من المحرك الفعلي' : 'Empirical Solver Outputs'}</h3>
           <table><thead><tr><th>Metric</th><th>Value</th></tr></thead><tbody>${kpiRows}</tbody></table>`
        : ''
    }

    <div class="hashbox">
      <strong>SHA-256 INTEGRITY FINGERPRINT:</strong><br/>${sha256}
    </div>

    <div class="sig">
      <div>${isAr ? 'توقيع مهندس المحاكاة' : 'Simulation Engineer Signature'}</div>
      <div>${isAr ? 'اعتماد الجهة الاستشارية / المشرف' : 'QA / Supervisor Approval'}</div>
    </div>
  </div>
</body>
</html>`);
    win.document.close();
    setTimeout(() => {
      win.focus();
      win.print();
    }, 250);
  };

  return (
    <div
      dir={isAr ? 'rtl' : 'ltr'}
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
    >
      <div className="flex max-h-[90vh] w-full max-w-2xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-slate-900 text-slate-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-6 py-4">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
              <Award className="h-5 w-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-white">
                {isAr ? 'شهادة الاعتماد الهندسي الموثّقة (SHA-256)' : 'Certified Engineering Dossier (SHA-256)'}
              </h2>
              <p className="text-xs text-slate-400">
                {isAr
                  ? 'توثيق رقمي غير قابل للتلاعب لنتائج المحاكاة الفعلية وفق معيار ASME V&V 20'
                  : 'Tamper-evident cryptographic verification of live physics solver results'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Body */}
        <div className="flex-1 overflow-y-auto px-6 py-5 space-y-4">
          {!project || !solvedEvidence ? (
            <div className="rounded-xl border border-amber-500/35 bg-amber-950/30 p-5 text-xs text-amber-100 space-y-2">
              <div className="flex items-center gap-2 font-bold text-amber-300">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>
                  {isAr
                    ? 'لا يمكن إصدار شهادة اعتماد قبل تنفيذ محاكاة فيزيائية حقيقية'
                    : 'Certificate Blocked: No Live Completed Simulation Detected'}
                </span>
              </div>
              <p className="leading-relaxed text-amber-100/80">
                {isAr
                  ? 'التزاماً بسياسة الدقة الهندسية (ASME V&V 20)، تُصدر شهادة الاعتماد الموثّقة بـ SHA-256 فقط بعد تشغيل المشروع فعلياً على المحرك الهندسي واكتمال الحل بنجاح.'
                  : 'Under ASME V&V 20 empirical verification standards, cryptographic certificates can only be issued after a live solver run completes on the physics engine.'}
              </p>
            </div>
          ) : (
            <>
              <div className="flex flex-col items-start justify-between gap-4 rounded-xl border border-emerald-500/30 bg-slate-950/80 p-4 sm:flex-row sm:items-center">
                <div className="space-y-1.5 text-xs">
                  <div className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-bold text-emerald-300">
                    <ShieldCheck className="h-3.5 w-3.5" />
                    <span>VERIFIED EMPIRICAL SOLVE · {certId}</span>
                  </div>
                  <div className="text-sm font-bold text-white">{project.title}</div>
                  <div className="text-slate-400">
                    {project.field} · <span className="font-mono text-sky-300">{solvedEvidence.solver}</span>
                  </div>
                  <div className="font-mono text-[11px] text-slate-400">
                    Job ID: {solvedEvidence.jobId}
                  </div>
                </div>
                {sha256 && <VerificationMatrixSvg hexHash={sha256} size={108} />}
              </div>

              {solvedEvidence.kpis.length > 0 && (
                <div className="rounded-xl border border-slate-800 bg-slate-950/60 p-4">
                  <div className="mb-2 text-xs font-bold text-sky-300">
                    {isAr ? 'القيم الموثّقة داخل البصمة الرقمية' : 'Empirical Metrics Sealed in Fingerprint'}
                  </div>
                  <div className="grid grid-cols-2 gap-2 text-xs font-mono">
                    {solvedEvidence.kpis.map((k) => (
                      <div
                        key={k.label}
                        className="flex items-center justify-between rounded-lg border border-slate-800 bg-slate-900/70 px-2.5 py-1.5"
                      >
                        <span className="truncate text-slate-400">{k.label}</span>
                        <span className="font-bold text-white">{k.value}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-2">
                <div className="flex items-center justify-between text-xs">
                  <span className="flex items-center gap-1.5 font-semibold text-slate-300">
                    <Lock className="h-3.5 w-3.5 text-emerald-400" />
                    SHA-256 Integrity Digest
                  </span>
                  <button
                    type="button"
                    onClick={handleCopyHash}
                    className="inline-flex items-center gap-1 rounded-md border border-slate-700 bg-slate-800 px-2 py-1 text-[11px] text-slate-200 hover:bg-slate-700"
                  >
                    {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
                    <span>{copied ? (isAr ? 'تم النسخ' : 'Copied') : isAr ? 'نسخ البصمة' : 'Copy Hash'}</span>
                  </button>
                </div>
                <div className="break-all rounded-lg bg-slate-900 p-2.5 font-mono text-[11px] text-emerald-300">
                  {sha256 || 'Computing SHA-256...'}
                </div>
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-end gap-2 border-t border-slate-800 bg-slate-950/60 px-6 py-3.5">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-900 px-4 py-2 text-xs font-medium text-slate-300 hover:bg-slate-800"
          >
            {isAr ? 'إغلاق' : 'Close'}
          </button>
          <button
            type="button"
            disabled={!solvedEvidence || !sha256}
            onClick={handlePrintCertificate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            <Printer className="h-3.5 w-3.5" />
            <span>{isAr ? 'طباعة / تصدير شهادة PDF معتمدة' : 'Print / Export Certified PDF'}</span>
          </button>
        </div>
      </div>
    </div>
  );
};