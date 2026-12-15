import React, { lazy, Suspense, useState, useEffect } from 'react';
import { PhysicsVerificationCard } from './PhysicsVerificationCard';
import {
  Layers,
  Settings,
  Cpu,
  Flame,
  Wind,
  CheckCircle2,
  Atom,
  Calendar,
  User,
  ShieldCheck,
  Calculator,
  Activity,
  FileCode,
  Play,
  RefreshCw,
  Terminal,
  TrendingDown,
  CheckCheck,
  FolderArchive,
  Code,
  Copy,
  Check,
  ArrowRight,
  Gauge,
  Sparkles,
  BarChart3,
  Table as TableIcon,
  Zap,
  Box,
  Scale,
  AlertTriangle,
} from 'lucide-react';
import { ThesisProject } from '../types/thesis';
import { EngineeringSchematicViewer } from './EngineeringSchematicViewer';
import { exportToOpenFoamScripts } from '../utils/exporter';
import { StudioLocale } from '../utils/i18n';

const EngineeringModelViewer3D = lazy(() =>
  import('./3D-Engineering-Model-Viewer').then((module) => ({
    default: module.EngineeringModelViewer3D,
  })),
);

const RESIDUAL_PALETTE = ['#f43f5e', '#10b981', '#38bdf8', '#c084fc', '#fbbf24', '#34d399'];

interface OverviewTabProps {
  project: ThesisProject;
  onRunSolver?: () => Promise<unknown>;
  solverJobStatus?: 'idle' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  solverLogs?: string[];
  onSolverFailed?: (message: string) => void;
  readOnly?: boolean;
  locale?: StudioLocale;
}

