import React, { useState, useEffect } from 'react';
import {
  Cloud,
  Server,
  Cpu,
  HardDrive,
  Shield,
  Activity,
  CheckCircle2,
  AlertTriangle,
  X,
  RefreshCw,
  Terminal,
  Globe,
  Copy,
  Check,
  Download,
  Layers,
} from 'lucide-react';
import { CloudServerConfig } from '../types/thesis';
import { withEnterpriseAuthHeaders } from '../utils/enterpriseAuth';
import { StudioLocale } from '../utils/i18n';

interface CloudServerSettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  config: CloudServerConfig;
  onSaveConfig: (newConfig: CloudServerConfig) => void | Promise<void>;
  readOnly?: boolean;
  locale?: StudioLocale;
}

interface ClusterWorkerNode {
  name: string;
  status: string;
  pid?: number;
  concurrency: number;
  mpi_cores: number;
  active_tasks: number;
  queued_tasks: number;
}

interface ClusterStatusTelemetry {
  connected: boolean;
  status: string;
  redis: boolean;
  workers_online: number;
  worker_names: string[];
  workers: ClusterWorkerNode[];
  total_cluster_cores: number;
  host_cpu_cores: number;
  mpi_cores_per_worker: number;
  active_tasks_count: number;
  queued_tasks_count: number;
  solvers?: Record<string, any>;
}

const OPTIONAL_ADAPTER_KEYS = new Set([
  'precice_lib',
  'calculix_precice',
  'openfoam_precice_adapter',
  'fsi_2way_ready',
]);

