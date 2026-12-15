import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  X,
  ShieldCheck,
  Download,
  Copy,
  Printer,
  Check,
  Server,
  Cpu,
  Code2,
  CheckCircle2,
  AlertTriangle,
  FileText,
  Play,
  RefreshCw,
  Award,
  Loader2,
  XCircle,
  MinusCircle,
  FileJson,
  Square,
} from 'lucide-react';
import { withEnterpriseAuthHeaders } from '../utils/enterpriseAuth';
import { readJsonSafe, streamJobUntilDone } from '../utils/jobStream';
import { StudioLocale } from '../utils/i18n';

interface AuditReportModalProps {
  isOpen: boolean;
  onClose: () => void;
  readOnly?: boolean;
  locale?: StudioLocale;
}

interface LiveCloudStatus {
  pythonConnected: boolean;
  config?: { backendUrl?: string; workingDirectory?: string; parallelCores?: number };
  pythonDetails?: {
    status?: string;
    redis?: boolean;
    workers_online?: number;
    worker_names?: string[];
    solvers?: Record<string, boolean | { available?: boolean; path?: string | null; version?: string | null }>;
  } | null;
}

interface VVBenchmarkSpec {
  id: string;
  standard: string;
  domain: string;
  title: string;
  title_ar: string;
  required_solver_key: string;
  solver_name: string;
  solver_available: boolean;
  solver_version?: string | null;
  quantity: string;
  formula: string;
  reference_value: number;
  unit: string;
  tolerance_percent: number;
  reference_citation: string;
}

interface VVBenchmarkResult {
  benchmark_id: string;
  standard: string;
  title: string;
  title_ar: string;
  solver: string;
  status: 'PASS' | 'FAIL' | 'SKIPPED_NO_BINARY';
  simulated_value: number | null;
  reference_value: number;
  unit: string;
  relative_error_percent: number | null;
  tolerance_percent: number;
  runtime_sec: number | null;
  details: string;
}

interface VVSuiteReport {
  certificate_standard: string;
  generated_at_utc: string;
  overall_status: string;
  sha256_integrity_hash: string;
  summary: {
    total: number;
    passed: number;
    failed: number;
    skipped: number;
    total_runtime_sec: number;
  };
  results: VVBenchmarkResult[];
}

const isSolverAvailable = (
  entry: boolean | { available?: boolean; version?: string | null } | undefined,
): boolean => (typeof entry === 'boolean' ? entry : Boolean(entry?.available));

const solverVersionTag = (
  entry: boolean | { available?: boolean; version?: string | null } | undefined,
): string => {
  if (!isSolverAvailable(entry)) return 'N/A';
  if (typeof entry === 'object' && entry?.version) return `READY (${entry.version})`;
  return 'READY';
};

const formatLiveSolverVersion = (
  liveStatus: LiveCloudStatus | null,
  solverKey: 'openfoam' | 'calculix' | 'gmsh' | 'elmer',
): string => {
  if (!liveStatus?.pythonConnected) {
    return 'Version probed live when compute worker is online';
  }
  const entry = liveStatus.pythonDetails?.solvers?.[solverKey];
  if (!isSolverAvailable(entry)) {
    return 'Unavailable / binary not detected on active worker';
  }
  if (typeof entry === 'object' && entry?.version) {
    return String(entry.version).trim();
  }
  return 'Installed (version string not reported)';
};