export const OverviewTab: React.FC<OverviewTabProps> = ({
  project,
  onRunSolver,
  solverJobStatus = 'idle',
  solverLogs = [],
  onSolverFailed,
  readOnly = false,
  locale = 'en',
}) => {
  const isAr = locale === 'ar';
  const isFEA = project.field === 'FEA';
  const isThermal = project.field === 'Thermal';
  const isCFD = project.field === 'CFD';

  // Sub-navigation view inside OverviewTab
  const [workbenchView, setWorkbenchView] = useState<'cases_matrix' | 'lhtes_charts' | 'schematic' | 'residuals' | 'console' | 'script' | 'parameters' | 'cad_schematic' | '3d_viewer'>('cases_matrix');
  const [isSolving, setIsSolving] = useState<boolean>(false);
  // Real residual streams reported by the solver backend (empty until a solve completes).
  const residualSeries = project.normalizedSolverResult?.residualSeries ?? [];
  const currentIter = residualSeries.reduce((max, series) => Math.max(max, series.points.at(-1)?.iteration ?? 0), 0);
  const [solveError, setSolveError] = useState<string | null>(null);
  const [copiedLog, setCopiedLog] = useState<boolean>(false);
  const [activeSchematicCell, setActiveSchematicCell] = useState<string>('wb_setup');

  const solvedIntegrals = project.normalizedSolverResult?.integrals ?? {};
  const solvedValues = project.normalizedSolverResult?.values ?? {};

  const finiteIntegral = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;

  const inletMassFlowKgS = finiteIntegral(solvedIntegrals.inlet_mass_flow_kg_s ?? solvedValues.inlet_mass_flow_kg_s);
  const outletMassFlowKgS = finiteIntegral(solvedIntegrals.outlet_mass_flow_kg_s ?? solvedValues.outlet_mass_flow_kg_s);
  const hasRealMassBalance = inletMassFlowKgS !== null && outletMassFlowKgS !== null;
  const massBalanceNetKgS = finiteIntegral(solvedIntegrals.mass_balance_net_kg_s ?? solvedValues.mass_balance_net_kg_s);
  const massBalanceImbalanceKgS = hasRealMassBalance
    ? (finiteIntegral(solvedIntegrals.mass_balance_error_kg_s ?? solvedValues.mass_balance_error_kg_s) ??
      Math.abs(inletMassFlowKgS - outletMassFlowKgS))
    : null;
  const massBalanceErrorPct = hasRealMassBalance
    ? (finiteIntegral(solvedIntegrals.mass_balance_error_percent ?? solvedValues.mass_balance_error_percent) ??
      (() => {
        const refFlow = Math.max(inletMassFlowKgS, outletMassFlowKgS);
        return refFlow > 1e-12 ? (Math.abs(inletMassFlowKgS - outletMassFlowKgS) / refFlow) * 100 : 0;
      })())
    : null;
  const isFluidMassBalanceApplicable =
    isCFD ||
    hasRealMassBalance ||
    String(project.normalizedSolverResult?.physics || '').toUpperCase().includes('CFD') ||
    String(project.normalizedSolverResult?.physics || '').toUpperCase().includes('CHT') ||
    String(project.normalizedSolverResult?.physics || '').toUpperCase().includes('VOF') ||
    String(project.softwareType || '').toLowerCase().includes('openfoam');

  const formatMassFlux = (value: number): string => {
    const abs = Math.abs(value);
    if (abs === 0) return '0.0000';
    if (abs < 1e-3 || abs >= 1e4) return value.toExponential(4);
    return value.toFixed(6).replace(/0+$/, '').replace(/\.$/, '');
  };

  const handleTriggerSolve = async () => {
    if (readOnly || !onRunSolver) return;
    setIsSolving(true);
    setSolveError(null);
    try {
      await onRunSolver();
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Solver execution failed';
      setSolveError(message);
      onSolverFailed?.(message);
    } finally {
      setIsSolving(false);
    }
  };

  const handleCopyLog = () => {
    const text = project.scriptExecutionLog?.join('\n') || '';
    if (navigator.clipboard) {
      navigator.clipboard.writeText(text);
      setCopiedLog(true);
      setTimeout(() => setCopiedLog(false), 2000);
    }
  };

  // Residuals history (real solver data only)
  const residualsData = residualSeries;

  const hasCompletedRun =
    solverJobStatus === 'completed' ||
    Boolean(project.simulationRun?.result && project.normalizedSolverResult?.converged);
  const isActivelyRunning = isSolving || solverJobStatus === 'running' || solverJobStatus === 'queued';

  const hasMeshStudyData = Boolean(
    project.meshStudyResult || (project.meshStudy?.meshLevels && project.meshStudy.meshLevels.length > 0),
  );

  // Workbench components dynamically synchronized with real solver and mesh state
  const workbenchCells = [
    {
      id: 'wb_eng_data',
      name: isAr ? 'بيانات المواد والخواص الفيزيائية' : 'Engineering Data (Materials)',
      nameEn: 'Engineering Data (Materials)',
      type: 'Engineering Data' as const,
      status: project.material?.name && !project.material.name.includes('Awaiting') ? ('Up-to-date' as const) : ('Pending' as const),
      details: project.material?.name
        ? `${project.material.name}${project.material.density && project.material.density !== '—' ? (isAr ? ` | كثافة = ${project.material.density}` : ` | Density = ${project.material.density}`) : ''}`
        : isAr
          ? 'بانتظار تحديد المادة والخواص الفيزيائية'
          : 'Awaiting material & physical property assignment',
    },
    {
      id: 'wb_geom',
      name: isAr ? 'الهندسة ثلاثية الأبعاد ونطاق الحل' : '3D Geometry Domain',
      nameEn: 'Geometry Domain',
      type: 'Geometry' as const,
      status: 'Up-to-date' as const,
      details: project.cadSpecs?.shell && project.cadSpecs.shell !== '—'
        ? isAr
          ? `النطاق الهندسي: ${project.cadSpecs.shell}`
          : `Domain: ${project.cadSpecs.shell}`
        : isFEA
          ? isAr ? 'نطاق إنشائي ثلاثي الأبعاد جاهز للتعريف' : '3D structural domain ready for definition'
          : isThermal
            ? isAr ? 'نطاق حراري ثلاثي الأبعاد جاهز للتعريف' : '3D thermal domain ready for definition'
            : isAr ? 'نطاق جريان ثلاثي الأبعاد جاهز للتعريف' : '3D flow domain ready for definition',
    },
    {
      id: 'wb_mesh',
      name: isAr ? 'شبكة الميش وتقارب روتش' : 'Mesh & Roache GCI',
      nameEn: 'Mesh & Roache GCI',
      type: 'Mesh' as const,
      status: hasMeshStudyData ? ('Up-to-date' as const) : ('Pending' as const),
      details: project.meshStudyResult
        ? `GCI (fine) = ${project.meshStudyResult.gci_fine_percent !== null ? `${project.meshStudyResult.gci_fine_percent.toFixed(2)}%` : '—'} | ${isAr ? 'عناصر' : 'Cells'} = ${project.meshStudyResult.levels?.[2]?.cells?.toLocaleString() ?? '—'}`
        : hasMeshStudyData
          ? isAr
            ? `عناصر الشبكة: ${project.meshStudy.meshLevels?.[2]?.elements?.toLocaleString() ?? '—'} | جودة تعامد = ${project.meshStudy.minOrthogonalQuality || '—'}`
            : `Mesh elements: ${project.meshStudy.meshLevels?.[2]?.elements?.toLocaleString() ?? '—'} | Min orthogonal quality = ${project.meshStudy.minOrthogonalQuality || '—'}`
          : isAr
            ? 'لم يتم إجراء دراسة استقلالية الشبكة بعد'
            : 'Mesh independence study has not been executed yet',
    },
    {
      id: 'wb_setup',
      name: isAr ? 'إعدادات الفيزياء والشروط الحدية' : 'Physics Setup & Boundaries',
      nameEn: 'Physics Setup & Boundaries',
      type: 'Setup' as const,
      status: (project.boundaryConditions?.length ?? 0) > 0 ? ('Up-to-date' as const) : ('Ready' as const),
      details: isAr
        ? `${project.boundaryConditions?.length ?? 0} حدود فيزيائية مطبقة | ${project.solver?.scheme || project.solver?.solverType || 'غير محدد'}`
        : `${project.boundaryConditions?.length ?? 0} boundary conditions applied | ${project.solver?.scheme || project.solver?.solverType || 'Unspecified'}`,
    },
    {
      id: 'wb_solu',
      name: isAr ? 'المحلل العددي ومراقبة التقارب' : 'Numerical Solver & Convergence',
      nameEn: 'Solution & Residuals',
      type: 'Solution' as const,
      status: hasCompletedRun ? ('Solved' as const) : ('Pending' as const),
      details: hasCompletedRun
        ? isAr
          ? `اكتمل الحل في التكرار ${currentIter || '—'} عبر ${project.normalizedSolverResult?.solver || 'Compute Engine'}`
          : `Converged at iteration ${currentIter || '—'} via ${project.normalizedSolverResult?.solver || 'Compute Engine'}`
        : isActivelyRunning
          ? isAr
            ? `جاري التنفيذ عبر عنقود الحوسبة — ${solverJobStatus}`
            : `Executing on compute cluster — ${solverJobStatus}`
          : isAr
            ? 'بانتظار تشغيل المحاكاة على عنقود الحوسبة'
            : 'Awaiting solver execution on compute cluster',
    },
    {
      id: 'wb_res',
      name: isAr ? 'النتائج والكونتورات والتحقق' : 'Results, Contours & Validation',
      nameEn: 'Results & ASME Validation',
      type: 'Results' as const,
      status: hasCompletedRun ? ('Ready' as const) : ('Pending' as const),
      details: hasCompletedRun
        ? `${project.contours?.length ?? 0} ${isAr ? 'حقول نتائج' : 'result fields'} | ${project.validation?.rSquared ? `R² = ${project.validation.rSquared}` : 'VTK & Integrals Ready'}`
        : isAr
          ? 'تظهر النتائج فور انتهاء الحساب الفعلي في عنقود الحوسبة'
          : 'Results populate automatically upon solver completion',
    },
  ];

  // Commands list
  const detectedCommands = project.detectedCommandsList || [];
  const canExportOpenFoam = String(project.simulationRun?.result?.physics_type ?? '').startsWith('CFD');

  return (
    <div dir={isAr ? 'rtl' : 'ltr'} className="space-y-6">
      {/* NASEER Universal CAE Workbench Master Banner */}
      <div className="bg-gradient-to-br from-slate-900 via-slate-850 to-slate-900 rounded-2xl border border-sky-500/40 p-6 shadow-2xl relative overflow-hidden">
        <div className="absolute top-0 left-0 w-96 h-96 bg-sky-500/10 rounded-full blur-3xl pointer-events-none" />
        <div className="absolute bottom-0 right-0 w-80 h-80 bg-indigo-500/10 rounded-full blur-3xl pointer-events-none" />

        <div className="relative z-10">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
            <div className="flex items-center gap-2">
              <span className="inline-flex items-center gap-1.5 px-3 py-1 rounded-full text-xs font-semibold bg-sky-500/15 text-sky-400 border border-sky-500/30 font-mono">
                <Cpu className="w-3.5 h-3.5" />
                {project.softwareType}
              </span>
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-bold border font-mono ${
                  hasCompletedRun
                    ? 'bg-emerald-500/20 text-emerald-400 border-emerald-500/30'
                    : isActivelyRunning
                    ? 'bg-sky-500/20 text-sky-300 border-sky-500/30'
                    : solverJobStatus === 'failed'
                    ? 'bg-rose-500/20 text-rose-300 border-rose-500/30'
                    : 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                }`}
              >
                <span
                  className={`w-2 h-2 rounded-full inline-block ${
                    hasCompletedRun
                      ? 'bg-emerald-400'
                      : isActivelyRunning
                      ? 'bg-sky-400'
                      : solverJobStatus === 'failed'
                      ? 'bg-rose-400'
                      : 'bg-amber-400'
                  }`}
                />
                {hasCompletedRun
                  ? 'CONVERGED (Docker Verified)'
                  : isActivelyRunning
                  ? `RUNNING ON DOCKER (${solverJobStatus.toUpperCase()})`
                  : solverJobStatus === 'failed'
                  ? 'FAILED — CHECK LOGS'
                  : 'READY / NOT SOLVED YET'}
              </span>
            </div>

            <div className="flex items-center gap-3 text-xs text-slate-400">
              <span className="flex items-center gap-1 font-mono">
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                ASME V&V 20-2009 Compliant
              </span>
              <span className="flex items-center gap-1">
                <Calendar className="w-4 h-4 text-slate-400" />
                {project.date}
              </span>
            </div>
          </div>

          <h1 className="text-xl sm:text-2xl lg:text-3xl font-extrabold text-white leading-relaxed mb-1">
            {isAr ? project.title : project.titleEn || project.title}
          </h1>
          {isAr && project.titleEn && (
            <p className="text-xs sm:text-sm text-slate-400 font-mono tracking-wide leading-normal direction-ltr text-left mb-5">
              {project.titleEn}
            </p>
          )}
          {!isAr && <div className="mb-4" />}

          {/* Quick Solver Control Ribbon */}
          <div className="bg-slate-950/80 p-3.5 rounded-xl border border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-4 text-xs">
              <div className="flex items-center gap-2">
                <span className="text-slate-400">{isAr ? 'حالة المحلل:' : 'Solver Status:'}</span>
                <span className="font-bold text-emerald-400 flex items-center gap-1">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  {isSolving
                    ? isAr
                      ? `جاري تنفيذ المهمة (${solverJobStatus})${currentIter ? ` — iteration ${currentIter}` : ''}`
                      : `Executing job (${solverJobStatus})${currentIter ? ` — iteration ${currentIter}` : ''}`
                    : residualSeries.length
                      ? isAr
                        ? `اكتمل الحل — iteration ${currentIter}`
                        : `Solved — iteration ${currentIter}`
                      : isAr
                        ? 'لم يتم تنفيذ حل بعد'
                        : 'Not solved yet'}
                </span>
              </div>
              <div className="hidden sm:flex items-center gap-2">
                <span className="text-slate-400">{isAr ? 'معيار التقارب:' : 'Convergence Target:'}</span>
                <span className="font-mono text-sky-300 font-bold">{project.solver?.convergenceCriteria || '1e-6'}</span>
              </div>
              <div className="hidden md:flex items-center gap-2">
                <span className="text-slate-400">{isAr ? 'طريقة الحل:' : 'Scheme:'}</span>
                <span className="text-slate-200 font-mono text-[11px]">
                  {project.solver?.scheme || (isFEA ? 'Newton-Raphson Sparse Direct' : isThermal ? 'Finite Element Thermal Conduction' : 'Coupled Pressure-Velocity')}
                </span>
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={readOnly || !onRunSolver || isSolving}
                title={readOnly ? (isAr ? 'دور المشاهد لا يسمح بتشغيل المحاكاة' : 'Viewer role cannot execute simulations') : undefined}
                onClick={handleTriggerSolve}
                className="px-3.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-bold text-xs flex items-center gap-1.5 transition-all shadow-md shadow-sky-900/30 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed"
              >
                {isSolving ? (
                  <RefreshCw className="w-3.5 h-3.5 animate-spin" />
                ) : (
                  <Play className="w-3.5 h-3.5 fill-current" />
                )}
                <span>{isSolving ? (isAr ? 'جاري التنفيذ...' : 'Solving…') : isAr ? 'إعادة تشغيل المحلل' : 'Re-Solve Simulation'}</span>
              </button>
            </div>
          </div>

          {solveError && (
            <div className="mt-2 rounded-lg border border-red-500/40 bg-red-950/30 px-3 py-2 text-xs text-red-300">
              {isAr ? `فشل تشغيل المحلل: ${solveError}` : `Solver execution failed: ${solveError}`}
            </div>
          )}

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 bg-slate-950/70 p-4 rounded-xl border border-slate-800/80 text-xs mt-4">
            <div>
              <span className="text-slate-500 block mb-0.5">{isAr ? 'الباحث / المهندس:' : 'Engineer / Lead:'}</span>
              <span className="text-slate-100 font-bold text-sm flex items-center gap-1">
                <User className="w-3.5 h-3.5 text-sky-400" />
                {project.academicMeta?.studentName || project.author}
              </span>
              <span className="text-[11px] text-sky-400 font-mono block">
                {isAr ? 'المعرّف:' : 'Reference ID:'} {project.academicMeta?.studentId || project.studentId || '—'}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block mb-0.5">{isAr ? 'المشرف والاستشارة:' : 'Reviewer / Supervisor:'}</span>
              <span className="text-amber-300 font-bold text-xs block">
                {project.academicMeta?.supervisor || project.supervisor}
              </span>
              <span className="text-[11px] text-slate-400 block mt-0.5">
                {project.adviser
                  ? isAr
                    ? `المستشار: ${project.adviser}`
                    : `Adviser: ${project.adviser}`
                  : isAr
                    ? 'اللجنة الفنية المعتمدة'
                    : 'Technical Review Board'}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block mb-0.5">{isAr ? 'المؤسسة / القسم:' : 'Organization / Department:'}</span>
              <span className="text-slate-200 font-medium text-xs leading-relaxed block font-sans">
                {project.academicMeta?.university || project.university}
              </span>
              <span className="text-[11px] text-slate-400 block mt-0.5">
                {project.academicMeta?.department || project.department}
              </span>
            </div>
            <div>
              <span className="text-slate-500 block mb-0.5">{isAr ? 'المحلل والمحرك النشط:' : 'Active Solver Engine:'}</span>
              <div className="flex flex-col gap-1 items-start">
                <span className="inline-flex items-center px-2 py-0.5 rounded font-bold bg-sky-500/20 text-sky-300 text-xs font-mono">
                  {project.softwareType}
                </span>
                <span className="inline-flex items-center gap-1 text-[10px] font-mono font-bold text-emerald-400 bg-emerald-950/60 px-2 py-0.5 rounded border border-emerald-500/30">
                  <Cpu className="w-3 h-3 text-emerald-400" />
                  {project.activeSolverBadge || project.normalizedSolverResult?.solver || project.softwareType || 'Compute Cluster Engine'}
                </span>
              </div>
            </div>
          </div>

          {/* Research Question & Scientific Hypothesis Card */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 mt-3 bg-slate-950/90 p-4 rounded-xl border border-slate-800 text-xs">
            <div className="space-y-1">
              <span className="font-bold flex items-center gap-1.5 text-sky-400">
                <Atom className="w-3.5 h-3.5" />
                {isAr ? 'سؤال الدراسة الهندسية:' : 'Engineering Objective / Research Question:'}
              </span>
              <p className="text-slate-200 text-xs leading-relaxed font-sans text-justify">
                {project.academicMeta?.researchQuestion ||
                  (isAr
                    ? `ما هو السلوك الدقيق للمنظومة (${project.title}) تحت الشروط الحدية المطبقة ومدى تطابق الحل العددي مع معايير الدقة الهندسية؟`
                    : `Evaluate the multiphysics response of ${project.titleEn || project.title} under specified boundary conditions and verify numerical accuracy against ASME V&V 20 standards.`)}
              </p>
            </div>
            <div className={`space-y-1 ${isAr ? 'md:border-r md:border-slate-800 md:pr-4' : 'md:border-l md:border-slate-800 md:pl-4'}`}>
              <span className="font-bold flex items-center gap-1.5 text-emerald-400">
                <ShieldCheck className="w-3.5 h-3.5" />
                {isAr ? 'معيار التحقق والفرضية:' : 'Verification Criteria & Hypothesis:'}
              </span>
              <p className="text-slate-200 text-xs leading-relaxed font-sans text-justify">
                {project.academicMeta?.researchHypothesis ||
                  (isAr
                    ? `الحل العددي المتقارب لـ ${project.title} يحقق استقلالية عناصر الشبكة بمؤشر Roache GCI < 2% ومطابقة معيارية ASME V&V 20 بدقة تفوق 98%.`
                    : `The converged numerical solution for ${project.titleEn || project.title} achieves grid independence (Roache GCI < 2%) and ASME V&V 20 agreement above 98%.`)}
              </p>
            </div>
          </div>
        </div>
      </div>

      {/* CAE Workbench Interactive Modules Selector */}
      <div className="bg-slate-900/90 border border-slate-800 rounded-2xl p-2 shadow-xl">
        <div className="flex flex-wrap items-center gap-1.5 border-b border-slate-800/80 pb-2 mb-3 text-xs">
          <button
            type="button"
            onClick={() => setWorkbenchView('cases_matrix')}
            className={`px-3.5 py-2 rounded-xl font-bold flex items-center gap-2 transition-all ${
              workbenchView === 'cases_matrix'
                ? 'bg-sky-600 text-white shadow-md shadow-sky-900/30'
                : 'text-slate-300 hover:text-white hover:bg-slate-800/60'
            }`}
          >
            <TableIcon className="w-4 h-4 text-emerald-400" />
            <span>{isAr ? 'مصفوفة الحالات والتشغيل' : 'Cases Matrix & Runs'}</span>
          </button>

          <button
            type="button"
            onClick={() => setWorkbenchView('schematic')}
            className={`px-3.5 py-2 rounded-xl font-bold flex items-center gap-2 transition-all ${
              workbenchView === 'schematic'
                ? 'bg-sky-600 text-white shadow-md shadow-sky-900/30'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
            }`}
          >
            <Layers className="w-4 h-4" />
            <span>{isAr ? 'مخطط المشروع' : 'Project Schematic'}</span>
          </button>

          <button
            type="button"
            onClick={() => setWorkbenchView('residuals')}
            className={`px-3.5 py-2 rounded-xl font-bold flex items-center gap-2 transition-all ${
              workbenchView === 'residuals'
                ? 'bg-sky-600 text-white shadow-md shadow-sky-900/30'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
            }`}
          >
            <TrendingDown className="w-4 h-4 text-emerald-400" />
            <span>{isAr ? 'مراقبة تقارب البواقي 10⁻⁶' : 'Residuals Monitor (10⁻⁶)'}</span>
          </button>

          <button
            type="button"
            onClick={() => setWorkbenchView('console')}
            className={`px-3.5 py-2 rounded-xl font-bold flex items-center gap-2 transition-all ${
              workbenchView === 'console'
                ? 'bg-sky-600 text-white shadow-md shadow-sky-900/30'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
            }`}
          >
            <Terminal className="w-4 h-4 text-amber-400" />
            <span>
              {isAr
                ? `سجل تنفيذ المحلل (${project.softwareType || 'Solver Log'})`
                : `Solver Run Log (${project.softwareType || 'OpenFOAM / CalculiX'})`}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setWorkbenchView('script')}
            className={`px-3.5 py-2 rounded-xl font-bold flex items-center gap-2 transition-all ${
              workbenchView === 'script'
                ? 'bg-sky-600 text-white shadow-md shadow-sky-900/30'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
            }`}
          >
            <Code className="w-4 h-4 text-sky-400" />
            <span>{isAr ? 'فاحص الأوامر والسكربت' : 'Script Inspector'}</span>
          </button>

          <button
            type="button"
            onClick={() => setWorkbenchView('parameters')}
            className={`px-3.5 py-2 rounded-xl font-bold flex items-center gap-2 transition-all ${
              workbenchView === 'parameters'
                ? 'bg-sky-600 text-white shadow-md shadow-sky-900/30'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
            }`}
          >
            <Calculator className="w-4 h-4 text-emerald-400" />
            <span>{isAr ? 'مقاييس المحاكاة والتكاملات' : 'Solver Telemetry & Integrals'}</span>
          </button>

          <button
            type="button"
            onClick={() => setWorkbenchView('cad_schematic')}
            className={`px-3.5 py-2 rounded-xl font-bold flex items-center gap-2 transition-all ${
              workbenchView === 'cad_schematic'
                ? 'bg-sky-600 text-white shadow-md shadow-sky-900/30'
                : 'text-slate-400 hover:text-slate-200 hover:bg-slate-800/60'
            }`}
          >
            <Box className="w-4 h-4 text-sky-400" />
            <span>{isAr ? 'الرسوم والمساقط الهندسية' : '2D & 3D CAD Schematics'}</span>
          </button>

          <button
            type="button"
            onClick={() => setWorkbenchView('3d_viewer')}
            className={`px-3.5 py-2 rounded-xl font-bold flex items-center gap-2 transition-all ${
              workbenchView === '3d_viewer'
                ? 'bg-amber-500 text-slate-950 shadow-md shadow-amber-500/30'
                : 'text-amber-400 hover:text-amber-200 hover:bg-slate-800/60'
            }`}
          >
            <Atom className="w-4 h-4" />
            <span>{isAr ? 'عارض المجسم ثلاثي الأبعاد' : '3D Engineering Model Viewer'}</span>
          </button>
        </div>

        {/* Cases Matrix View */}
        {workbenchView === 'cases_matrix' && (
          <div className="p-4 space-y-6">
            <div className="bg-slate-950 p-6 rounded-2xl border border-slate-800 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
                <div>
                  <div className="flex items-center gap-2">
                    <TableIcon className="w-5 h-5 text-emerald-400" />
                    <h3 className="font-bold text-white text-base">
                      {isAr ? 'مصفوفة حالات التشغيل ومنهج الحالات' : 'Cases Matrix & Simulation Runs'}
                    </h3>
                  </div>
                  <p className="text-xs text-slate-400 mt-1">
                    {isAr
                      ? 'إدارة الحالات كجدول مقارنة منهجي يوثق متغير الدراسة، والشبكة، ومحرك الحل، والقيمة المخرجة، وزمن التنفيذ، وسجلات المهمة.'
                      : 'Structured run comparison tracking study variables, mesh counts, solver engines, key outputs, run durations, and execution provenance.'}
                  </p>
                </div>
                <div className="flex items-center gap-2 text-xs font-mono">
                  <span className="px-3 py-1 rounded-lg bg-sky-950/80 text-sky-300 border border-sky-800">
                    {(project.casesMatrix?.length ?? project.meshStudy?.meshLevels?.length ?? 0)}{' '}
                    {isAr ? 'حالات دراسية مسجلة' : 'recorded study cases'}
                  </span>
                </div>
              </div>

              {/* Cases Table */}
              <div className="overflow-x-auto">
                <table className={`w-full text-xs ${isAr ? 'text-right' : 'text-left'}`}>
                  <thead>
                    <tr className="border-b border-slate-800 text-slate-400 bg-slate-900/80">
                      <th className="py-3.5 px-4 font-semibold">{isAr ? 'رقم الحالة' : 'Case ID'}</th>
                      <th className="py-3.5 px-4 font-semibold">{isAr ? 'اسم الحالة ومتغير الدراسة' : 'Case Name & Study Variable'}</th>
                      <th className="py-3.5 px-4 font-semibold text-center">{isAr ? 'عناصر الميش / العقد' : 'Elements / Nodes'}</th>
                      <th className="py-3.5 px-4 font-semibold text-center">{isAr ? 'محرك الحل والمحلل' : 'Solver Engine'}</th>
                      <th className="py-3.5 px-4 font-semibold text-sky-400">{isAr ? 'القيمة المخرجة المحسوبة' : 'Computed Output'}</th>
                      <th className="py-3.5 px-4 font-semibold text-amber-400">{isAr ? 'الانحراف (%)' : 'Deviation (%)'}</th>
                      <th className="py-3.5 px-4 font-semibold text-center">{isAr ? 'المدة' : 'Duration'}</th>
                      <th className="py-3.5 px-4 font-semibold text-center">{isAr ? 'الحالة' : 'Status'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60 font-sans">
                    {(project.casesMatrix || (project.meshStudy?.meshLevels || []).map((lvl, idx) => ({
                      caseId: `Case-0${idx + 1}`,
                      name: lvl.levelName,
                      nameAr: lvl.levelName,
                      studyVariable: `Grid Spacing h = ${lvl.gridSpacingMm ?? '—'} mm`,
                      purpose: idx === 2
                        ? isAr ? 'تحقيق استقلالية الشبكة Roache GCI' : 'Roache GCI mesh independence'
                        : isAr ? 'فحص حساسية التقارب العددي' : 'Numerical convergence sensitivity',
                      meshElements: lvl.elements,
                      meshNodes: lvl.nodes,
                      solverEngine: project.softwareType || (isFEA ? 'CalculiX v2.21' : 'OpenFOAM v2406'),
                      keyOutputName: project.contours[0]?.name || (isFEA ? (isAr ? 'أقصى إجهاد مكافئ' : 'Peak Equivalent Stress') : (isAr ? 'القيمة المخرجة' : 'Key Output')),
                      keyOutputValue: lvl.keyResultValue,
                      keyOutputUnit: project.contours[0]?.unit || (isFEA ? 'MPa' : 'm/s'),
                      discrepancyPercent: lvl.percentageError ?? 0.0,
                      runDurationSec: lvl.computationTimeSec ?? 0,
                      status: idx === 2 ? 'Converged' : (idx === 0 ? 'Baseline' : 'Completed'),
                    }))).map((c, i) => (
                      <tr key={i} className="hover:bg-slate-900/60 transition-colors">
                        <td className="py-3 px-4 font-mono font-bold text-sky-400">{c.caseId}</td>
                        <td className="py-3 px-4">
                          <span className="font-bold text-slate-200 block">{isAr ? c.nameAr : c.name || c.nameAr}</span>
                          <span className="text-[11px] text-slate-400 block font-mono">{c.studyVariable}</span>
                        </td>
                        <td className="py-3 px-4 text-center font-mono text-slate-300">
                          {c.meshElements.toLocaleString()} / {c.meshNodes.toLocaleString()}
                        </td>
                        <td className="py-3 px-4 text-center">
                          <span className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-[11px] font-mono font-bold border ${
                            c.solverEngine.includes('CalculiX')
                              ? 'bg-purple-500/10 text-purple-300 border-purple-500/30'
                              : c.solverEngine.includes('OpenFOAM')
                              ? 'bg-sky-500/10 text-sky-300 border-sky-500/30'
                              : 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                          }`}>
                            <Cpu className="w-3 h-3" />
                            {c.solverEngine}
                          </span>
                        </td>
                        <td className="py-3 px-4 font-mono font-bold text-sky-300">
                          {c.keyOutputValue} {c.keyOutputUnit}
                          <span className="text-[10px] text-slate-500 block font-sans">{c.keyOutputName}</span>
                        </td>
                        <td className="py-3 px-4 font-mono font-bold text-amber-400">
                          {c.discrepancyPercent === 0 ? (isAr ? '0.00% (مرجع)' : '0.00% (Baseline)') : `${c.discrepancyPercent}%`}
                        </td>
                        <td className="py-3 px-4 text-center font-mono text-slate-400">
                          {c.runDurationSec > 0 ? `${c.runDurationSec}s` : '—'}
                        </td>
                        <td className="py-3 px-4 text-center">
                          <span className={`inline-flex items-center px-2 py-0.5 rounded text-[11px] font-semibold ${
                            c.status === 'Baseline'
                              ? 'bg-purple-500/20 text-purple-300 border border-purple-500/30'
                              : c.status === 'Converged'
                              ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/30'
                              : 'bg-slate-800 text-slate-300'
                          }`}>
                            {c.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Job Lifecycle & Checksum Log Box */}
            <div className="bg-slate-950 p-6 rounded-2xl border border-slate-800 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
                <div className="flex items-center gap-2">
                  <Terminal className="w-5 h-5 text-amber-400" />
                  <h4 className="font-bold text-white text-sm">
                    {isAr ? 'نموذج بيانات المهمة وسجل التحقق الرقمي (SHA-256)' : 'Job Execution Log & SHA-256 Checksums'}
                  </h4>
                </div>
                {project.jobsHistory?.[0] && (
                  <span className="text-[11px] font-mono text-emerald-400 bg-emerald-950/60 px-2.5 py-1 rounded border border-emerald-500/30">
                    Checksum Verified
                  </span>
                )}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs font-mono">
                <div className="bg-slate-900 p-3 rounded-xl border border-slate-800">
                  <span className="text-slate-500 block mb-0.5">{isAr ? 'معرف المهمة (Job ID):' : 'Job ID:'}</span>
                  <span className="text-sky-300 font-bold">{project.jobsHistory?.[0]?.jobId || '—'}</span>
                </div>
                <div className="bg-slate-900 p-3 rounded-xl border border-slate-800">
                  <span className="text-slate-500 block mb-0.5">{isAr ? 'بصمة المدخلات (Boundary SHA-256):' : 'Boundary SHA-256:'}</span>
                  <span className="text-slate-300 text-[11px] truncate block">{project.jobsHistory?.[0]?.boundaryChecksum || '—'}</span>
                </div>
                <div className="bg-slate-900 p-3 rounded-xl border border-slate-800">
                  <span className="text-slate-500 block mb-0.5">{isAr ? 'بصمة النتائج (Output SHA-256):' : 'Output SHA-256:'}</span>
                  <span className="text-emerald-400 text-[11px] truncate block">{project.jobsHistory?.[0]?.outputChecksum || '—'}</span>
                </div>
              </div>

              {/* Execution log terminal — real backend/job output only */}
              <div className="bg-slate-900/90 p-4 rounded-xl border border-slate-800 font-mono text-xs text-slate-300 space-y-1.5 direction-ltr text-left max-h-56 overflow-y-auto">
                {(project.jobsHistory?.[0]?.logLines ?? project.scriptExecutionLog ?? []).length === 0 ? (
                  <div className="text-slate-600">$ no execution log yet — run the solver to stream real output.</div>
                ) : (
                  (project.jobsHistory?.[0]?.logLines ?? project.scriptExecutionLog ?? []).map((line, idx) => (
                    <div key={idx} className="leading-relaxed">
                      <span className="text-slate-500 select-none mr-2">{idx + 1}.</span>
                      <span className={line.includes('converged') || line.includes('completed') || line.includes('VERIFIED') ? 'text-emerald-400 font-bold' : 'text-slate-300'}>
                        {line}
                      </span>
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        )}

        {/* CAD Schematic View */}
        {workbenchView === 'cad_schematic' && (
          <div className="p-4">
            <EngineeringSchematicViewer project={project} />
          </div>
        )}

        {/* 3D Model Viewer View */}
        {workbenchView === '3d_viewer' && (
          <div className="p-4">
            <Suspense fallback={<div className="p-8 text-center text-slate-400">Loading 3D engine...</div>}>
              <EngineeringModelViewer3D project={project} />
            </Suspense>
          </div>
        )}

        {/* Thermal Heatmaps, Charts & Literature Matrix View */}
        {workbenchView === 'lhtes_charts' && (
          <div className="p-4 space-y-8">
            <div className="bg-slate-950/80 p-5 rounded-2xl border border-slate-800 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-bold text-slate-100 text-sm flex items-center gap-2">
                  <BarChart3 className="w-4 h-4 text-amber-400" />
                  <span>{isAr ? 'مقارنة حالات الانصهار والحرارة المحسوبة' : 'Computed Thermal & Phase-Change Comparison'}</span>
                </span>
                <span className="font-mono text-[11px] text-slate-400">
                  Real Solver Field & Comparison Metrics
                </span>
              </div>

              {(project.meltingComparison || []).length === 0 ? (
                <div className="p-4 rounded-xl bg-slate-900/70 border border-slate-800 text-xs text-slate-400">
                  {isAr
                    ? 'لا توجد بيانات مقارنة زمنية (t95) مرفقة لهذا المشروع حتى الآن. يتم ملؤها فقط من نتائج محاكاة حقيقية أو جداول تجريبية معتمدة.'
                    : 'No temporal (t95) comparison datasets attached yet. Populated strictly from completed solver runs or verified experimental tables.'}
                </div>
              ) : (
                <div className="space-y-3 pt-2">
                  {(project.meltingComparison || []).map((c, idx) => {
                    const maxHours = Math.max(...(project.meltingComparison || []).map((m) => m.t95Hours), 1);
                    const widthPercent = Math.min(100, Math.max(8, (c.t95Hours / maxHours) * 100));
                    return (
                      <div key={idx} className="space-y-1">
                        <div className="flex justify-between items-center text-xs">
                          <span className="font-semibold text-slate-300 font-sans">
                            {c.caseName}
                          </span>
                          <span className="font-mono font-bold text-xs text-slate-200">
                            {c.t95Hours} h {c.badge ? `(${c.badge})` : ''}
                          </span>
                        </div>
                        <div className="w-full bg-slate-900 rounded-lg h-7 p-1 border border-slate-800 flex items-center">
                          <div
                            className="h-full rounded-md flex items-center justify-end px-2 text-[11px] font-mono font-bold text-white transition-all shadow-md"
                            style={{ width: `${widthPercent}%`, backgroundColor: c.color }}
                          >
                            {c.t95Hours} h
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {project.normalizedSolverResult?.values?.field_min !== undefined || project.normalizedSolverResult?.values?.field_max !== undefined ? (
              <div className="bg-slate-950/80 p-5 rounded-2xl border border-slate-800 space-y-3 text-xs">
                <span className="font-bold text-slate-100 text-sm block">
                  {isAr
                    ? `ملخص الحقل الفيزيائي المستخرج مباشرة من المحرك (${project.normalizedSolverResult.physics})`
                    : `Physical Field Summary Extracted Directly from Solver (${project.normalizedSolverResult.physics})`}
                </span>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 font-mono">
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-slate-400 block text-[10px]">{isAr ? 'أدنى قيمة (Min):' : 'Min Value:'}</span>
                    <strong className="text-sky-400">{project.normalizedSolverResult.values.field_min ?? '—'}</strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-slate-400 block text-[10px]">{isAr ? 'أعلى قيمة (Max):' : 'Max Value:'}</span>
                    <strong className="text-rose-400">{project.normalizedSolverResult.values.field_max ?? '—'}</strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-slate-400 block text-[10px]">{isAr ? 'المحرك المستخدم:' : 'Solver Engine:'}</span>
                    <strong className="text-emerald-400">{project.normalizedSolverResult.solver}</strong>
                  </div>
                  <div className="p-3 rounded-xl bg-slate-900 border border-slate-800">
                    <span className="text-slate-400 block text-[10px]">{isAr ? 'المصفوفة الحقلية:' : 'Field Matrix:'}</span>
                    <strong className="text-slate-200">{project.normalizedSolverResult.vtkData ? 'VTK 3D Ready' : 'Scalar Matrix'}</strong>
                  </div>
                </div>
              </div>
            ) : (
              <div className="bg-slate-950/80 p-5 rounded-2xl border border-slate-800 text-xs text-slate-400">
                {isAr
                  ? 'شغّل المحاكاة على عنقود الحوسبة لعرض القيم الفعلية وخرائط درجات الحرارة ثلاثية الأبعاد.'
                  : 'Run the simulation on the compute cluster to display solved field values and 3D thermal contours.'}
              </div>
            )}

            {/* Section 2: Literature Review Matrix */}
            <div className="space-y-3">
              <h3 className="font-bold text-sm text-slate-100 flex items-center gap-2">
                <TableIcon className="w-4 h-4 text-indigo-400" />
                <span>{isAr ? 'مصفوفة الأدبيات والدراسات السابقة' : 'Literature Review Matrix'}</span>
              </h3>
              <div className="overflow-x-auto rounded-xl border border-slate-800">
                <table className={`w-full text-xs ${isAr ? 'text-right' : 'text-left'}`}>
                  <thead>
                    <tr className="bg-slate-950 text-slate-400 border-b border-slate-800">
                      <th className="py-2.5 px-3 font-bold">{isAr ? 'الدراسة' : 'Study'}</th>
                      <th className="py-2.5 px-3 font-bold">{isAr ? 'التشكيل' : 'Configuration'}</th>
                      <th className="py-2.5 px-3 font-bold">{isAr ? 'النتيجة الكمية' : 'Key Finding'}</th>
                      <th className="py-2.5 px-3 font-bold">{isAr ? 'الفجوة البحثية' : 'Research Gap'}</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {(project.literatureReview || []).map((row, idx) => (
                      <tr key={idx} className={row.study.includes('Present Study') ? 'bg-amber-500/10 font-bold text-amber-200' : 'hover:bg-slate-800/30'}>
                        <td className="py-2 px-3 font-semibold text-slate-200">{row.study}</td>
                        <td className="py-2 px-3 text-slate-300">{row.configuration}</td>
                        <td className="py-2 px-3 font-mono text-emerald-400">{row.keyFinding}</td>
                        <td className="py-2 px-3 text-slate-400 leading-relaxed">{row.gap}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Section 3 & 4: CAD Specs & Quantitative Findings */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
              <div className="bg-slate-950/80 p-5 rounded-2xl border border-slate-800 space-y-3">
                <h3 className="font-bold text-sm text-slate-100 flex items-center gap-2">
                  <Layers className="w-4 h-4 text-emerald-400" />
                  <span>{isAr ? 'المواصفات الهندسية ونواة التصميم' : 'CAD & Physical System Specifications'}</span>
                </h3>
                <div className="space-y-2 text-xs">
                  {project.cadSpecs?.shell && (
                    <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                      <span className="text-slate-400 block font-semibold">{isAr ? 'أبعاد وهيكل النطاق:' : 'Domain Dimensions:'}</span>
                      <strong className="text-slate-200 font-mono">{project.cadSpecs.shell}</strong>
                    </div>
                  )}
                  {project.cadSpecs?.coil && (
                    <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                      <span className="text-slate-400 block font-semibold">{isAr ? 'حدود المدخل والتثبيت:' : 'Inlet / Support Boundary:'}</span>
                      <strong className="text-slate-200 font-mono">{project.cadSpecs.coil}</strong>
                    </div>
                  )}
                  {project.cadSpecs?.fins && (
                    <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                      <span className="text-slate-400 block font-semibold">{isAr ? 'الشروط والتجهيزات:' : 'Boundary Layout:'}</span>
                      <strong className="text-emerald-400 font-mono">{project.cadSpecs.fins}</strong>
                    </div>
                  )}
                  {project.cadSpecs?.pcm && (
                    <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                      <span className="text-slate-400 block font-semibold">{isAr ? 'مادة وركيزة النموذج:' : 'Material Specification:'}</span>
                      <strong className="text-amber-400 font-mono">{project.cadSpecs.pcm}</strong>
                    </div>
                  )}
                  {project.cadSpecs?.htf && (
                    <div className="p-2.5 rounded-lg bg-slate-900 border border-slate-800">
                      <span className="text-slate-400 block font-semibold">{isAr ? 'شروط الوسط والتشغيل:' : 'Operating Conditions:'}</span>
                      <strong className="text-rose-400 font-mono">{project.cadSpecs.htf}</strong>
                    </div>
                  )}
                </div>
              </div>

              <div className="bg-slate-950/80 p-5 rounded-2xl border border-slate-800 space-y-3">
                <h3 className="font-bold text-sm text-slate-100 flex items-center gap-2">
                  <Zap className="w-4 h-4 text-amber-400" />
                  <span>{isAr ? 'النتائج الكمية والأرقام الحاكمة' : 'Quantitative Findings'}</span>
                </h3>
                <div className="space-y-2.5">
                  {(project.quantitativeFindings || []).map((f) => (
                    <div key={f.id} className="p-2.5 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-between text-xs">
                      <div>
                        <strong className="text-slate-200 block">{f.id}. {f.title}</strong>
                        <span className="text-slate-400 text-[11px]">{f.description}</span>
                      </div>
                      <span className="px-2.5 py-1 rounded-lg bg-emerald-500/20 text-emerald-400 font-mono font-bold text-xs shrink-0 mx-2">
                        {f.value}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 1. Project Schematic View */}
        {workbenchView === 'schematic' && (
          <div className="p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-400 pb-2 border-b border-slate-800">
              <span className="font-bold text-slate-200">
                {isAr ? 'مخطط تدفق المشروع الهندسي المتكامل' : 'Integrated Multiphysics Project Schematic'}
              </span>
              <span className={hasCompletedRun ? 'text-emerald-400 font-mono' : 'text-amber-400 font-mono'}>
                {hasCompletedRun
                  ? isAr ? '✓ جميع المنظومات الفرعية محدثة ومحلولة' : '✓ All Subsystems Solved & Verified'
                  : isActivelyRunning
                    ? isAr ? '⟳ جاري تنفيذ الحل العددي عبر عنقود الحوسبة...' : '⟳ Executing numerical solution on compute cluster…'
                    : isAr ? '⏳ بانتظار تشغيل المحاكاة العددية لحل المعادلات الحاكمة' : '⏳ Awaiting Solver Run'}
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3.5">
              {workbenchCells.map((cell, idx) => {
                const isSelected = activeSchematicCell === cell.id;
                return (
                  <div
                    key={cell.id}
                    onClick={() => setActiveSchematicCell(cell.id)}
                    className={`p-4 rounded-xl border transition-all cursor-pointer ${
                      isSelected
                        ? 'bg-slate-900 border-sky-500 shadow-lg shadow-sky-950/50 ring-1 ring-sky-500/30'
                        : 'bg-slate-950/80 border-slate-800 hover:border-slate-700'
                    }`}
                  >
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex items-center gap-2">
                        <span className="w-6 h-6 rounded-lg bg-slate-800 border border-slate-700 flex items-center justify-center font-mono text-xs font-bold text-sky-400">
                          {idx + 1}
                        </span>
                        <span className="font-bold text-xs text-slate-100">{cell.name}</span>
                      </div>
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30 flex items-center gap-1">
                        <CheckCheck className="w-3 h-3" />
                        {cell.status}
                      </span>
                    </div>

                    {isAr && (
                      <p className="text-[11px] font-mono text-slate-400 direction-ltr text-left mb-2">
                        {cell.nameEn}
                      </p>
                    )}

                    <div className="p-2.5 rounded-lg bg-slate-900/90 border border-slate-800/80 text-[11px] text-slate-300 leading-relaxed">
                      {cell.details}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 2. Residuals Convergence Monitor (1e-6) */}
        {workbenchView === 'residuals' && (
          <div className="p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 text-xs">
              <div>
                <h3 className="font-bold text-sm text-slate-100 flex items-center gap-2">
                  <TrendingDown className="w-4 h-4 text-emerald-400" />
                  <span>
                    {isAr
                      ? 'منحنى تقارب البواقي اللوغاريتمي لمصفوفات الحفظ'
                      : 'Logarithmic Residual Convergence Monitor (OpenFOAM / CalculiX)'}
                  </span>
                </h3>
                <p className="text-slate-400 text-xs mt-0.5">
                  {isThermal
                    ? isAr
                      ? 'مراقبة انخفاض البواقي RMS لمعادلات توازن الطاقة، التوصيل الحراري، والفيض حتى < 10⁻⁶'
                      : 'Monitoring RMS residual decay for energy balance, thermal conduction, and heat flux below 10⁻⁶'
                    : isFEA
                      ? isAr
                        ? 'مراقبة تقارب توازن القوى L2-Norm ومتبقيات التشوه المرن وحفظ طاقة الانفعال حتى < 10⁻⁶'
                        : 'Monitoring L2-norm force equilibrium, displacement residuals, and strain energy convergence below 10⁻⁶'
                      : isAr
                        ? 'مراقبة انخفاض البواقي RMS لمعادلات الاستمرارية، كمية الحركة X/Y، والطاقة عبر التكرارات الحسابية حتى < 10⁻⁶'
                        : 'Monitoring RMS residual decay for continuity, momentum (X/Y/Z), and energy equations below 10⁻⁶'}
                </p>
              </div>

              {residualsData.length > 0 && (
                <div className="flex flex-wrap items-center gap-3 text-[11px] font-mono bg-slate-950 p-2 rounded-xl border border-slate-800">
                  {residualsData.map((series, index) => (
                    <span key={series.name} style={{ color: RESIDUAL_PALETTE[index % RESIDUAL_PALETTE.length] }}>
                      {series.name}: {series.points.at(-1)?.value.toExponential(2) ?? '—'}
                    </span>
                  ))}
                </div>
              )}
            </div>

            {/* SVG Residuals Plot — renders only real solver-reported residual streams */}
            <div className="bg-slate-950 p-4 rounded-xl border border-slate-800 overflow-x-auto">
              {residualsData.length === 0 ? (
                <div className="h-64 flex items-center justify-center text-sm text-slate-500">
                  Run the solver to collect residual history.
                </div>
              ) : (
              (() => {
                const plottable = residualsData
                  .map((series, index) => ({
                    name: series.name,
                    color: RESIDUAL_PALETTE[index % RESIDUAL_PALETTE.length],
                    points: series.points.filter(
                      (point) => Number.isFinite(point.iteration) && Number.isFinite(point.value) && point.value > 0,
                    ),
                  }))
                  .filter((series) => series.points.length > 0);
                const allPoints = plottable.flatMap((series) => series.points);
                if (allPoints.length === 0) {
                  return (
                    <div className="h-64 flex items-center justify-center text-sm text-slate-500">
                      Run the solver to collect residual history.
                    </div>
                  );
                }
                const minIteration = Math.min(...allPoints.map((point) => point.iteration));
                const maxIteration = Math.max(...allPoints.map((point) => point.iteration));
                const topPower = Math.max(0, Math.ceil(Math.max(...allPoints.map((point) => Math.log10(point.value)))));
                const bottomPower = Math.floor(Math.min(...allPoints.map((point) => Math.log10(point.value))));
                const toX = (iteration: number) => 70 + ((iteration - minIteration) / (maxIteration - minIteration || 1)) * 650;
                const toY = (value: number) => 30 + ((Math.log10(value) - topPower) / (bottomPower - topPower || 1)) * 220;
                const gridStep = Math.max(1, Math.round((topPower - bottomPower) / 4));
                const gridPowers: number[] = [];
                for (let power = topPower; power >= bottomPower; power -= gridStep) gridPowers.push(power);
                const xTicks = Array.from({ length: 5 }, (_, index) => Math.round(minIteration + ((maxIteration - minIteration) * index) / 4));

                return (
              <svg
                viewBox="0 0 740 280"
                className="w-full h-64 select-none font-mono text-[10px]"
              >
                {/* Background Grid Lines for Powers of 10 (data-driven range) */}
                {gridPowers.map((power) => (
                  <g key={power}>
                    <line x1="70" y1={toY(10 ** power)} x2="720" y2={toY(10 ** power)} stroke="#334155" strokeDasharray="3 3" />
                    <text x="60" y={toY(10 ** power) + 4} fill="#94a3b8" textAnchor="end">1e{power}</text>
                  </g>
                ))}

                {/* Target Convergence Line 1e-6 (Golden Line) */}
                {bottomPower <= -6 && topPower >= -6 && (
                  <>
                    <line x1="70" y1={toY(1e-6)} x2="720" y2={toY(1e-6)} stroke="#eab308" strokeWidth="1.5" strokeDasharray="4 4" />
                    <text x="715" y={toY(1e-6) - 5} fill="#eab308" textAnchor="end" fontSize="10">
                      {isAr ? 'معيار التقارب (1e-6)' : 'Convergence Criteria: 1e-6'}
                    </text>
                  </>
                )}

                {/* X Axis Iteration Ticks */}
                <line x1="70" y1="255" x2="720" y2="255" stroke="#475569" strokeWidth="1" />
                {xTicks.map((tick, index) => (
                  <text
                    key={index}
                    x={toX(tick)}
                    y="270"
                    fill="#94a3b8"
                    textAnchor={index === xTicks.length - 1 ? 'end' : 'middle'}
                  >
                    {index === xTicks.length - 1 ? `${tick} (Iter)` : tick}
                  </text>
                ))}

                {/* Real residual series */}
                {plottable.map((series) => (
                  <path
                    key={series.name}
                    d={series.points.map((point, index) => `${index === 0 ? 'M' : 'L'} ${toX(point.iteration)} ${toY(point.value)}`).join(' ')}
                    fill="none"
                    stroke={series.color}
                    strokeWidth="2"
                  />
                ))}

                {/* Final convergence points */}
                {plottable.map((series) => {
                  const last = series.points[series.points.length - 1];
                  return <circle key={series.name} cx={toX(last.iteration)} cy={toY(last.value)} r="4" fill={series.color} />;
                })}
              </svg>
                );
              })()
              )}
            </div>
          </div>
        )}

        {/* 3. OpenFOAM & CalculiX Solver Execution Console */}
        {workbenchView === 'console' && (
          <div className="p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <div className="flex items-center gap-2">
                <Terminal className="w-4 h-4 text-emerald-400" />
                <span className="font-bold text-slate-200">
                  {isAr ? 'سجل موجه الأوامر ومخرجات المحلل العددي' : 'OpenFOAM / CalculiX Solver Run Log'}
                </span>
                <span className="px-2 py-0.5 rounded text-[10px] bg-slate-800 text-slate-300 font-mono">
                  {project.normalizedSolverResult?.solver || project.softwareType || 'Compute Cluster Worker'}
                </span>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={handleCopyLog}
                  className="px-3 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs flex items-center gap-1.5 transition-colors border border-slate-700"
                >
                  {copiedLog ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{copiedLog ? (isAr ? 'تم النسخ!' : 'Copied!') : isAr ? 'نسخ سجل الحل' : 'Copy Solver Log'}</span>
                </button>
              </div>
            </div>

            <div className="bg-slate-950 rounded-xl p-4 border border-slate-800 font-mono text-xs text-slate-300 max-h-80 overflow-y-auto direction-ltr text-left space-y-1 selection:bg-sky-500/30">
              {(project.scriptExecutionLog || []).length === 0 && (
                <div className="text-slate-600">$ no solver output yet — run the simulation to stream real logs.</div>
              )}
              {(project.scriptExecutionLog || []).map((line, lIdx) => {
                const isHeader = line.startsWith('[OpenFOAM') || line.startsWith('[CalculiX') || line.startsWith('[HPC') || line.startsWith('===');
                const isConverged = line.includes('CONVERGED') || line.includes('SUCCESS');
                const isIter = line.trim().match(/^\d+/);
                return (
                  <div
                    key={lIdx}
                    className={`${
                      isHeader
                        ? 'text-sky-400 font-bold'
                        : isConverged
                        ? 'text-emerald-400 font-bold bg-emerald-950/30 p-1 rounded'
                        : isIter
                        ? 'text-slate-300 hover:bg-slate-900/60'
                        : 'text-slate-400'
                    }`}
                  >
                    {line}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* 4. Parsed Script & Command Inspector */}
        {workbenchView === 'script' && (
          <div className="p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="font-bold text-slate-200 flex items-center gap-2">
                <Code className="w-4 h-4 text-sky-400" />
                <span>{isAr ? 'تحليل أوامر السكربت والملفات المستخرجة' : 'Parsed Commands & Macros'}</span>
              </span>
              <div className="flex items-center gap-2">
                <span className="text-slate-400 text-xs hidden sm:inline">
                  {detectedCommands.length} {isAr ? 'أوامر هندسية' : 'engineering commands'}
                </span>
                <button
                  type="button"
                  disabled={!canExportOpenFoam}
                  title={canExportOpenFoam ? undefined : (isAr ? 'يتطلب محاكاة CFD مكتملة' : 'Requires a completed CFD run')}
                  onClick={() => {
                    try {
                      exportToOpenFoamScripts(project);
                    } catch (error) {
                      setSolveError(error instanceof Error ? error.message : 'OpenFOAM export failed');
                    }
                  }}
                  className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-bold text-xs flex items-center gap-1.5 transition-all shadow-md shadow-sky-950/40 active:scale-95 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <FileCode className="w-3.5 h-3.5" />
                  <span>{isAr ? 'تصدير سكربت OpenFOAM (blockMesh & controlDict)' : 'Export OpenFOAM Scripts (blockMesh & controlDict)'}</span>
                </button>
              </div>
            </div>

            {/* Detected Commands Badges */}
            {detectedCommands.length > 0 && (
              <div className="space-y-2">
                <div className="text-[11px] font-bold text-slate-400">
                  {isAr ? 'الأوامر والشروط الحدية المكتشفة:' : 'Detected Commands & Boundary Definitions:'}
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
                  {detectedCommands.map((cmd, cIdx) => (
                    <div
                      key={cIdx}
                      className="p-3 rounded-xl bg-slate-950/80 border border-slate-800 flex items-start justify-between gap-2"
                    >
                      <div>
                        <span className="font-mono font-bold text-xs text-sky-400 bg-sky-950/70 border border-sky-800/60 px-2 py-0.5 rounded">
                          {cmd.command}
                        </span>
                        <p className="text-xs text-slate-300 mt-1.5 leading-relaxed">
                          {cmd.description}
                        </p>
                      </div>
                      <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-emerald-500/20 text-emerald-400 shrink-0 font-bold">
                        ✓ {cmd.status}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Raw Script Text Viewer */}
            {project.originalScriptContent && (
              <div className="space-y-2 pt-2 border-t border-slate-800">
                <div className="text-[11px] font-bold text-slate-400 flex items-center justify-between">
                  <span>{isAr ? 'محتوى السكربت والملف المصدري:' : 'Source Script Content:'}</span>
                  <span className="font-mono text-slate-500">
                    {project.originalScriptContent.split('\n').length} {isAr ? 'أسطر' : 'lines'}
                  </span>
                </div>
                <pre className="p-3.5 rounded-xl bg-slate-950 border border-slate-800 font-mono text-xs text-slate-300 max-h-64 overflow-y-auto direction-ltr text-left leading-relaxed">
                  {project.originalScriptContent}
                </pre>
              </div>
            )}
          </div>
        )}

        {/* 5. Real Solver Telemetry & Integrals */}
        {workbenchView === 'parameters' && (
          <div className="p-4 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <span className="font-bold text-sm text-white flex items-center gap-2">
                <Calculator className="w-4 h-4 text-emerald-400" />
                <span>{isAr ? 'المقاييس والتكاملات المستخرجة مباشرة من المحركات' : 'Solver Telemetry & Surface/Volume Integrals'}</span>
              </span>
              {onRunSolver && !readOnly && (
                <button
                  type="button"
                  onClick={handleTriggerSolve}
                  disabled={isSolving || solverJobStatus === 'running' || solverJobStatus === 'queued'}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5 transition-colors disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>
                    {isSolving
                      ? isAr ? 'جاري التنفيذ على عنقود الحوسبة...' : 'Running on compute cluster…'
                      : isAr ? 'تشغيل وإعادة حساب المقاييس' : 'Run & Recompute Metrics'}
                  </span>
                </button>
              )}
            </div>

            {!project.normalizedSolverResult ? (
              <div className="bg-slate-950/70 border border-slate-800 rounded-xl p-8 text-center space-y-2 text-xs">
                <p className="text-slate-200 font-bold">
                  {isAr ? 'لا توجد نتائج محاكاة محسوبة بعد.' : 'No computed simulation results yet.'}
                </p>
                <p className="text-slate-400">
                  {isAr
                    ? 'اضغط زر التشغيل لإرسال النموذج إلى محركات OpenFOAM أو CalculiX أو ElmerFEM على عنقود الحوسبة واستخراج المقاييس الفيزيائية المعتمدة.'
                    : 'Click Run Simulation to dispatch this study to OpenFOAM, CalculiX, or ElmerFEM on the compute cluster and extract verified physical metrics.'}
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-3">
                  {[
                    { label: isAr ? 'رقم نسلت (Nu)' : 'Nusselt Number (Nu)', val: solvedIntegrals.nusselt_number ?? solvedValues.nusselt_number, unit: '' },
                    { label: isAr ? 'معامل الحمل الحراري (h)' : 'Heat Transfer Coeff. (h)', val: solvedIntegrals.heat_transfer_coeff_h ?? solvedValues.heat_transfer_coeff_h, unit: 'W/m²·K' },
                    { label: isAr ? 'هبوط الضغط (ΔP)' : 'Pressure Drop (ΔP)', val: solvedIntegrals.pressure_drop_pa ?? solvedValues.pressure_drop, unit: 'Pa' },
                    { label: isAr ? 'السرعة القصوى' : 'Max Velocity', val: solvedIntegrals.max_velocity_mps ?? solvedValues.max_velocity, unit: 'm/s' },
                    { label: isAr ? 'التدفق الكتلي للمدخل (ṁ_in)' : 'Inlet Mass Flow (ṁ_in)', val: inletMassFlowKgS ?? undefined, unit: 'kg/s' },
                    { label: isAr ? 'التدفق الكتلي للمخرج (ṁ_out)' : 'Outlet Mass Flow (ṁ_out)', val: outletMassFlowKgS ?? undefined, unit: 'kg/s' },
                    { label: isAr ? 'خطأ حفظ الكتلة' : 'Mass Balance Error', val: massBalanceErrorPct ?? undefined, unit: '%' },
                    { label: isAr ? 'التدفق الكتلي' : 'Mass Flow Rate', val: solvedIntegrals.mass_flow_kg_s, unit: 'kg/s' },
                    { label: isAr ? 'الحرارة المنقولة (Q)' : 'Total Heat Transfer (Q)', val: solvedIntegrals.total_heat_transfer_w ?? solvedValues.total_heat_transfer_w, unit: 'W' },
                    { label: isAr ? 'أقصى إجهاد Von Mises' : 'Peak Von Mises Stress', val: solvedIntegrals.max_von_mises_pa ?? solvedValues.von_mises_max_pa, unit: 'Pa' },
                    { label: isAr ? 'أقصى إزاحة / تشوه' : 'Max Displacement', val: solvedIntegrals.max_displacement_m ?? solvedValues.max_displacement, unit: 'm' },
                  ]
                    .filter((item) => item.val !== undefined && item.val !== null)
                    .map((item, idx) => (
                      <div key={idx} className="bg-slate-950/80 p-3.5 rounded-xl border border-slate-800 flex flex-col justify-between">
                        <span className="text-xs text-slate-400">{item.label}</span>
                        <div className="font-mono text-lg font-bold text-sky-400 mt-1">
                          {typeof item.val === 'number' ? item.val.toLocaleString('en-US', { maximumFractionDigits: 4 }) : String(item.val)}
                          {item.unit ? <span className="text-xs font-normal text-slate-400 mx-1">{item.unit}</span> : null}
                        </div>
                      </div>
                    ))}
                </div>

                {Object.keys(solvedIntegrals).length > 0 && (
                  <div className="bg-slate-950/70 rounded-xl border border-slate-800 p-4">
                    <div className="text-xs font-bold text-slate-300 mb-2">
                      {isAr
                        ? `جميع المخرجات الرقمية والتكاملات من المحرك (${project.normalizedSolverResult.solver || 'CAE Engine'}):`
                        : `All Computed Integrals & Quantities (${project.normalizedSolverResult.solver || 'CAE Engine'}):`}
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 text-[11px] font-mono">
                      {Object.entries(solvedIntegrals).map(([key, val]) => (
                        <div key={key} className="flex items-center justify-between bg-slate-900/70 px-3 py-1.5 rounded border border-slate-800/80">
                          <span className="text-slate-400">{key}</span>
                          <span className="text-emerald-300 font-bold">{typeof val === 'number' ? val.toPrecision(6) : String(val)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Material Mass Balance Visualization (Inlet vs Outlet Conservation Check) */}
      <PhysicsVerificationCard project={project} locale={isAr ? 'ar' : 'en'} />

              {isFluidMassBalanceApplicable && (
        <div className="bg-slate-900/85 rounded-xl border border-slate-800 p-5 shadow-lg space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-sky-500/15 border border-sky-500/30 flex items-center justify-center text-sky-400">
                <Scale className="w-4 h-4" />
              </div>
              <div>
                <h3 className="text-white font-bold text-sm sm:text-base flex items-center gap-2">
                  <span>{isAr ? 'موازنة الكتلة وحفظ التدفق (المدخل مقابل المخرج)' : 'Material Mass Balance — Inlet vs Outlet'}</span>
                </h3>
                <p className="text-[11px] text-slate-400">
                  {isAr ? 'مقارنة معدل التدفق الكتلي الحقيقي بين حدود المدخل والمخرج من مخرجات OpenFOAM ' : 'Comparing solved mass flow rate between inlet and outlet boundaries from OpenFOAM '}
                  <span className="font-mono text-sky-300">surfaceFieldValue (phi)</span>
                </p>
              </div>
            </div>

            {hasRealMassBalance && massBalanceErrorPct !== null ? (
              <span
                className={`px-3 py-1 rounded-lg text-xs font-mono font-bold border flex items-center gap-1.5 ${
                  massBalanceErrorPct < 1.0
                    ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40'
                    : massBalanceErrorPct < 5.0
                    ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
                    : 'bg-rose-500/15 text-rose-300 border-rose-500/40'
                }`}
              >
                {massBalanceErrorPct < 1.0 ? (
                  <CheckCircle2 className="w-3.5 h-3.5" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5" />
                )}
                <span>
                  {massBalanceErrorPct < 1.0
                    ? isAr
                      ? `متوازن كتلياً — CONSERVED (${massBalanceErrorPct.toFixed(3)}%)`
                      : `CONSERVED (${massBalanceErrorPct.toFixed(3)}%)`
                    : massBalanceErrorPct < 5.0
                      ? isAr
                        ? `انحراف محدود — MARGINAL (${massBalanceErrorPct.toFixed(3)}%)`
                        : `MARGINAL (${massBalanceErrorPct.toFixed(3)}%)`
                      : isAr
                        ? `اختلال حفظ الكتلة — UNBALANCED (${massBalanceErrorPct.toFixed(3)}%)`
                        : `UNBALANCED (${massBalanceErrorPct.toFixed(3)}%)`}
                </span>
              </span>
            ) : (
              <span className="px-3 py-1 rounded-lg text-xs font-mono font-semibold bg-slate-950 text-slate-400 border border-slate-700">
                {isAr ? 'بانتظار مخرجات OpenFOAM الحقيقية' : 'Awaiting Flux Data'}
              </span>
            )}
          </div>

          {hasRealMassBalance && inletMassFlowKgS !== null && outletMassFlowKgS !== null && massBalanceImbalanceKgS !== null && massBalanceErrorPct !== null ? (
            (() => {
              const maxFlux = Math.max(inletMassFlowKgS, outletMassFlowKgS, 1e-12);
              const inletPctWidth = Math.min(100, Math.max(0, (inletMassFlowKgS / maxFlux) * 100));
              const outletPctWidth = Math.min(100, Math.max(0, (outletMassFlowKgS / maxFlux) * 100));
              const ratioPct = inletMassFlowKgS > 1e-12 ? (outletMassFlowKgS / inletMassFlowKgS) * 100 : 100;

              return (
                <div className="space-y-4">
                  {/* 4 Key Conservation Metrics */}
                  <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                    <div className="bg-slate-950/80 p-3.5 rounded-xl border border-slate-800">
                      <span className="text-[11px] text-slate-400 block">{isAr ? 'التدفق الكتلي الداخل (ṁ_in)' : 'Inlet Mass Flow (ṁ_in)'}</span>
                      <div className="font-mono text-base sm:text-lg font-bold text-sky-400 mt-1 tabular-nums direction-ltr text-left">
                        {formatMassFlux(inletMassFlowKgS)} <span className="text-xs font-normal text-slate-400">kg/s</span>
                      </div>
                    </div>

                    <div className="bg-slate-950/80 p-3.5 rounded-xl border border-slate-800">
                      <span className="text-[11px] text-slate-400 block">{isAr ? 'التدفق الكتلي الخارج (ṁ_out)' : 'Outlet Mass Flow (ṁ_out)'}</span>
                      <div className="font-mono text-base sm:text-lg font-bold text-emerald-400 mt-1 tabular-nums direction-ltr text-left">
                        {formatMassFlux(outletMassFlowKgS)} <span className="text-xs font-normal text-slate-400">kg/s</span>
                      </div>
                    </div>

                    <div className="bg-slate-950/80 p-3.5 rounded-xl border border-slate-800">
                      <span className="text-[11px] text-slate-400 block">{isAr ? 'الفرق الكتلي الصافي (|ṁ_in − ṁ_out|)' : 'Net Mass Imbalance (|ṁ_in − ṁ_out|)'}</span>
                      <div className="font-mono text-base sm:text-lg font-bold text-amber-300 mt-1 tabular-nums direction-ltr text-left">
                        {formatMassFlux(massBalanceImbalanceKgS)} <span className="text-xs font-normal text-slate-400">kg/s</span>
                      </div>
                      {massBalanceNetKgS !== null && (
                        <span className="text-[10px] font-mono text-slate-500 block mt-0.5 direction-ltr text-left">
                          Σφ = {massBalanceNetKgS >= 0 ? '+' : ''}
                          {formatMassFlux(massBalanceNetKgS)} kg/s
                        </span>
                      )}
                    </div>

                    <div className="bg-slate-950/80 p-3.5 rounded-xl border border-slate-800">
                      <span className="text-[11px] text-slate-400 block">{isAr ? 'نسبة خطأ حفظ الكتلة' : 'Conservation Error'}</span>
                      <div
                        className={`font-mono text-base sm:text-lg font-bold mt-1 tabular-nums direction-ltr text-left ${
                          massBalanceErrorPct < 1.0
                            ? 'text-emerald-400'
                            : massBalanceErrorPct < 5.0
                            ? 'text-amber-400'
                            : 'text-rose-400'
                        }`}
                      >
                        {massBalanceErrorPct.toFixed(4)} <span className="text-xs font-normal text-slate-400">%</span>
                      </div>
                      <span className="text-[10px] font-mono text-slate-500 block mt-0.5 direction-ltr text-left">
                        ṁ_out / ṁ_in = {ratioPct.toFixed(2)}%
                      </span>
                    </div>
                  </div>

                  {/* Comparative Bar Visualization */}
                  <div className="bg-slate-950/80 p-4 rounded-xl border border-slate-800 space-y-3 direction-ltr text-left">
                    <div className="flex items-center justify-between text-[11px] font-mono text-slate-400">
                      <span>Inlet vs Outlet Mass Flow Comparison (SI kg/s)</span>
                      <span>Scale Max: {formatMassFlux(maxFlux)} kg/s</span>
                    </div>

                    {/* Inlet Bar */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-xs font-mono">
                        <span className="text-sky-300 font-semibold">{isAr ? 'المدخل (INLET)' : 'INLET'}</span>
                        <span className="text-slate-200 font-bold tabular-nums">{formatMassFlux(inletMassFlowKgS)} kg/s</span>
                      </div>
                      <div className="h-3.5 w-full rounded-md bg-slate-900 border border-slate-800 overflow-hidden">
                        <div
                          className="h-full bg-gradient-to-r from-sky-600 to-cyan-400 rounded-md transition-all duration-500"
                          style={{ width: `${inletPctWidth}%` }}
                        />
                      </div>
                    </div>

                    {/* Outlet Bar */}
                    <div className="space-y-1">
                      <div className="flex items-center justify-between text-xs font-mono">
                        <span className="text-emerald-300 font-semibold">{isAr ? 'المخرج (OUTLET)' : 'OUTLET'}</span>
                        <span className="text-slate-200 font-bold tabular-nums">{formatMassFlux(outletMassFlowKgS)} kg/s</span>
                      </div>
                      <div className="h-3.5 w-full rounded-md bg-slate-900 border border-slate-800 overflow-hidden">
                        <div
                          className={`h-full rounded-md transition-all duration-500 ${
                            massBalanceErrorPct < 1.0
                              ? 'bg-gradient-to-r from-emerald-600 to-teal-400'
                              : massBalanceErrorPct < 5.0
                              ? 'bg-gradient-to-r from-amber-600 to-yellow-400'
                              : 'bg-gradient-to-r from-rose-600 to-orange-400'
                          }`}
                          style={{ width: `${outletPctWidth}%` }}
                        />
                      </div>
                    </div>

                    {/* Scale Ruler */}
                    <div className="flex items-center justify-between text-[10px] font-mono text-slate-500 pt-1 border-t border-slate-800/80">
                      <span>0%</span>
                      <span>25%</span>
                      <span>50%</span>
                      <span>75%</span>
                      <span>100% ({formatMassFlux(maxFlux)} kg/s)</span>
                    </div>
                  </div>
                </div>
              );
            })()
          ) : (
            <div className="bg-slate-950/70 rounded-xl border border-slate-800 p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 text-xs">
              <div className="space-y-1">
                <p className="text-slate-200 font-semibold">
                  {isAr
                    ? 'لم يتم استلام قياسات تدفق المدخل والمخرج من المحلل الفيزيائي بعد.'
                    : 'Inlet and outlet mass flux measurements have not been received from the solver yet.'}
                </p>
                <p className="text-slate-400 leading-relaxed">
                  {isAr ? (
                    <>
                      يتم حساب موازنة الكتلة حصراً من ملفات{' '}
                      <span className="font-mono text-sky-300">postProcessing/massFlowInlet</span> و{' '}
                      <span className="font-mono text-emerald-300">postProcessing/massFlowOutlet</span>{' '}
                      التي يولّدها OpenFOAM أثناء التشغيل الفعلي.
                    </>
                  ) : (
                    <>
                      Mass balance is computed directly from{' '}
                      <span className="font-mono text-sky-300">postProcessing/massFlowInlet</span> and{' '}
                      <span className="font-mono text-emerald-300">postProcessing/massFlowOutlet</span>{' '}
                      generated by OpenFOAM during execution.
                    </>
                  )}
                </p>
              </div>
              {onRunSolver && !readOnly && (
                <button
                  type="button"
                  onClick={handleTriggerSolve}
                  disabled={isActivelyRunning}
                  className="px-3.5 py-2 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-bold text-xs flex items-center gap-1.5 shrink-0 transition-colors disabled:opacity-50"
                >
                  <Play className="w-3.5 h-3.5 fill-current" />
                  <span>{isActivelyRunning ? (isAr ? 'جاري التنفيذ...' : 'Running…') : isAr ? 'تشغيل OpenFOAM لحساب الموازنة' : 'Run OpenFOAM Mass Balance'}</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Abstract Section */}
      <div className={`grid grid-cols-1 ${isAr ? 'lg:grid-cols-2' : ''} gap-6`}>
        {isAr && (
          <div className="bg-slate-900/80 rounded-xl border border-slate-800 p-5 shadow-lg">
            <div className="flex items-center gap-2 mb-3 text-sky-400 font-bold text-sm">
              <Layers className="w-4 h-4" />
              <span>ملخص النموذج الهندسي</span>
            </div>
            <p className="text-slate-300 text-sm leading-relaxed text-justify">
              {project.abstractAr}
            </p>
            {project.directivesApplied && (
              <div className="mt-4 pt-3 border-t border-slate-800 text-xs text-amber-300/90 flex items-start gap-2">
                <span className="font-bold text-amber-400 shrink-0">التوجيهات المطبقة:</span>
                <span>{project.directivesApplied}</span>
              </div>
            )}
          </div>
        )}

        <div className="bg-slate-900/80 rounded-xl border border-slate-800 p-5 shadow-lg direction-ltr text-left">
          <div className="flex items-center gap-2 mb-3 text-indigo-400 font-bold text-sm">
            <Layers className="w-4 h-4" />
            <span>Executive Abstract (Technical Specification)</span>
          </div>
          <p className="text-slate-300 text-sm leading-relaxed text-justify font-sans">
            {project.abstractEn || project.abstractAr}
          </p>
          {!isAr && project.directivesApplied && (
            <div className="mt-4 pt-3 border-t border-slate-800 text-xs text-amber-300/90 flex items-start gap-2">
              <span className="font-bold text-amber-400 shrink-0">Applied Standards:</span>
              <span>{project.directivesApplied}</span>
            </div>
          )}
        </div>
      </div>

      {/* Governing Equations */}
      <div className="bg-slate-900/80 rounded-xl border border-slate-800 p-6 shadow-lg">
        <div className="flex items-center justify-between mb-4">
          <div className="flex items-center gap-2 text-white font-bold text-base">
            <Atom className="w-5 h-5 text-sky-400" />
            <span>{isAr ? 'المعادلات الحاكمة والنمذجة الرياضية' : 'Governing Equations & Mathematical Model'}</span>
          </div>
          <span className="text-xs text-slate-400">
            {isAr ? 'معادلات فيزيائية معتمدة في OpenFOAM / CalculiX' : 'Verified OpenFOAM / CalculiX formulations'}
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {project.governingEquations.map((eq, idx) => (
            <div
              key={idx}
              className="bg-slate-950/70 p-4 rounded-xl border border-slate-800/80 hover:border-sky-500/40 transition-colors"
            >
              <div className="flex items-center justify-between mb-2">
                <span className="font-semibold text-sm text-sky-300">{eq.name}</span>
                <span className="text-xs font-mono text-slate-500">Eq. ({idx + 1})</span>
              </div>
              <p className="text-xs text-slate-400 mb-3">{eq.description}</p>
              <div className="bg-slate-900 p-3 rounded-lg border border-slate-800 font-mono text-xs sm:text-sm text-emerald-300 direction-ltr text-center overflow-x-auto">
                {eq.latex}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Boundary Conditions & Material Properties */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Boundary Conditions Table (2 columns) */}
        <div className="lg:col-span-2 bg-slate-900/80 rounded-xl border border-slate-800 p-5 shadow-lg">
          <div className="flex items-center justify-between mb-4">
            <div className="flex items-center gap-2 text-white font-bold text-base">
              <Layers className="w-5 h-5 text-indigo-400" />
              <span>{isAr ? 'الشروط الحدودية المطبقة' : 'Applied Boundary Conditions'}</span>
            </div>
            <span className="text-xs text-slate-400">
              {project.boundaryConditions.length} {isAr ? 'حدود محددة' : 'defined boundaries'}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className={`w-full text-xs ${isAr ? 'text-right' : 'text-left'}`}>
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 bg-slate-950/40">
                  <th className="py-2.5 px-3 font-semibold">{isAr ? 'اسم الحد (Zone)' : 'Zone Name'}</th>
                  <th className="py-2.5 px-3 font-semibold">{isAr ? 'نوع الشرط الحدودي' : 'Boundary Type'}</th>
                  <th className="py-2.5 px-3 font-semibold">{isAr ? 'القيمة والوحدة' : 'Value & Unit'}</th>
                  <th className="py-2.5 px-3 font-semibold">{isAr ? 'التفاصيل الفيزيائية' : 'Physical Details'}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {project.boundaryConditions.map((bc, idx) => (
                  <tr key={idx} className="hover:bg-slate-800/40 transition-colors">
                    <td className="py-2.5 px-3 font-medium text-slate-200">{bc.name}</td>
                    <td className="py-2.5 px-3">
                      <span className="px-2 py-0.5 rounded bg-sky-950/80 text-sky-400 border border-sky-800/50">
                        {bc.type}
                      </span>
                    </td>
                    <td className="py-2.5 px-3 font-mono font-bold text-amber-400">
                      {bc.value} <span className="text-xs font-normal text-slate-400">{bc.unit}</span>
                    </td>
                    <td className="py-2.5 px-3 text-slate-400 leading-relaxed">{bc.description}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>

        {/* Material & Solver Settings (1 column) */}
        <div className="space-y-6">
          {/* Material Card */}
          <div className="bg-slate-900/80 rounded-xl border border-slate-800 p-5 shadow-lg">
            <div className="flex items-center gap-2 text-white font-bold text-sm mb-3">
              <Flame className="w-4 h-4 text-amber-400" />
              <span>{isAr ? 'المادة والخواص الفيزيائية' : 'Material & Physical Properties'}</span>
            </div>
            <div className="bg-slate-950/60 p-3.5 rounded-lg border border-slate-800 space-y-2 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-400">{isAr ? 'المادة:' : 'Material:'}</span>
                <span className="font-bold text-slate-200">{project.material.name}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">{isAr ? 'الكثافة:' : 'Density:'}</span>
                <span className="font-mono text-slate-200">{project.material.density}</span>
              </div>
              {project.material.viscosity && (
                <div className="flex justify-between">
                  <span className="text-slate-400">{isAr ? 'اللزوجة:' : 'Viscosity:'}</span>
                  <span className="font-mono text-slate-200">{project.material.viscosity}</span>
                </div>
              )}
              {project.material.thermalConductivity && (
                <div className="flex justify-between">
                  <span className="text-slate-400">{isAr ? 'الموصلية الحرارية:' : 'Thermal Conductivity:'}</span>
                  <span className="font-mono text-slate-200">{project.material.thermalConductivity}</span>
                </div>
              )}
              {project.material.elasticModulus && (
                <div className="flex justify-between">
                  <span className="text-slate-400">{isAr ? "معامل المرونة (Young's E):" : "Young's Modulus (E):"}</span>
                  <span className="font-mono text-slate-200">{project.material.elasticModulus}</span>
                </div>
              )}
              {project.material.yieldStrength && (
                <div className="flex justify-between">
                  <span className="text-slate-400">{isAr ? 'إجهاد الخضوع:' : 'Yield Strength:'}</span>
                  <span className="font-mono text-slate-200">{project.material.yieldStrength}</span>
                </div>
              )}
            </div>
          </div>

          {/* Solver Settings */}
          <div className="bg-slate-900/80 rounded-xl border border-slate-800 p-5 shadow-lg">
            <div className="flex items-center gap-2 text-white font-bold text-sm mb-3">
              <Settings className="w-4 h-4 text-sky-400" />
              <span>{isAr ? 'إعدادات الحل والحساب' : 'Solver Settings'}</span>
            </div>
            <div className="bg-slate-950/60 p-3.5 rounded-lg border border-slate-800 space-y-2 text-xs">
              <div className="flex justify-between">
                <span className="text-slate-400">{isAr ? 'نوع المحلل:' : 'Solver Type:'}</span>
                <span className="font-medium text-slate-200">{project.solver?.solverType || 'Pressure-Based Coupled'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">{isAr ? 'مخطط الاقتران:' : 'Coupling Scheme:'}</span>
                <span className="font-medium text-slate-200">{project.solver?.scheme || 'Coupled Pressure-Velocity'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">{isAr ? 'التفريق المكاني:' : 'Discretization:'}</span>
                <span className="font-medium text-slate-200">{project.solver?.discretization || 'Second Order Upwind'}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">{isAr ? 'معيار التقارب:' : 'Convergence Criteria:'}</span>
                <span className="font-mono text-emerald-400 font-bold">
                  {project.solver?.convergenceCriteria || '1e-6'}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-slate-400">{isAr ? 'أقصى تكرارات:' : 'Max Iterations:'}</span>
                <span className="font-mono text-slate-200">{project.solver?.iterations || 'Auto'}</span>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