export function CloudServerSettingsModal({
  isOpen,
  onClose,
  config,
  onSaveConfig,
  readOnly = false,
  locale = 'en',
}: CloudServerSettingsModalProps) {
  const isAr = locale === 'ar';
  const [formData, setFormData] = useState<CloudServerConfig>(config);
  const [workerReplicas, setWorkerReplicas] = useState<number>(1);
  const [fastReplicas, setFastReplicas] = useState<number>(1);
  const [fastCores, setFastCores] = useState<number>(2);
  const [heavyReplicas, setHeavyReplicas] = useState<number>(1);
  const [heavyCores, setHeavyCores] = useState<number>(4);
  const [isTestingCloud, setIsTestingCloud] = useState(false);
  const [isRefreshingCluster, setIsRefreshingCluster] = useState(false);
  const [cloudTestResult, setCloudTestResult] = useState<{
    success: boolean;
    latencyMs?: number;
    message: string;
    messageAr?: string;
    details?: any;
  } | null>(null);

  const [isTestingLicense, setIsTestingLicense] = useState(false);
  const [licenseTestResult, setLicenseTestResult] = useState<{
    success: boolean;
    message?: string;
    messageAr?: string;
    latencyMs?: number;
    workersOnline?: number;
    activeCloudUrl?: string;
    solverSummary?: string;
    error?: string;
    errorAr?: string;
    fallbackAvailable?: boolean;
  } | null>(null);

  const [systemMetrics, setSystemMetrics] = useState<{
    totalMemoryGb: number;
    freeMemoryGb: number;
    cpuCount: number;
    platform: string;
    pythonConnected: boolean;
    pythonDetails?: {
      status?: string;
      redis?: boolean;
      workers_online?: number;
      worker_names?: string[];
      solvers?: Record<string, any>;
    } | null;
  } | null>(null);

  const [clusterTelemetry, setClusterTelemetry] = useState<ClusterStatusTelemetry | null>(null);
  const [copiedBash, setCopiedBash] = useState(false);
  const [downloadingArtifact, setDownloadingArtifact] = useState<string | null>(null);
  const [artifactDownloadError, setArtifactDownloadError] = useState<string | null>(null);

  useEffect(() => {
    setFormData(config);
  }, [config]);

  const fetchClusterAndSystemMetrics = async () => {
    setIsRefreshingCluster(true);
    try {
      const [cloudRes, clusterRes] = await Promise.all([
        fetch('/api/cloud/status', { headers: withEnterpriseAuthHeaders() }).catch(() => null),
        fetch('/api/cluster/status', { headers: withEnterpriseAuthHeaders() }).catch(() => null),
      ]);
      if (cloudRes && cloudRes.ok) {
        const data = await cloudRes.json();
        if (data.system) {
          setSystemMetrics({
            totalMemoryGb: data.system.totalMemoryGb,
            freeMemoryGb: data.system.freeMemoryGb,
            cpuCount: data.system.cpuCount,
            platform: data.system.platform,
            pythonConnected: Boolean(data.pythonConnected),
            pythonDetails: data.pythonDetails ?? null,
          });
        }
      }
      if (clusterRes && clusterRes.ok) {
        const cData = await clusterRes.json();
        setClusterTelemetry(cData);
      }
    } catch (err) {
      console.warn('Could not fetch cluster metrics:', err);
    } finally {
      setIsRefreshingCluster(false);
    }
  };

  useEffect(() => {
    if (!isOpen) return;
    fetchClusterAndSystemMetrics();
  }, [isOpen]);

  if (!isOpen) return null;

  const handleTestCloudConnection = async () => {
    if (readOnly) return;
    setIsTestingCloud(true);
    setCloudTestResult(null);

    const startMs = Date.now();
    try {
      let res = await fetch('/api/cloud/test-connection', {
        method: 'POST',
        headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ backendUrl: formData.backendUrl }),
      });
      // Production Caddy proxies /api/* directly to FastAPI (no Express /api/cloud/test-connection)
      if (res.status === 404) {
        res = await fetch('/api/cloud/status', {
          headers: withEnterpriseAuthHeaders(),
        });
      }
      const data = await res.json().catch(() => ({}));
      const latencyMs = data.latencyMs ?? (Date.now() - startMs);
      if (res.ok && (data.success || data.pythonConnected)) {
        const healthDetails = data.data ?? data.pythonDetails ?? data;
        setCloudTestResult({
          success: true,
          latencyMs,
          message: data.message || `Compute gateway connection verified (${latencyMs} ms).`,
          messageAr: data.messageAr || `تم التحقق من اتصال بوابة الحوسبة بنجاح (${latencyMs} ms).`,
          details: healthDetails,
        });
        setSystemMetrics((prev) =>
          prev
            ? { ...prev, pythonConnected: true, pythonDetails: healthDetails }
            : prev,
        );
        setFormData((prev) => ({
          ...prev,
          status: 'connected',
          lastTestedAt: new Date().toLocaleTimeString(isAr ? 'ar-EG' : 'en-US'),
        }));
        await fetchClusterAndSystemMetrics();
      } else {
        setCloudTestResult({
          success: false,
          latencyMs,
          message: data.error || `Compute gateway connection failed (HTTP ${res.status}).`,
          messageAr: data.errorAr || `فشل الاتصال ببوابة الحوسبة (HTTP ${res.status}).`,
        });
        setFormData((prev) => ({ ...prev, status: 'disconnected' }));
      }
    } catch (err: any) {
      setCloudTestResult({
        success: false,
        message: `Network connection error: ${err?.message || 'Unable to reach endpoint'}`,
        messageAr: `خطأ في الاتصال بالشبكة: ${err?.message || 'تعذر الوصول للرابط'}`,
      });
      setFormData((prev) => ({ ...prev, status: 'disconnected' }));
    } finally {
      setIsTestingCloud(false);
    }
  };

  const handleTestLicense = async () => {
    if (readOnly) return;
    setIsTestingLicense(true);
    setLicenseTestResult(null);

    const startMs = Date.now();
    try {
      const res = await fetch('/api/license/test', {
        method: 'POST',
        headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          host: formData.licenseServerHost,
          port: formData.licenseFlexNetPort,
          licenseType: formData.licenseType,
          locale,
        }),
      });
      if (res.status === 404) {
        // Production Caddy deployment: probe native FastAPI /api/health directly
        const healthRes = await fetch('/api/health', { headers: withEnterpriseAuthHeaders() });
        const healthData = await healthRes.json().catch(() => ({}));
        const latencyMs = Date.now() - startMs;
        const workersOnline = Number(healthData?.workers_online ?? 0);
        const solvers = healthData?.solvers || {};
        const solverSummary = Object.entries(solvers)
          .filter(([, info]: [string, any]) => info?.available)
          .map(([name, info]: [string, any]) => `${name}${info?.version ? ` (${info.version})` : ''}`)
          .join(', ');
        setLicenseTestResult({
          success: healthRes.ok,
          latencyMs,
          workersOnline,
          activeCloudUrl: formData.backendUrl || window.location.origin,
          solverSummary,
          message: healthRes.ok
            ? `Verified live compute gateway in ${latencyMs} ms. Active Celery workers: ${workersOnline}.${solverSummary ? ` Solvers: ${solverSummary}.` : ''}`
            : `Unable to verify solver readiness (HTTP ${healthRes.status}).`,
          messageAr: healthRes.ok
            ? `تم التحقق من جاهزية محركات الحوسبة خلال ${latencyMs} ms. عمال Celery النشطون: ${workersOnline}.${solverSummary ? ` المحركات: ${solverSummary}.` : ''}`
            : `تعذر التحقق من جاهزية محركات الحوسبة (HTTP ${healthRes.status}).`,
        });
        return;
      }
      const data = await res.json().catch(() => ({
        success: false,
        message: `HTTP ${res.status}`,
        messageAr: `رمز خطأ HTTP ${res.status}`,
      }));
      setLicenseTestResult(data);
    } catch (err: any) {
      setLicenseTestResult({
        success: false,
        message: 'Failed to send diagnostics probe to solver gateway.',
        messageAr: 'فشل إرسال طلب الفحص إلى بوابة المحركات.',
        error: err?.message,
        errorAr: err?.message,
      });
    } finally {
      setIsTestingLicense(false);
    }
  };

  const handleSave = async () => {
    if (readOnly) {
      onClose();
      return;
    }
    await onSaveConfig(formData);
    onClose();
  };

  const plannedWorkers = fastReplicas + workerReplicas + heavyReplicas;
  const plannedCores = fastReplicas * fastCores + workerReplicas * formData.parallelCores + heavyReplicas * heavyCores;
  const clusterScalingCommands = `# Windows PowerShell (${plannedWorkers} Workers: Fast ${fastReplicas}x${fastCores}c + Std ${workerReplicas}x${formData.parallelCores}c + Heavy ${heavyReplicas}x${heavyCores}c = ${plannedCores} Cores):
$env:NASEER_FAST_MPI_CORES="${fastCores}"; $env:NASEER_FAST_WORKER_CPUS="${fastCores}.0"; $env:NASEER_MPI_CORES_PER_WORKER="${formData.parallelCores}"; $env:NASEER_WORKER_CPUS="${formData.parallelCores}.0"; $env:NASEER_HEAVY_MPI_CORES="${heavyCores}"; $env:NASEER_HEAVY_WORKER_CPUS="${heavyCores}.0"; docker compose -p naseer -f docker-compose.production.yml up -d --scale worker-fast=${fastReplicas} --scale worker=${workerReplicas} --scale worker-heavy=${heavyReplicas}

# Linux / macOS Bash:
NASEER_FAST_MPI_CORES=${fastCores} NASEER_FAST_WORKER_CPUS=${fastCores}.0 NASEER_MPI_CORES_PER_WORKER=${formData.parallelCores} NASEER_WORKER_CPUS=${formData.parallelCores}.0 NASEER_HEAVY_MPI_CORES=${heavyCores} NASEER_HEAVY_WORKER_CPUS=${heavyCores}.0 docker compose -p naseer -f docker-compose.production.yml up -d --scale worker-fast=${fastReplicas} --scale worker=${workerReplicas} --scale worker-heavy=${heavyReplicas}

# Verify Live Cluster & 3 Queues:
curl http://localhost/api/health`;

  const copyClusterScalingBash = () => {
    navigator.clipboard.writeText(clusterScalingCommands);
    setCopiedBash(true);
    setTimeout(() => setCopiedBash(false), 2500);
  };

  const handleDownloadClusterArtifact = async (endpoint: string, filename: string) => {
    setArtifactDownloadError(null);
    setDownloadingArtifact(filename);
    try {
      const res = await fetch(endpoint, { headers: withEnterpriseAuthHeaders() });
      if (!res.ok) {
        const msg =
          res.status === 401 || res.status === 403
            ? isAr
              ? 'يتطلب تنزيل ملفات النشر صلاحية مدير (Admin).'
              : 'Administrator privileges are required to download cluster deployment files.'
            : isAr
              ? `تعذّر تنزيل ${filename} (HTTP ${res.status}).`
              : `Failed to download ${filename} (HTTP ${res.status}).`;
        setArtifactDownloadError(msg);
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setArtifactDownloadError(
        isAr
          ? `فشل الاتصال بالخادم أثناء تنزيل ${filename}.`
          : `Network error while downloading ${filename}: ${err?.message || 'unreachable'}`,
      );
    } finally {
      setDownloadingArtifact(null);
    }
  };

  const liveHealth = cloudTestResult?.details || clusterTelemetry || systemMetrics?.pythonDetails;
  const solverFlags = liveHealth?.solvers as Record<string, any> | undefined;
  const workerNodes: ClusterWorkerNode[] = Array.isArray(clusterTelemetry?.workers) ? clusterTelemetry!.workers : [];
  const isInitialClusterLoading = isRefreshingCluster && clusterTelemetry === null;
  const totalClusterCores = clusterTelemetry ? clusterTelemetry.total_cluster_cores : (workerReplicas * formData.parallelCores);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-slate-950/90">
      <div
        dir={isAr ? 'rtl' : 'ltr'}
        className={`bg-slate-900 border border-slate-800 rounded-2xl w-full max-w-4xl max-h-[92vh] flex flex-col shadow-2xl overflow-hidden ${
          isAr ? 'text-right' : 'text-left'
        }`}
      >
        {/* Header */}
        <div className="p-4 sm:p-5 border-b border-slate-800 bg-slate-900/90 flex items-center justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-11 h-11 rounded-xl bg-sky-500/15 border border-sky-500/30 flex items-center justify-center text-sky-400">
              <Cloud className="w-6 h-6" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-base sm:text-lg font-bold text-slate-100">
                  {isAr
                    ? 'مركز إدارة العنقود السحابي وتعدد العمال (HPC Cluster Gateway)'
                    : 'HPC Cluster & Multi-Worker Gateway'}
                </h2>
              </div>
              <p className="text-xs text-slate-400">
                {isAr
                  ? 'مراقبة حية لعقد Celery و MPI وتوسيع حاويات المعالجة المتوازية (OpenFOAM · CalculiX · Gmsh · ElmerFEM)'
                  : 'Live monitoring of Celery & MPI worker nodes and parallel solver scaling (OpenFOAM · CalculiX · Gmsh · ElmerFEM)'}
              </p>
            </div>
          </div>
          <button type="button"
            onClick={onClose}
            className="p-2 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition-colors"
            title={isAr ? 'إغلاق' : 'Close'}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-4 sm:p-6 overflow-y-auto space-y-6">
          {/* Quick Hardware & Cloud Capacity Summary */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono tabular-nums">
            <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800/80">
              <div className="flex items-center gap-2 text-xs text-slate-400 mb-1 font-sans">
                <Server className="w-4 h-4 text-emerald-400" />
                <span>{isAr ? 'عمال العنقود النشطون' : 'Active Workers'}</span>
              </div>
              <div className="text-lg font-bold text-emerald-300">
                {isInitialClusterLoading ? (isAr ? 'جاري الفحص...' : 'Checking...') : `${clusterTelemetry?.workers_online ?? 0} Workers`}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5 font-sans">
                {clusterTelemetry?.redis
                  ? isAr
                    ? 'وسيط Redis متصل ونشط'
                    : 'Redis broker connected'
                  : isAr
                    ? 'بانتظار تشغيل حاويات العنقود'
                    : 'Awaiting cluster worker connection'}
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800/80">
              <div className="flex items-center gap-2 text-xs text-slate-400 mb-1 font-sans">
                <Cpu className="w-4 h-4 text-sky-400" />
                <span>{isAr ? 'إجمالي أنوية العنقود (MPI)' : 'Total Cluster Cores (MPI)'}</span>
              </div>
              <div className="text-lg font-bold text-sky-300">
                {isInitialClusterLoading ? (isAr ? 'جاري الفحص...' : 'Checking...') : `${totalClusterCores} Cores`}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5 font-sans">
                {systemMetrics?.cpuCount
                  ? isAr
                    ? `أنوية الجهاز المضيف: ${systemMetrics.cpuCount} نواة`
                    : `Host CPUs: ${systemMetrics.cpuCount} cores`
                  : isAr
                    ? `${formData.parallelCores} أنوية لكل عامل`
                    : `${formData.parallelCores} cores per worker`}
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800/80">
              <div className="flex items-center gap-2 text-xs text-slate-400 mb-1 font-sans">
                <Activity className="w-4 h-4 text-amber-400" />
                <span>{isAr ? 'المهام الجارية / بالانتظار' : 'Active / Queued Jobs'}</span>
              </div>
              <div className="text-lg font-bold text-amber-300">
                {clusterTelemetry?.active_tasks_count ?? 0} / {clusterTelemetry?.queued_tasks_count ?? 0}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5 font-sans">
                {isAr ? 'مهام نشطة · مهام في طابور Celery' : 'Active jobs · Celery queue'}
              </div>
            </div>

            <div className="p-3 rounded-xl bg-slate-950/60 border border-slate-800/80">
              <div className="flex items-center gap-2 text-xs text-slate-400 mb-1 font-sans">
                <HardDrive className="w-4 h-4 text-indigo-400" />
                <span>{isAr ? 'الذاكرة العشوائية RAM' : 'Host Memory (RAM)'}</span>
              </div>
              <div className="text-lg font-bold text-indigo-300">
                {systemMetrics?.totalMemoryGb ? `${systemMetrics.totalMemoryGb} GB` : '—'}
              </div>
              <div className="text-[10px] text-slate-500 mt-0.5 font-sans">
                {systemMetrics?.freeMemoryGb
                  ? isAr
                    ? `${systemMetrics.freeMemoryGb} GB متاح حالياً`
                    : `${systemMetrics.freeMemoryGb} GB free`
                  : isAr
                    ? 'مجلد مشترك /app/jobs'
                    : 'Shared volume /app/jobs'}
              </div>
            </div>
          </div>

          {/* Live HPC Cluster Worker Nodes Table */}
          <div className="p-4 rounded-xl bg-slate-950/50 border border-slate-800 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-emerald-400" />
                <h3 className="text-sm font-bold text-slate-200">
                  {isAr
                    ? 'مراقب عقد الحوسبة المتوازية (Live Celery & MPI Worker Nodes)'
                    : 'Live Celery & MPI Worker Nodes'}
                </h3>
              </div>
              <button
                type="button"
                onClick={fetchClusterAndSystemMetrics}
                disabled={isRefreshingCluster}
                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingCluster ? 'animate-spin text-sky-400' : 'text-slate-400'}`} />
                <span>{isAr ? 'تحديث حالة العنقود' : 'Refresh Cluster'}</span>
              </button>
            </div>

            {workerNodes.length > 0 ? (
              <div className="overflow-x-auto rounded-lg border border-slate-800">
                <table className={`w-full text-xs ${isAr ? 'text-right' : 'text-left'} font-mono tabular-nums`}>
                  <thead className="bg-slate-900/90 text-slate-400 border-b border-slate-800 font-sans">
                    <tr>
                      <th className={`py-2 px-3 ${isAr ? 'text-right' : 'text-left'}`}>
                        {isAr ? 'اسم عقدة العامل (Worker Hostname)' : 'Worker Hostname'}
                      </th>
                      <th className={`py-2 px-3 ${isAr ? 'text-right' : 'text-left'}`}>
                        {isAr ? 'الحالة' : 'Status'}
                      </th>
                      <th className={`py-2 px-3 ${isAr ? 'text-right' : 'text-left'}`}>PID</th>
                      <th className={`py-2 px-3 ${isAr ? 'text-right' : 'text-left'}`}>
                        {isAr ? 'أنوية MPI/OpenMP' : 'MPI/OpenMP Cores'}
                      </th>
                      <th className={`py-2 px-3 ${isAr ? 'text-right' : 'text-left'}`}>
                        {isAr ? 'مهام نشطة' : 'Active Jobs'}
                      </th>
                      <th className={`py-2 px-3 ${isAr ? 'text-right' : 'text-left'}`}>
                        {isAr ? 'في الطابور' : 'Queued'}
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 bg-slate-950/60">
                    {workerNodes.map((node) => (
                      <tr key={node.name} className="hover:bg-slate-900/40">
                        <td className="py-2 px-3 text-sky-300 font-semibold">{node.name}</td>
                        <td className="py-2 px-3 text-emerald-400">{node.status}</td>
                        <td className="py-2 px-3 text-slate-400">{node.pid ?? '—'}</td>
                        <td className="py-2 px-3 text-slate-200">{node.mpi_cores} Cores</td>
                        <td className="py-2 px-3 text-amber-300">{node.active_tasks}</td>
                        <td className="py-2 px-3 text-slate-400">{node.queued_tasks}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="p-3 rounded-lg bg-slate-900/70 border border-slate-800 text-xs text-slate-400 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-2">
                <div>
                  {isAr ? (
                    <>
                      لا توجد عقد <code className="text-sky-300 font-mono">worker</code> متصلة حالياً في عنقود الحوسبة. استخدم ملفات التوسع أدناه لتشغيل عدة عمال بالتوازي على جهازك أو خادمك السحابي.
                    </>
                  ) : (
                    <>
                      No active <code className="text-sky-300 font-mono">worker</code> nodes detected in the compute cluster. Use the scaling files below to launch parallel solver workers locally or on a cloud host.
                    </>
                  )}
                </div>
              </div>
            )}

            {/* Live Container Solver Readiness Strip */}
            {solverFlags && Object.keys(solverFlags).length > 0 && (
              <div className="pt-2 border-t border-slate-800/80 flex flex-wrap items-center justify-between gap-2 text-[11px] font-mono">
                <span className="text-slate-400 font-sans font-semibold">
                  {isAr ? 'جاهزية المحركات الفيزيائية في العنقود:' : 'Cluster Solver Binary Readiness:'}
                </span>
                <div className="flex flex-wrap items-center gap-3 text-slate-300">
                  {Object.entries(solverFlags).map(([name, info]) => {
                    const ready = typeof info === 'object' && info !== null ? Boolean(info.available) : Boolean(info);
                    const isOptionalAddon = OPTIONAL_ADAPTER_KEYS.has(name);
                    if (!ready && isOptionalAddon) {
                      return (
                        <span
                          key={name}
                          title={
                            isAr
                              ? 'إضافة اختيارية للاقتران ثنائي الاتجاه preCICE v3 FSI — ثبّت صورة preCICE لتفعيلها'
                              : 'Optional preCICE v3 2-Way FSI add-on — install via preCICE image to enable'
                          }
                          className="text-amber-300/80"
                        >
                          {name.toUpperCase()}: {isAr ? 'اختياري (غير مثبّت)' : 'OPTIONAL (NOT INSTALLED)'}
                        </span>
                      );
                    }
                    return (
                      <span
                        key={name}
                        className={ready ? 'text-emerald-300' : 'text-rose-300'}
                      >
                        {name.toUpperCase()}: {ready ? 'READY' : 'MISSING'}
                      </span>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Section 1: Cloud Server Backend Connection */}
          <div className="p-4 rounded-xl bg-slate-950/40 border border-slate-800 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Globe className="w-4 h-4 text-sky-400" />
                <h3 className="text-sm font-bold text-slate-200">
                  {isAr
                    ? '1. عنوان بوابة محركات المحاكاة (FastAPI Gateway Endpoint)'
                    : '1. Solver Compute Gateway Endpoint'}
                </h3>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={readOnly}
                  onClick={() => setFormData((prev) => ({ ...prev, backendUrl: 'http://127.0.0.1:8000' }))}
                  className="px-2 py-0.5 rounded text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {isAr ? 'عنقود محلي (Local Cluster)' : 'Local Cluster'}
                </button>
                <button
                  type="button"
                  disabled={readOnly}
                  onClick={() => setFormData((prev) => ({ ...prev, backendUrl: 'http://192.168.1.100:8000' }))}
                  className="px-2 py-0.5 rounded text-[11px] bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {isAr ? 'خادم مصنع محلي (LAN)' : 'On-Prem LAN Server'}
                </button>
                <button type="button" disabled={readOnly} onClick={() => setFormData((p) => ({ ...p, backendUrl: 'https://cae.yourdomain.com' }))} className="px-2 py-0.5 rounded text-[11px] bg-slate-800 hover:bg-slate-700 text-sky-300 border border-sky-500/40 disabled:opacity-40">{isAr ? 'خادم سحابي (HTTPS)' : 'Cloud VPS (HTTPS)'}</button>
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <div className="sm:col-span-2">
                <label className="block text-xs text-slate-400 mb-1">
                  {isAr
                    ? 'رابط بوابة محركات المحاكاة (FastAPI / Celery Gateway URL):'
                    : 'Compute Gateway URL (FastAPI / Celery):'}
                </label>
                <input
                  type="text"
                  disabled={readOnly}
                  value={formData.backendUrl}
                  onChange={(e) => setFormData({ ...formData, backendUrl: e.target.value })}
                  placeholder="https://compute.your-domain.com"
                  dir="ltr"
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-200 font-mono focus:border-sky-500 focus:outline-none disabled:opacity-50"
                />
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  {isAr ? 'فحص الاتصال الحي:' : 'Live Connection Probe:'}
                </label>
                <button
                  type="button"
                  onClick={handleTestCloudConnection}
                  disabled={readOnly || isTestingCloud}
                  title={readOnly ? (isAr ? 'وضع المشاهد لا يسمح بفحص الاتصال' : 'Viewer role cannot trigger cluster diagnostics') : undefined}
                  className="w-full h-9 flex items-center justify-center gap-1.5 px-3 rounded-lg text-xs font-semibold bg-sky-500/10 hover:bg-sky-500/20 text-sky-300 border border-sky-500/30 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${isTestingCloud ? 'animate-spin' : ''}`} />
                  <span>
                    {isTestingCloud
                      ? isAr
                        ? 'جارِ فحص البوابة...'
                        : 'Testing Gateway...'
                      : isAr
                        ? 'فحص الاتصال والزمن'
                        : 'Test Connection'}
                  </span>
                </button>
              </div>
            </div>

            {/* Cloud Test Result Box */}
            {cloudTestResult && (
              <div
                dir={isAr ? 'rtl' : 'ltr'}
                className={`p-3 rounded-lg border text-xs flex items-start gap-2 ${
                  cloudTestResult.success
                    ? 'bg-emerald-950/30 border-emerald-800/60 text-emerald-300'
                    : 'bg-rose-950/30 border-rose-800/60 text-rose-300'
                }`}
              >
                {cloudTestResult.success ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                )}
                <div className="flex-1">
                  <div className="font-bold">
                    {isAr
                      ? cloudTestResult.messageAr || cloudTestResult.message
                      : cloudTestResult.message}
                  </div>
                  {cloudTestResult.latencyMs !== undefined && (
                    <div className="text-[11px] font-mono mt-0.5 opacity-80">
                      {isAr
                        ? `زمن الاستجابة الحقيقي (Latency): ${cloudTestResult.latencyMs} ms`
                        : `Measured Round-Trip Latency: ${cloudTestResult.latencyMs} ms`}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Storage directory, Worker Replicas & MPI Cores configuration */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-slate-800/60">
              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  {isAr ? 'مجلد العمل المشترك (Shared Workspace):' : 'Shared Workspace Directory:'}
                </label>
                <input
                  type="text"
                  disabled={readOnly}
                  value={formData.workingDirectory}
                  onChange={(e) => setFormData({ ...formData, workingDirectory: e.target.value })}
                  placeholder="/app/jobs"
                  dir="ltr"
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-200 font-mono focus:border-sky-500 focus:outline-none disabled:opacity-50"
                />
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  {isAr ? 'نسخ البركة القياسية (Standard · worker):' : 'Standard Pool Replicas (worker):'}
                </label>
                <select
                  disabled={readOnly}
                  value={workerReplicas}
                  onChange={(e) => setWorkerReplicas(Number(e.target.value))}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-200 font-mono focus:border-sky-500 focus:outline-none disabled:opacity-50"
                >
                  <option value={1}>
                    {isAr ? '1 Worker (مهمة واحدة باللحظة)' : '1 Worker (Single Job)'}
                  </option>
                  <option value={2}>
                    {isAr ? '2 Workers (مهمتان بالتوازي)' : '2 Workers (Parallel Pair)'}
                  </option>
                  <option value={4}>
                    {isAr ? '4 عمال (موصى به للمسح و GCI)' : '4 Workers (Sweeps & GCI)'}
                  </option>
                  <option value={8}>
                    {isAr ? '8 Workers (خادم سحابي متقدم)' : '8 Workers (High-Throughput Node)'}
                  </option>
                  <option value={16}>
                    {isAr ? '16 Workers (عنقود سحابي تجاري)' : '16 Workers (Enterprise Cluster)'}
                  </option>
                </select>
              </div>

              <div>
                <label className="block text-xs text-slate-400 mb-1">
                  {isAr ? 'أنوية البركة القياسية (Cores/Worker):' : 'Standard Cores / Worker (MPI):'}
                </label>
                <select
                  disabled={readOnly}
                  value={formData.parallelCores}
                  onChange={(e) => setFormData({ ...formData, parallelCores: Number(e.target.value) })}
                  className="w-full bg-slate-900 border border-slate-700 rounded-lg px-3 py-2 text-xs text-slate-200 font-mono focus:border-sky-500 focus:outline-none disabled:opacity-50"
                >
                  <option value={2}>2 Cores / Worker</option>
                  <option value={4}>4 Cores / Worker</option>
                  <option value={8}>8 Cores / Worker</option>
                  <option value={16}>16 Cores / Worker</option>
                  <option value={32}>32 Cores / Worker</option>
                  <option value={64}>64 Cores / Worker</option>
                </select>
              </div>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 pt-1">
              <div className="rounded-lg border border-emerald-500/20 bg-slate-900/60 p-3 space-y-2">
                <div className="text-[11px] font-semibold text-emerald-300">
                  {isAr ? 'البركة السريعة (worker-fast · queue_fast)' : 'Fast Pool (worker-fast · queue_fast)'}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-1">{isAr ? 'عدد النسخ:' : 'Replicas:'}</label>
                    <select disabled={readOnly} value={fastReplicas} onChange={(e) => setFastReplicas(Number(e.target.value))} className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200 font-mono">
                      {[0, 1, 2, 3, 4].map((n) => <option key={n} value={n}>{n} {isAr ? 'عامل' : n === 1 ? 'Worker' : 'Workers'}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-1">{isAr ? 'أنوية/عامل:' : 'Cores / Worker:'}</label>
                    <select disabled={readOnly} value={fastCores} onChange={(e) => setFastCores(Number(e.target.value))} className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200 font-mono">
                      {[1, 2, 4].map((c) => <option key={c} value={c}>{c} Cores</option>)}
                    </select>
                  </div>
                </div>
              </div>
              <div className="rounded-lg border border-purple-500/20 bg-slate-900/60 p-3 space-y-2">
                <div className="text-[11px] font-semibold text-purple-300">
                  {isAr ? 'البركة الثقيلة (worker-heavy · queue_heavy)' : 'Heavy Pool (worker-heavy · queue_heavy)'}
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-1">{isAr ? 'عدد النسخ:' : 'Replicas:'}</label>
                    <select disabled={readOnly} value={heavyReplicas} onChange={(e) => setHeavyReplicas(Number(e.target.value))} className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200 font-mono">
                      {[0, 1, 2, 4].map((n) => <option key={n} value={n}>{n} {isAr ? 'عامل' : n === 1 ? 'Worker' : 'Workers'}</option>)}
                    </select>
                  </div>
                  <div>
                    <label className="block text-[10px] text-slate-400 mb-1">{isAr ? 'أنوية/عامل:' : 'Cores / Worker:'}</label>
                    <select disabled={readOnly} value={heavyCores} onChange={(e) => setHeavyCores(Number(e.target.value))} className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2 py-1.5 text-xs text-slate-200 font-mono">
                      {[2, 4, 8, 16, 32].map((c) => <option key={c} value={c}>{c} Cores</option>)}
                    </select>
                  </div>
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-sky-500/25 bg-sky-500/5 px-3 py-1.5 text-[11px] font-mono text-sky-200">
              <span>{isAr ? 'التوزيع المخطط في الأمر أدناه:' : 'Planned Allocation in Command Below:'}</span>
              <span className="font-semibold text-sky-300">
                {plannedWorkers}w · {plannedCores} Cores (Fast {fastReplicas}×{fastCores}c · Std {workerReplicas}×{formData.parallelCores}c · Heavy {heavyReplicas}×{heavyCores}c)
              </span>
            </div>
            <div className="rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-[11px] leading-relaxed text-amber-200/90">
              <strong className="text-amber-300">Live Telemetry:</strong>{' '}
              {isAr
                ? 'الشريط العلوي (Workers · Cores) يعرض فقط عقد الحوسبة الفعلية المتصلة حالياً عبر Celery. تغيير عدد العمال هنا يُحدّث أمر التوسيع أدناه حتى تنفّذ الأمر على الخادم.'
                : 'The header capacity indicator reports only live Celery worker nodes currently connected. Changing worker replicas below updates the deployment command until executed on your host.'}
            </div>
          </div>

          {/* Section 2: Ready-to-Run Multi-Worker Compose & Automated Ubuntu Cloud Script */}
          <div className="p-4 rounded-xl bg-slate-950/40 border border-slate-800 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Terminal className="w-4 h-4 text-emerald-400" />
                <h3 className="text-sm font-bold text-slate-200">
                  {isAr
                    ? '2. ملفات التوسع المتوازي وتجهيز الخوادم السحابية (Ready-to-Run HPC Files)'
                    : '2. Parallel Scaling & Cloud Deployment Files'}
                </h3>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={downloadingArtifact !== null}
                  onClick={() => handleDownloadClusterArtifact('/api/cluster/compose-file', 'docker-compose.cluster.yml')}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium bg-sky-500/15 hover:bg-sky-500/25 disabled:opacity-50 text-sky-300 border border-sky-500/30 transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>
                    {downloadingArtifact === 'docker-compose.cluster.yml'
                      ? isAr ? 'جاري التنزيل...' : 'Downloading...'
                      : isAr ? 'تنزيل docker-compose.cluster.yml' : 'Download docker-compose.cluster.yml'}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={downloadingArtifact !== null}
                  onClick={() => handleDownloadClusterArtifact('/api/cluster/deploy-script', 'deploy-hpc-cluster.sh')}
                  className="flex items-center gap-1.5 px-2.5 py-1 rounded text-xs font-medium bg-emerald-500/15 hover:bg-emerald-500/25 disabled:opacity-50 text-emerald-300 border border-emerald-500/30 transition-colors"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>
                    {downloadingArtifact === 'deploy-hpc-cluster.sh'
                      ? isAr ? 'جاري التنزيل...' : 'Downloading...'
                      : isAr ? 'تنزيل deploy-hpc-cluster.sh' : 'Download deploy-hpc-cluster.sh'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={copyClusterScalingBash}
                  className="flex items-center gap-1 px-2.5 py-1 rounded text-xs bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 transition-colors"
                >
                  {copiedBash ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedBash ? (isAr ? 'تم النسخ!' : 'Copied!') : isAr ? 'نسخ الأوامر' : 'Copy Commands'}</span>
                </button>
              </div>
            </div>
            {artifactDownloadError && (
              <div className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-200">
                {artifactDownloadError}
              </div>
            )}
            <pre
              dir="ltr"
              className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-[11px] font-mono text-emerald-400 overflow-x-auto text-left"
            >
              {clusterScalingCommands}
            </pre>
          </div>

          {/* Section 3: CAE Solvers & Optional External Cluster Verification */}
          <div className="p-4 rounded-xl bg-slate-950/40 border border-slate-800 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Shield className="w-4 h-4 text-emerald-400" />
                <h3 className="text-sm font-bold text-slate-200">
                  {isAr
                    ? '3. فحص جاهزية المحركات الفيزيائية (OpenFOAM · CalculiX · Gmsh · ElmerFEM)'
                    : '3. Physics Solver Binary Readiness (OpenFOAM · CalculiX · Gmsh · ElmerFEM)'}
                </h3>
              </div>
              <button
                type="button"
                onClick={handleTestLicense}
                disabled={readOnly || isTestingLicense}
                title={readOnly ? (isAr ? 'وضع المشاهد لا يسمح بفحص العنقود' : 'Viewer role cannot trigger cluster diagnostics') : undefined}
                className="flex items-center justify-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-300 border border-emerald-500/30 transition-all disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <Shield className={`w-3.5 h-3.5 ${isTestingLicense ? 'animate-spin' : ''}`} />
                <span>
                  {isTestingLicense
                    ? isAr
                      ? 'جارِ فحص الجاهزية...'
                      : 'Probing Solvers...'
                    : isAr
                      ? 'فحص جاهزية محركات الحوسبة'
                      : 'Verify Solver Readiness'}
                </span>
              </button>
            </div>

            {licenseTestResult && (
              <div
                dir={isAr ? 'rtl' : 'ltr'}
                className={`p-3 rounded-lg border text-xs flex items-start gap-2 ${
                  licenseTestResult.success
                    ? 'bg-emerald-950/30 border-emerald-800/60 text-emerald-300'
                    : 'bg-amber-950/30 border-amber-800/60 text-amber-300'
                }`}
              >
                {licenseTestResult.success ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                )}
                <div className="flex-1">
                  <div className="font-bold">
                    {licenseTestResult.success &&
                    licenseTestResult.activeCloudUrl &&
                    licenseTestResult.workersOnline !== undefined &&
                    licenseTestResult.latencyMs !== undefined
                      ? licenseTestResult.workersOnline > 0
                        ? isAr
                          ? `تم التحقق الفعلي من بوابة الحوسبة (${licenseTestResult.activeCloudUrl}) خلال ${licenseTestResult.latencyMs} ms. عمال Celery النشطون: ${licenseTestResult.workersOnline}. المحركات: ${licenseTestResult.solverSummary || 'تحقق من حاوية العامل'}.`
                          : `Verified live compute gateway (${licenseTestResult.activeCloudUrl}) in ${licenseTestResult.latencyMs} ms. Active Celery workers: ${licenseTestResult.workersOnline}. Solvers: ${licenseTestResult.solverSummary || 'check worker container'}.`
                        : isAr
                          ? `خادم الحوسبة يعمل على ${licenseTestResult.activeCloudUrl} (${licenseTestResult.latencyMs} ms)، لكن لم يُرصد عامل Celery نشط (workers_online=${licenseTestResult.workersOnline}).`
                          : `Compute API is online at ${licenseTestResult.activeCloudUrl} (${licenseTestResult.latencyMs} ms), but no active Celery workers were detected (workers_online=${licenseTestResult.workersOnline}).`
                      : isAr
                        ? licenseTestResult.messageAr || licenseTestResult.message || licenseTestResult.errorAr || licenseTestResult.error
                        : licenseTestResult.message || licenseTestResult.error}
                  </div>
                  {(isAr ? licenseTestResult.errorAr || licenseTestResult.error : licenseTestResult.error) &&
                    (isAr ? licenseTestResult.messageAr || licenseTestResult.message : licenseTestResult.message) && (
                      <div className="text-[11px] font-mono mt-0.5 text-amber-400">
                        {isAr ? licenseTestResult.errorAr || licenseTestResult.error : licenseTestResult.error}
                      </div>
                    )}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Modal Footer */}
        <div className="p-4 border-t border-slate-800 bg-slate-900/90 flex items-center justify-between">
          <button type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-300 transition-colors"
          >
            {isAr ? 'إلغاء' : 'Cancel'}
          </button>
          <div className="flex items-center gap-2">
            <button type="button"
              onClick={handleSave}
              disabled={readOnly}
              title={readOnly ? (isAr ? 'وضع المشاهد لا يسمح بتعديل إعدادات العنقود' : 'Viewer role cannot modify HPC workspace configuration') : undefined}
              className="flex items-center gap-1.5 px-5 py-2 rounded-xl text-xs font-bold bg-sky-600 hover:bg-sky-500 disabled:opacity-40 disabled:cursor-not-allowed text-white shadow-lg shadow-sky-500/20 transition-all active:scale-95"
            >
              <Check className="w-4 h-4" />
              <span>
                {readOnly
                  ? isAr
                    ? 'وضع القراءة فقط (Viewer)'
                    : 'Read-Only Mode (Viewer)'
                  : isAr
                    ? 'حفظ وتطبيق إعدادات العنقود'
                    : 'Save & Apply Cluster Settings'}
              </span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