export const buildPlatformAuditReport = (
  liveStatus: LiveCloudStatus | null,
  locale: StudioLocale = 'en',
): string => {
  const isAr = locale === 'ar';
  const endpoint = liveStatus?.config?.backendUrl || 'Compute Cluster Gateway';
  const openfoamVer = formatLiveSolverVersion(liveStatus, 'openfoam');
  const calculixVer = formatLiveSolverVersion(liveStatus, 'calculix');
  const gmshVer = formatLiveSolverVersion(liveStatus, 'gmsh');
  const elmerVer = formatLiveSolverVersion(liveStatus, 'elmer');

  if (isAr) {
    const connectionState = liveStatus?.pythonConnected
      ? `متصل بعنقود الحوسبة الحي (${endpoint}) — Workers: ${liveStatus.pythonDetails?.workers_online ?? '—'}`
      : 'بانتظار الاتصال بعنقود الحوسبة — يتم فحص الإصدارات حياً عند توفر العمال';
    return `# ASME V&V 20 Numerical Verification & Solver Integrity Report

**المنصة:** NASEER CAE  
**حالة الاتصال الحي:** ${connectionState}  
**المعيار العددي:** ASME V&V 20 Numerical Verification & Solver Integrity

---

## 1. ملخص البنية التحتية المعتمدة

1. **العارض ثلاثي الأبعاد (Interactive3DViewport):**
   * محرك Three.js WebGL تفاعلي يعرض هندسة المجسم والشبكة والبيانات الحقلية الثلاثية الأبعاد (vtk_data) وأسهم المتجهات ومجس فحص القيم عند النقر على النماذج الحقيقية.

2. **بوابة الحوسبة الموزعة (Compute Cluster Gateway):**
   * جميع مهام المحاكاة والتشبيك والمسح البارامتري وحزمة التحقق الدولية V&V تُنفَّذ مباشرة عبر عنقود الحوسبة الموزع (FastAPI / Celery / Redis) باستخدام المحركات الفيزيائية الحقيقية فقط.

3. **حزمة المحركات الفيزيائية المعتمدة (إصدارات مفحوصة حياً عبر /api/health):**
   * **OpenFOAM** (${openfoamVer}): الموائع غير القابلة والانضغاطية (simpleFoam / rhoSimpleFoam) والديناميكا الهوائية الخارجية (snappyHexMesh) والاقتران الحراري (chtMultiRegionFoam) وتعدد الأطوار (interFoam).
   * **CalculiX (ccx)** (${calculixVer}): التحليل الإنشائي الساكن والديناميكي والانبعاج والإجهاد الحراري (C3D8 / C3D20R / C3D8T / SPOOLES).
   * **Gmsh + meshio** (${gmshVer}): التشبيك الثلاثي الأبعاد التلقائي لملفات STL / STEP والنطاقات البارامترية.
   * **ElmerFEM** (${elmerVer}): المجالات الكهرومغناطيسية والصوتية.
`;
  }

  const connectionState = liveStatus?.pythonConnected
    ? `Connected to Live Compute Cluster (${endpoint}) — Workers: ${liveStatus.pythonDetails?.workers_online ?? '—'}`
    : 'Standby — solver versions are probed live when compute workers are online';

  return `# ASME V&V 20 Numerical Verification & Solver Integrity Report

**Platform:** NASEER CAE  
**Cluster Status:** ${connectionState}  
**Verification Standard:** ASME V&V 20 Numerical Verification & Solver Integrity

---

## 1. Certified Solver & Compute Architecture Summary

1. **3D Post-Processing Engine (Interactive3DViewport):**
   * Hardware-accelerated Three.js WebGL viewport rendering CAD geometry, finite-volume/finite-element meshes, 3D field scalars (vtk_data), velocity vectors, slice planes, and interactive surface point probes.

2. **Distributed Compute Cluster Gateway:**
   * All simulation runs, tetrahedral/hexahedral meshing, parametric sweeps, and international V&V suites execute directly on distributed FastAPI / Celery / Redis solver workers with live binary verification.

3. **Certified Physics Solvers (Probed Live via /api/health):**
   * **OpenFOAM** (${openfoamVer}): Incompressible & compressible CFD (simpleFoam / rhoSimpleFoam), external aerodynamics (snappyHexMesh), conjugate heat transfer (chtMultiRegionFoam), and multiphase VOF (interFoam).
   * **CalculiX (ccx)** (${calculixVer}): Static, modal, buckling, nonlinear, and thermo-mechanical FEA (C3D8 / C3D20R / C3D8T / SPOOLES).
   * **Gmsh + meshio** (${gmshVer}): Automated 3D meshing for STEP/STL CAD imports and parametric domains.
   * **ElmerFEM** (${elmerVer}): Electrostatic, magnetostatic, and acoustic finite-element fields.
`;
};

export const AUDIT_REPORT_TEXT = `# ASME V&V 20 Numerical Verification & Solver Integrity
## Platform Verification & Solver Routing Status

### Verification & Numerical Integrity Pillars:
1. All solver runs execute strictly on verified physics binaries with no fabricated values when the compute cluster is offline.
2. Live solver binary readiness is probed via GET /api/health (OpenFOAM, CalculiX, Gmsh, ElmerFEM, Redis, Celery Workers).
3. Roache Grid Convergence Index (ASME V&V 20) is computed from three live mesh refinement runs via POST /api/mesh-study with STEP/STL CAD support.
4. International V&V regression suite (ASME V&V 20 / NAFEMS / NASA TMR / ElmerFEM) executes via GET /api/vv/benchmarks and POST /api/vv/run, issuing SHA-256 signed verification certificates strictly from live solver outputs.
`;

const AUDIT_REPORT_TEXT_AR = `# ASME V&V 20 Numerical Verification & Solver Integrity
## حالة التحقق وتوجيه المحركات

### ركائز التحقق والنزاهة العددية:
1. تنفيذ جميع الحلول عبر المحركات الفيزيائية الفعلية المعتمدة دون أي قيم تقديرية عند انقطاع الاتصال بعنقود الحوسبة.
2. فحص جاهزية المحركات الحي عبر المسار GET /api/health (OpenFOAM, CalculiX, Gmsh, ElmerFEM, Redis, Celery Workers).
3. استقلالية الشبكة Roache GCI (ASME V&V 20) محسوبة فعلياً من ثلاث جولات تشغيل للمحرك عبر POST /api/mesh-study مع دعم تشبيك STEP/STL.
4. حزمة الاختبارات القياسية الدولية V&V (ASME V&V 20 / NAFEMS / NASA TMR / ElmerFEM) عبر GET /api/vv/benchmarks و POST /api/vv/run لإصدار شهادة تحقق موقّعة ببصمة SHA-256 من المخرجات الفعلية فقط.
`;

export const AuditReportModal: React.FC<AuditReportModalProps> = ({
  isOpen,
  onClose,
  readOnly = false,
  locale = 'en',
}) => {
  const isAr = locale === 'ar';
  const [activeTab, setActiveTab] = useState<'vv' | 'system'>('vv');
  const [copied, setCopied] = useState(false);
  const [liveStatus, setLiveStatus] = useState<LiveCloudStatus | null>(null);

  // Live V&V Certification state
  const [vvBenchmarks, setVvBenchmarks] = useState<VVBenchmarkSpec[]>([]);
  const [vvLoadingCatalog, setVvLoadingCatalog] = useState(false);
  const [vvRunningId, setVvRunningId] = useState<string | null>(null);
  const [vvActiveTaskId, setVvActiveTaskId] = useState<string | null>(null);
  const [vvProgress, setVvProgress] = useState<number>(0);
  const [vvStatusMessage, setVvStatusMessage] = useState<string>('');
  const [vvError, setVvError] = useState<string | null>(null);
  const [vvResultsById, setVvResultsById] = useState<Record<string, VVBenchmarkResult>>({});
  const [vvLatestReport, setVvLatestReport] = useState<VVSuiteReport | null>(null);
  const [vvCertificateMd, setVvCertificateMd] = useState<string>('');
  const vvAbortRef = useRef<AbortController | null>(null);

  const fetchLiveAuditData = useCallback(() => {
    fetch('/api/cloud/status', { headers: withEnterpriseAuthHeaders() })
      .then((res) => readJsonSafe<LiveCloudStatus>(res))
      .then((parsed) => setLiveStatus(parsed.data))
      .catch(() => setLiveStatus(null));

    setVvLoadingCatalog(true);
    setVvError(null);
    fetch('/api/vv/benchmarks', { headers: withEnterpriseAuthHeaders() })
      .then(async (res) => {
        const parsed = await readJsonSafe<any>(res);
        const data = parsed.data;
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || parsed.diagnosticMessage || `HTTP ${res.status}`);
        }
        setVvBenchmarks(Array.isArray(data.benchmarks) ? data.benchmarks : []);
      })
      .catch((err: any) => {
        setVvBenchmarks([]);
        setVvError(
          isAr
            ? `تعذر تحميل قائمة اختبارات V&V من عنقود الحوسبة: ${err?.message || String(err)} — تحقق من اتصال خادم المحاكاة للتحقق الحي.`
            : `Unable to load V&V benchmark catalog from compute cluster: ${err?.message || String(err)} — verify compute gateway connectivity.`,
        );
      })
      .finally(() => setVvLoadingCatalog(false));
  }, [isAr]);

  useEffect(() => {
    if (!isOpen) {
      vvAbortRef.current?.abort();
      vvAbortRef.current = null;
      return;
    }
    fetchLiveAuditData();
    return () => {
      vvAbortRef.current?.abort();
      vvAbortRef.current = null;
    };
  }, [isOpen, fetchLiveAuditData]);

  if (!isOpen) return null;

  const mergeBenchmarkResults = (incoming: VVBenchmarkResult[]) => {
    if (!Array.isArray(incoming) || incoming.length === 0) return;
    setVvResultsById((prev) => {
      const next = { ...prev };
      for (const r of incoming) {
        if (r && r.benchmark_id) {
          next[r.benchmark_id] = r;
        }
      }
      return next;
    });
  };

  const handleCancelVV = async () => {
    const taskId = vvActiveTaskId;
    vvAbortRef.current?.abort();
    vvAbortRef.current = null;
    setVvActiveTaskId(null);
    setVvRunningId(null);
    setVvStatusMessage(
      isAr ? 'تم إيقاف اختبار التحقق بناءً على طلب المهندس.' : 'Verification run stopped by user request.',
    );
    if (taskId) {
      try {
        await fetch(`/api/jobs/${encodeURIComponent(taskId)}/cancel`, {
          method: 'POST',
          headers: withEnterpriseAuthHeaders(),
        });
      } catch {
        // Ignore network errors during cancel
      }
    }
  };

  const handleRunVV = async (benchmarkId: string) => {
    if (readOnly) return;
    vvAbortRef.current?.abort();
    const abortController = new AbortController();
    vvAbortRef.current = abortController;

    setVvRunningId(benchmarkId);
    setVvActiveTaskId(null);
    setVvProgress(4);
    setVvStatusMessage(
      benchmarkId === 'all'
        ? isAr
          ? 'جارٍ إرسال حزمة الاختبارات الدولية (6 معايير) إلى حاوية العامل...'
          : 'Dispatching full international V&V suite (6 benchmarks) to solver worker...'
        : isAr
          ? `جارٍ إرسال اختبار ${benchmarkId} إلى حاوية العامل...`
          : `Dispatching benchmark ${benchmarkId} to solver worker...`,
    );
    setVvError(null);

    try {
      const res = await fetch('/api/vv/run', {
        method: 'POST',
        headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ benchmark_id: benchmarkId, execution_mode: 'celery' }),
        signal: abortController.signal,
      });
      const parsed = await readJsonSafe<any>(res);
      const data = parsed.data;
      if (!res.ok || !data || data.success === false) {
        throw new Error(data?.error || parsed.diagnosticMessage || `HTTP ${res.status}`);
      }

      // Async Celery execution (HTTP 202 Accepted) -> live SSE stream with polling fallback
      if (typeof data.task_id === 'string' && data.task_id && !data.report) {
        const taskId: string = data.task_id;
        setVvActiveTaskId(taskId);
        setVvProgress(8);
        setVvStatusMessage(
          isAr
            ? `تم إدراج المهمة (${taskId.slice(0, 8)}) في طابور المحركات — بانتظار البث الحي...`
            : `Task ${taskId.slice(0, 8)} queued on compute cluster — waiting for live stream...`,
        );

        const finalJob = await streamJobUntilDone(taskId, {
          signal: abortController.signal,
          pollIntervalMs: 1000,
          onProgress: (snap: any) => {
            if (typeof snap?.progress === 'number') {
              setVvProgress(Math.max(5, Math.min(100, Math.round(snap.progress))));
            }
            if (typeof snap?.status_message === 'string' && snap.status_message.trim()) {
              setVvStatusMessage(snap.status_message);
            } else if (Array.isArray(snap?.logs) && snap.logs.length > 0) {
              setVvStatusMessage(String(snap.logs[snap.logs.length - 1]));
            }
            const partialList =
              (Array.isArray(snap?.results) && snap.results) ||
              (Array.isArray(snap?.result?.results) && snap.result.results) ||
              [];
            if (partialList.length > 0) {
              mergeBenchmarkResults(partialList);
            }
          },
        });

        const finalStatus = String(finalJob?.status || 'FAILED').toUpperCase();
        if (finalStatus === 'CANCELLED') {
          setVvStatusMessage(isAr ? 'تم إلغاء تشغيل اختبارات التحقق.' : 'V&V verification run cancelled.');
          return;
        }
        const jobRes = finalJob?.result;
        if (finalStatus !== 'COMPLETED' || !jobRes || jobRes.success === false || !jobRes.report) {
          throw new Error(
            jobRes?.error ||
              finalJob?.error ||
              (isAr
                ? `تعذر إكمال حزمة التحقق V&V (الحالة: ${finalStatus})`
                : `V&V verification suite did not complete (status: ${finalStatus})`),
          );
        }
        const report: VVSuiteReport = jobRes.report;
        setVvLatestReport(report);
        setVvCertificateMd(typeof jobRes.certificate_markdown === 'string' ? jobRes.certificate_markdown : '');
        mergeBenchmarkResults(report.results || []);
        setVvProgress(100);
        setVvStatusMessage(
          isAr
            ? `اكتملت حزمة التحقق بنجاح — الحكم العام: ${report.overall_status}`
            : `Verification suite completed — Overall Verdict: ${report.overall_status}`,
        );
        return;
      }

      // Direct synchronous mode fallback
      if (!data.report) {
        throw new Error(
          isAr
            ? 'استجابة غير مكتملة من خادم التحقق (تقرير V&V مفقود).'
            : 'Incomplete response from verification service (missing V&V report).',
        );
      }
      const report: VVSuiteReport = data.report;
      setVvLatestReport(report);
      setVvCertificateMd(typeof data.certificate_markdown === 'string' ? data.certificate_markdown : '');
      mergeBenchmarkResults(report.results || []);
      setVvProgress(100);
      setVvStatusMessage(
        isAr
          ? `اكتملت حزمة التحقق — الحكم العام: ${report.overall_status}`
          : `Verification suite completed — Overall Verdict: ${report.overall_status}`,
      );
    } catch (err: any) {
      if (err?.name === 'AbortError') return;
      setVvError(
        isAr
          ? `فشل تشغيل اختبار التحقق (${benchmarkId}): ${err?.message || String(err)}`
          : `Failed to execute V&V benchmark (${benchmarkId}): ${err?.message || String(err)}`,
      );
    } finally {
      if (vvAbortRef.current === abortController) {
        vvAbortRef.current = null;
      }
      setVvActiveTaskId(null);
      setVvRunningId(null);
    }
  };

  const triggerDownload = (content: string, filename: string, mime: string) => {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const platformAuditText = buildPlatformAuditReport(liveStatus, locale);
  const systemSummaryText = isAr ? AUDIT_REPORT_TEXT_AR : AUDIT_REPORT_TEXT;

  const currentText =
    activeTab === 'vv'
      ? vvCertificateMd || platformAuditText
      : `${platformAuditText}\n\n${systemSummaryText}`;

  const handleCopy = () => {
    navigator.clipboard.writeText(currentText);
    setCopied(true);
    setTimeout(() => setCopied(false), 2500);
  };

  const handleDownloadMd = () => {
    if (activeTab === 'vv' && vvCertificateMd) {
      triggerDownload(vvCertificateMd, 'VV_VERIFICATION_CERTIFICATE.md', 'text/markdown;charset=utf-8;');
      return;
    }
    triggerDownload(currentText, 'naseer_vv_platform_verification.md', 'text/markdown;charset=utf-8;');
  };

  const handleDownloadJson = () => {
    if (!vvLatestReport) return;
    triggerDownload(
      JSON.stringify(vvLatestReport, null, 2),
      'vv_verification_certificate.json',
      'application/json;charset=utf-8;',
    );
  };

  const handlePrint = () => {
    window.print();
  };

  const solvers = liveStatus?.pythonDetails?.solvers;
  const workersOnline = liveStatus?.pythonDetails?.workers_online;

  const completedResults = Object.values(vvResultsById);
  const passedCount = completedResults.filter((r) => r.status === 'PASS').length;
  const failedCount = completedResults.filter((r) => r.status === 'FAIL').length;
  const skippedCount = completedResults.filter((r) => r.status === 'SKIPPED_NO_BINARY').length;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-6 bg-slate-950/90">
      <div
        dir={isAr ? 'rtl' : 'ltr'}
        className="bg-slate-900 border border-slate-700/80 rounded-2xl w-full max-w-6xl max-h-[92vh] flex flex-col shadow-2xl overflow-hidden"
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-800 bg-slate-950/80 gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-sky-500/10 border border-sky-500/30 flex items-center justify-center text-sky-400">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-base sm:text-lg font-bold text-white">
                  ASME V&amp;V 20 Numerical Verification &amp; Solver Integrity
                </h2>
                <span className="px-2 py-0.5 rounded-md text-[11px] font-mono font-bold bg-sky-500/20 text-sky-300 border border-sky-500/40">
                  Verified Physics Engine
                </span>
              </div>
              <p className="text-xs text-slate-400">
                {isAr
                  ? 'تشغيل حي لاختبارات ASME V&V 20 / NAFEMS / NASA TMR على عنقود الحوسبة وإصدار شهادة تحقق موقّعة'
                  : 'Live execution of ASME V&V 20, NAFEMS, and NASA TMR benchmarks with SHA-256 signed verification certificates'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <button type="button"
              onClick={handleCopy}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors"
            >
              {copied ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5 text-slate-400" />}
              <span>{copied ? (isAr ? 'تم النسخ' : 'Copied') : isAr ? 'نسخ' : 'Copy'}</span>
            </button>
            <button type="button"
              onClick={handleDownloadMd}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-sky-600 hover:bg-sky-500 text-white transition-colors shadow-sm"
            >
              <Download className="w-3.5 h-3.5" />
              <span>
                {activeTab === 'vv' && vvCertificateMd
                  ? isAr
                    ? 'شهادة V&V (.md)'
                    : 'V&V Certificate (.md)'
                  : isAr
                    ? 'تنزيل (.md)'
                    : 'Download (.md)'}
              </span>
            </button>
            {activeTab === 'vv' && vvLatestReport && (
              <button type="button"
                onClick={handleDownloadJson}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-emerald-700 hover:bg-emerald-600 text-white transition-colors shadow-sm"
              >
                <FileJson className="w-3.5 h-3.5" />
                <span>{isAr ? 'شهادة (.json)' : 'Certificate (.json)'}</span>
              </button>
            )}
            <button type="button"
              onClick={onClose}
              className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
              title={isAr ? 'إغلاق' : 'Close'}
            >
              <X className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Tab Selection */}
        <div className="flex items-center gap-2 px-6 py-2.5 bg-slate-950/60 border-b border-slate-800 text-xs flex-wrap">
          <button type="button"
            onClick={() => setActiveTab('vv')}
            className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg font-bold transition-all ${
              activeTab === 'vv'
                ? 'bg-amber-500/20 text-amber-200 border border-amber-500/40 shadow-sm'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
            }`}
          >
            <Award className="w-3.5 h-3.5 text-amber-400" />
            <span>
              {isAr
                ? 'شهادة التحقق الدولية V&V (NAFEMS / ASME / NASA TMR)'
                : 'V&V Certification Suite (NAFEMS / ASME / NASA TMR)'}
            </span>
          </button>

          <button type="button"
            onClick={() => setActiveTab('system')}
            className={`flex items-center gap-2 px-3.5 py-1.5 rounded-lg font-bold transition-all ${
              activeTab === 'system'
                ? 'bg-emerald-500/20 text-emerald-200 border border-emerald-500/40 shadow-sm'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
            }`}
          >
            <FileText className="w-3.5 h-3.5 text-emerald-400" />
            <span>{isAr ? 'تقرير التحقق وجاهزية المحركات' : 'Platform Verification & Solver Status'}</span>
          </button>
        </div>

        {/* Live Telemetry Highlights Strip */}
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 px-6 py-2.5 bg-slate-950/40 border-b border-slate-800/80 text-[11px] font-mono">
          <div className="flex items-center gap-2 text-slate-300">
            {liveStatus?.pythonConnected ? (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            ) : (
              <AlertTriangle className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            )}
            <span>Compute Cluster: {liveStatus?.pythonConnected ? 'ONLINE' : 'OFFLINE'}</span>
          </div>
          <div className="flex items-center gap-2 text-slate-300">
            <Code2 className="w-3.5 h-3.5 text-sky-400 shrink-0" />
            <span>
              Workers: {workersOnline !== undefined ? workersOnline : '—'} | Redis:{' '}
              {liveStatus?.pythonDetails?.redis ? 'UP' : '—'}
            </span>
          </div>
          <div className="flex items-center gap-2 text-slate-300">
            <Cpu className="w-3.5 h-3.5 text-amber-400 shrink-0" />
            <span
              className="truncate"
              title={`OpenFOAM: ${solverVersionTag(solvers?.openfoam)} | CalculiX: ${solverVersionTag(solvers?.calculix)}`}
            >
              OpenFOAM: {solverVersionTag(solvers?.openfoam)} | CCX: {solverVersionTag(solvers?.calculix)}
            </span>
          </div>
          <div className="flex items-center gap-2 text-slate-300">
            <Server className="w-3.5 h-3.5 text-purple-400 shrink-0" />
            <span
              className="truncate"
              title={`Gmsh: ${solverVersionTag(solvers?.gmsh)} | Elmer: ${solverVersionTag(solvers?.elmer)}`}
            >
              Gmsh: {solverVersionTag(solvers?.gmsh)} | Elmer: {solverVersionTag(solvers?.elmer)}
            </span>
          </div>
        </div>

        {/* Body */}
        <div className="p-5 sm:p-6 overflow-y-auto space-y-4 text-sm text-slate-200 leading-relaxed font-sans select-text flex-1">
          {activeTab === 'vv' ? (
            <div className="space-y-4">
              {/* Action Bar */}
              <div className="flex flex-wrap items-center justify-between gap-3 p-4 rounded-xl bg-slate-950/70 border border-slate-800">
                <div className="space-y-1">
                  <h3 className="text-sm font-bold text-white flex items-center gap-2">
                    <Award className="w-4 h-4 text-amber-400" />
                    <span>
                      {isAr
                        ? 'حزمة الاختبارات المرجعية الدولية الآلية (6 معايير معتمدة — تشغيل حي)'
                        : 'Automated International V&V Benchmark Suite (6 Certified Standards)'}
                    </span>
                  </h3>
                  <p className="text-xs text-slate-400">
                    {isAr ? (
                      <>
                        كل اختبار يُشغِّل المحرك الحقيقي داخل Docker (OpenFOAM / CalculiX / ElmerFEM) ويقارن الناتج رقمياً بالحل التحليلي المرجعي. عند غياب المحرك يُسجَّل{' '}
                        <code className="text-amber-300">SKIPPED_NO_BINARY</code> دون أي تزييف.
                      </>
                    ) : (
                      <>
                        Each benchmark runs live solver binaries (OpenFOAM, CalculiX, ElmerFEM) and compares outputs numerically against analytical reference solutions. Missing binaries report{' '}
                        <code className="text-amber-300">SKIPPED_NO_BINARY</code>.
                      </>
                    )}
                  </p>
                </div>

                <div className="flex items-center gap-2">
                  <button type="button"
                    onClick={fetchLiveAuditData}
                    disabled={vvLoadingCatalog || vvRunningId !== null}
                    className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 disabled:opacity-50 text-slate-200 border border-slate-700 transition-colors"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${vvLoadingCatalog ? 'animate-spin' : ''}`} />
                    <span>{isAr ? 'تحديث الحالة' : 'Refresh Status'}</span>
                  </button>
                  <button type="button"
                    onClick={() => handleRunVV('all')}
                    disabled={readOnly || vvRunningId !== null || vvBenchmarks.length === 0}
                    title={readOnly ? (isAr ? 'وضع المشاهد لا يسمح بتشغيل اختبارات V&V' : 'Viewer role cannot execute V&V benchmarks') : undefined}
                    className="flex items-center gap-2 px-4 py-2 rounded-lg text-xs font-bold bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white transition-colors shadow-sm"
                  >
                    {vvRunningId === 'all' ? (
                      <Loader2 className="w-4 h-4 animate-spin" />
                    ) : (
                      <Play className="w-3.5 h-3.5" />
                    )}
                    <span>
                      {vvRunningId === 'all'
                        ? isAr
                          ? 'جارٍ تشغيل الحزمة الكاملة...'
                          : 'Running Full Suite...'
                        : isAr
                          ? 'تشغيل الحزمة الكاملة وإصدار الشهادة'
                          : 'Run Full Suite & Issue Certificate'}
                    </span>
                  </button>
                  {vvRunningId !== null && !readOnly && (
                    <button
                      type="button"
                      onClick={handleCancelVV}
                      className="flex items-center gap-1.5 px-3 py-2 rounded-lg text-xs font-bold bg-rose-600/90 hover:bg-rose-500 text-white transition-colors shadow-sm"
                    >
                      <Square className="w-3.5 h-3.5 fill-current" />
                      <span>{isAr ? 'إيقاف الاختبار' : 'Stop Run'}</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Live SSE Progress Bar while V&V job is running */}
              {vvRunningId !== null && (
                <div className="p-3.5 rounded-xl bg-sky-950/40 border border-sky-500/40 space-y-2">
                  <div className="flex items-center justify-between gap-2 text-xs">
                    <div className="flex items-center gap-2 text-sky-200 font-semibold min-w-0">
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-400 shrink-0" />
                      <span className="truncate">
                        {vvStatusMessage ||
                          (isAr ? 'جارٍ تنفيذ اختبارات التحقق الحية...' : 'Executing live V&V verification suite...')}
                      </span>
                    </div>
                    <span className="font-mono font-bold text-sky-300 shrink-0">{vvProgress}%</span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full ${isAr ? 'bg-gradient-to-l' : 'bg-gradient-to-r'} from-amber-400 via-sky-400 to-emerald-400 transition-all duration-300`}
                      style={{ width: `${Math.max(4, Math.min(100, vvProgress))}%` }}
                    />
                  </div>
                </div>
              )}

              {vvError && (
                <div className="flex items-start gap-2.5 p-3.5 rounded-xl bg-rose-950/50 border border-rose-500/40 text-rose-200 text-xs">
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{vvError}</span>
                </div>
              )}

              {/* Summary Strip if any results exist */}
              {(completedResults.length > 0 || vvLatestReport) && (
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2.5 text-xs font-mono">
                  <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800">
                    <div className="text-[10px] text-slate-400 uppercase">Overall Verdict</div>
                    <div
                      className={`text-sm font-bold mt-0.5 ${
                        vvLatestReport?.overall_status === 'CERTIFIED_PASS'
                          ? 'text-emerald-400'
                          : vvLatestReport?.overall_status === 'FAIL'
                            ? 'text-rose-400'
                            : 'text-amber-300'
                      }`}
                    >
                      {vvLatestReport?.overall_status || 'PARTIAL'}
                    </div>
                  </div>
                  <div className="p-3 rounded-xl bg-emerald-950/30 border border-emerald-500/30">
                    <div className="text-[10px] text-emerald-300/80 uppercase">PASS</div>
                    <div className="text-base font-bold text-emerald-300 mt-0.5">{passedCount}</div>
                  </div>
                  <div className="p-3 rounded-xl bg-rose-950/30 border border-rose-500/30">
                    <div className="text-[10px] text-rose-300/80 uppercase">FAIL</div>
                    <div className="text-base font-bold text-rose-300 mt-0.5">{failedCount}</div>
                  </div>
                  <div className="p-3 rounded-xl bg-amber-950/30 border border-amber-500/30">
                    <div className="text-[10px] text-amber-300/80 uppercase">SKIPPED</div>
                    <div className="text-base font-bold text-amber-300 mt-0.5">{skippedCount}</div>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-950/70 border border-slate-800 col-span-2 sm:col-span-1">
                    <div className="text-[10px] text-slate-400 uppercase">SHA-256 Digest</div>
                    <div
                      className="text-[11px] text-sky-300 truncate mt-1"
                      title={vvLatestReport?.sha256_integrity_hash || ''}
                    >
                      {vvLatestReport?.sha256_integrity_hash
                        ? vvLatestReport.sha256_integrity_hash.slice(0, 16) + '…'
                        : '—'}
                    </div>
                  </div>
                </div>
              )}

              {/* Benchmarks Table */}
              <div className="overflow-x-auto rounded-xl border border-slate-800 bg-slate-950/60">
                <table className={`w-full ${isAr ? 'text-right' : 'text-left'} border-collapse text-xs`}>
                  <thead>
                    <tr className="bg-slate-900/90 text-slate-400 border-b border-slate-800 font-mono text-[11px]">
                      <th className="py-2.5 px-3">{isAr ? 'المعيار / الاختبار' : 'Standard / Benchmark'}</th>
                      <th className="py-2.5 px-3">{isAr ? 'المحرك' : 'Solver'}</th>
                      <th className="py-2.5 px-3">{isAr ? 'القيمة المرجعية' : 'Reference'}</th>
                      <th className="py-2.5 px-3">{isAr ? 'ناتج المحرك الحي' : 'Live Output'}</th>
                      <th className="py-2.5 px-3">{isAr ? 'الخطأ % / السماحية' : 'Error % / Tol.'}</th>
                      <th className="py-2.5 px-3 text-center">{isAr ? 'الحكم' : 'Verdict'}</th>
                      <th className="py-2.5 px-3 text-center">{isAr ? 'تشغيل' : 'Run'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70">
                    {vvLoadingCatalog ? (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-slate-400">
                          <Loader2 className={`w-5 h-5 animate-spin inline-block ${isAr ? 'ml-2' : 'mr-2'}`} />
                          {isAr
                            ? 'جارٍ فحص جاهزية المحركات وقائمة الاختبارات من عنقود الحوسبة...'
                            : 'Probing solver readiness and V&V benchmark catalog from compute cluster...'}
                        </td>
                      </tr>
                    ) : vvBenchmarks.length === 0 ? (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-slate-400">
                          {isAr
                            ? 'لا تتوفر قائمة اختبارات حالياً — تأكد من اتصال عنقود الحوسبة ثم اضغط «تحديث الحالة».'
                            : 'No benchmark catalog available — verify compute cluster connectivity and click Refresh Status.'}
                        </td>
                      </tr>
                    ) : (
                      vvBenchmarks.map((b) => {
                        const res = vvResultsById[b.id];
                        const isThisRunning = vvRunningId === b.id || vvRunningId === 'all';
                        return (
                          <tr key={b.id} className="hover:bg-slate-900/50 transition-colors align-top">
                            <td className="py-3 px-3">
                              <div className="flex items-center gap-1.5 flex-wrap">
                                <span className="font-mono font-bold text-sky-300">{b.id}</span>
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700 font-mono">
                                  {b.standard}
                                </span>
                              </div>
                              <div className="text-slate-100 font-semibold mt-1">
                                {isAr ? b.title_ar : b.title}
                              </div>
                              <div className="text-[11px] text-slate-400 font-mono mt-0.5" dir="ltr">
                                {b.formula}
                              </div>
                              {res?.details && (
                                <div className="text-[10px] text-slate-400 mt-1 font-mono" dir="ltr">
                                  {res.details}
                                  {typeof res.runtime_sec === 'number' ? ` · ${res.runtime_sec}s` : ''}
                                </div>
                              )}
                            </td>

                            <td className="py-3 px-3 font-mono whitespace-nowrap">
                              <div className="text-slate-200 text-[11px]">{b.solver_name}</div>
                              <span
                                className={`inline-block mt-1 px-1.5 py-0.5 rounded text-[10px] font-bold ${
                                  b.solver_available
                                    ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/30'
                                    : 'bg-slate-800 text-slate-400 border border-slate-700'
                                }`}
                              >
                                {b.solver_available ? 'BINARY READY' : 'BINARY N/A'}
                              </span>
                            </td>

                            <td className="py-3 px-3 font-mono whitespace-nowrap text-slate-200" dir="ltr">
                              {b.reference_value} <span className="text-slate-400">{b.unit}</span>
                            </td>

                            <td className="py-3 px-3 font-mono whitespace-nowrap" dir="ltr">
                              {res && typeof res.simulated_value === 'number' ? (
                                <span className="text-white font-bold">
                                  {res.simulated_value} <span className="text-slate-400 font-normal">{res.unit}</span>
                                </span>
                              ) : (
                                <span className="text-slate-500">—</span>
                              )}
                            </td>

                            <td className="py-3 px-3 font-mono whitespace-nowrap" dir="ltr">
                              {res && typeof res.relative_error_percent === 'number' ? (
                                <span
                                  className={
                                    res.relative_error_percent <= b.tolerance_percent
                                      ? 'text-emerald-300 font-bold'
                                      : 'text-rose-300 font-bold'
                                  }
                                >
                                  {res.relative_error_percent.toFixed(3)}%
                                </span>
                              ) : (
                                <span className="text-slate-500">—</span>
                              )}
                              <div className="text-[10px] text-slate-400">tol &lt;= {b.tolerance_percent}%</div>
                            </td>

                            <td className="py-3 px-3 text-center whitespace-nowrap">
                              {res ? (
                                res.status === 'PASS' ? (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-mono font-bold text-[11px]">
                                    <CheckCircle2 className="w-3 h-3" />
                                    PASS
                                  </span>
                                ) : res.status === 'FAIL' ? (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-500/20 text-rose-300 border border-rose-500/40 font-mono font-bold text-[11px]">
                                    <XCircle className="w-3 h-3" />
                                    FAIL
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-300 border border-amber-500/30 font-mono font-bold text-[10px]">
                                    <MinusCircle className="w-3 h-3" />
                                    SKIPPED
                                  </span>
                                )
                              ) : (
                                <span className="text-[11px] font-mono text-slate-500">PENDING</span>
                              )}
                            </td>

                            <td className="py-3 px-3 text-center whitespace-nowrap">
                              <button type="button"
                                onClick={() => handleRunVV(b.id)}
                                disabled={readOnly || vvRunningId !== null}
                                title={readOnly ? (isAr ? 'وضع المشاهد لا يسمح بتشغيل اختبارات V&V' : 'Viewer role cannot execute V&V benchmarks') : undefined}
                                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-600/90 hover:bg-sky-500 disabled:opacity-40 text-white text-[11px] font-bold transition-colors"
                              >
                                {isThisRunning ? (
                                  <Loader2 className="w-3 h-3 animate-spin" />
                                ) : (
                                  <Play className="w-3 h-3" />
                                )}
                                <span>{isThisRunning ? '...' : isAr ? 'تشغيل' : 'Run'}</span>
                              </button>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>

              {/* CLI tip for offline / terminal certification */}
              <div className="p-3.5 rounded-xl bg-slate-950/60 border border-slate-800 text-[11px] text-slate-400 font-mono flex flex-wrap items-center justify-between gap-2">
                <span>CLI Certification (Docker Worker):</span>
                <code className="text-sky-300 bg-slate-900 px-2 py-1 rounded border border-slate-800" dir="ltr">
                  docker compose exec worker python3 /app/vv_regression_suite.py --out-dir /app/jobs
                </code>
              </div>
            </div>
          ) : (
            <div className="space-y-4 bg-slate-950/70 p-6 rounded-xl border border-slate-800 text-slate-200 whitespace-pre-wrap font-sans text-xs sm:text-sm shadow-inner">
              {currentText}
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="flex items-center justify-between px-6 py-3 border-t border-slate-800 bg-slate-950/80">
          <span className="text-xs text-slate-400 font-mono">
            Compute Cluster:{' '}
            <code className="text-sky-400">{liveStatus?.pythonConnected ? 'Connected' : 'Standby'}</code>
          </span>
          <div className="flex items-center gap-2">
            <button type="button"
              onClick={handlePrint}
              className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs text-slate-300 hover:text-white bg-slate-800 hover:bg-slate-700 transition-colors"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>{isAr ? 'طباعة الوثيقة' : 'Print'}</span>
            </button>
            <button type="button"
              onClick={onClose}
              className="px-4 py-1.5 rounded-lg text-xs font-semibold bg-sky-600 hover:bg-sky-500 text-white transition-colors"
            >
              {isAr ? 'إغلاق' : 'Close'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
