import React, { useState, useRef } from 'react';
import {
  Upload,
  Plus,
  FolderOpen,
  Grid3X3,
  Database,
  Sliders,
  Server,
  ShieldCheck,
  Loader2,
  Factory,
  BookOpen,
} from 'lucide-react';
import { ThesisProject, IngestedFileItem } from '../types/thesis';
import { generateLocalEngineeringProject } from '../utils/physicsEngine';
import { parseEngineeringFilesOrArchive } from '../utils/fileParser';
import type { StudioLocale } from '../utils/i18n';

interface CleanWorkspaceHomeProps {
  locale?: StudioLocale;
  onStartProject: (project: ThesisProject) => void;
  onOpenNewProjectWizard?: () => void;
  onOpenIndustrialWizard?: () => void;
  onOpenProjectsLibrary?: () => void;
  onOpenUploadModal?: () => void;
  onOpenCloudSettings?: () => void;
  onOpenAuditModal?: () => void;
  onOpenUserManual?: () => void;
  onOpenMeshGenerator?: () => void;
  onOpenMaterialsModal?: () => void;
  onOpenParametricSweep?: () => void;
  savedProjectsCount?: number;
  onResetWorkspace?: () => void;
}

const HOME_COPY: Record<
  StudioLocale,
  {
    subtitle: string;
    benchmarksBtn: string;
    newSimTitle: string;
    newSimDesc: string;
    importTitle: string;
    importDesc: string;
    dropHint: string;
    libraryTitle: string;
    libraryDesc: (count: number) => string;
    toolsHeading: string;
    meshTitle: string;
    meshDesc: string;
    materialsTitle: string;
    materialsDesc: string;
    sweepTitle: string;
    sweepDesc: string;
    clusterTitle: string;
    clusterDesc: string;
    footerLine: string;
  }
> = {
  en: {
    subtitle: 'Multiphysics Simulation Workspace',
    benchmarksBtn: 'ASME V&V 20 Benchmarks',
    newSimTitle: 'New Simulation',
    newSimDesc: 'Configure CFD, Thermal, FEA, or Multiphysics study.',
    importTitle: 'Import CAD / Mesh',
    importDesc: 'Drop or browse .STEP, .IGES, .STL, .INP, .ZIP files.',
    dropHint: 'Drop CAD or solver file to import',
    libraryTitle: 'Projects Library',
    libraryDesc: (count: number) =>
      `${count} saved workspace ${count === 1 ? 'project' : 'projects'}.`,
    toolsHeading: 'Engineering Tools',
    meshTitle: '3D Mesh Generator (Gmsh)',
    meshDesc: 'Tetrahedral and hexahedral meshing with quality metrics.',
    materialsTitle: 'Materials Database',
    materialsDesc: 'Standard ASME and custom workspace fluid/solid properties.',
    sweepTitle: 'Parametric Study (DOE)',
    sweepDesc: 'Automated multi-case design exploration and response curves.',
    clusterTitle: 'HPC Cluster Settings',
    clusterDesc: 'Configure MPI cores, parallel workers, and compute endpoints.',
    footerLine: 'OpenFOAM · CalculiX · Gmsh · ElmerFEM · preCICE · SI Units',
  },
  ar: {
    subtitle: 'بيئة المحاكاة متعددة الفيزياء',
    benchmarksBtn: 'اختبارات التحقق ASME V&V 20',
    newSimTitle: 'محاكاة جديدة',
    newSimDesc: 'إعداد دراسة جريان موائع أو انتقال حرارة أو تحليل إنشائي.',
    importTitle: 'استيراد CAD / شبكة',
    importDesc: 'اسحب أو اختر ملفات .STEP و .IGES و .STL و .INP و .ZIP.',
    dropHint: 'أفلت ملف CAD أو المحلل للاستيراد',
    libraryTitle: 'مكتبة المشاريع',
    libraryDesc: (count: number) => `${count} مشروع محفوظ في مساحة العمل.`,
    toolsHeading: 'الأدوات الهندسية',
    meshTitle: 'مولد الشبيكات ثلاثي الأبعاد (Gmsh)',
    meshDesc: 'توليد شبيكات رباعية وسداسية مع فحص جودة العناصر.',
    materialsTitle: 'قاعدة بيانات المواد',
    materialsDesc: 'خواص الموائع والمواد الصلبة القياسية والمخصصة لمساحة العمل.',
    sweepTitle: 'الدراسة البارامترية (DOE)',
    sweepDesc: 'استكشاف متعدد الحالات واستخراج منحنيات الاستجابة تلقائياً.',
    clusterTitle: 'إعدادات عنقود الحوسبة (HPC)',
    clusterDesc: 'ضبط أنوية MPI وعقد العمال المتوازية ونقاط الحوسبة.',
    footerLine: 'OpenFOAM · CalculiX · Gmsh · ElmerFEM · preCICE · SI Units',
  },
};

export const CleanWorkspaceHome: React.FC<CleanWorkspaceHomeProps> = ({
  locale = 'en',
  onStartProject,
  onOpenNewProjectWizard,
  onOpenIndustrialWizard,
  onOpenProjectsLibrary,
  onOpenUploadModal,
  onOpenCloudSettings,
  onOpenAuditModal,
  onOpenUserManual,
  onOpenMeshGenerator,
  onOpenMaterialsModal,
  onOpenParametricSweep,
  savedProjectsCount = 0,
}) => {
  const [isImporting, setIsImporting] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isRtl = locale === 'ar';
  const copy = HOME_COPY[locale];

  const handleCadImport = async (files: FileList | null) => {
    if (!files || files.length === 0) return;
    setIsImporting(true);

    try {
      const file = files[0];
      const results = await parseEngineeringFilesOrArchive(file);
      const parsedItems: IngestedFileItem[] = results.map((parsed) => ({
        id: parsed.id,
        name: parsed.name,
        size: parsed.size,
        extension: parsed.extension,
        mimeType: parsed.mimeType,
        category: parsed.category,
        content: parsed.content,
        base64Data: parsed.base64Data,
        isImage: parsed.isImage,
        isArchive: parsed.isArchive,
        parentArchiveName: parsed.parentArchiveName,
        archiveFilesCount: parsed.archiveFilesCount,
        archiveTree: parsed.archiveTree,
        parsedLines: parsed.parsedLines,
        sheetCount: parsed.sheetCount,
        sheetsData: parsed.sheetsData,
        summary: parsed.summary,
        detectedParameters: parsed.detectedParameters,
        status: parsed.status,
        errorMessage: parsed.errorMessage,
      }));

      const project = generateLocalEngineeringProject(
        file.name,
        '',
        'CFD',
        parsedItems[0]?.content || '',
        parsedItems,
      );
      onStartProject(project);
    } catch (err) {
      console.error('CAD Import Error:', err);
    } finally {
      setIsImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = '';
    }
  };

  const alignClass = isRtl ? 'text-right' : 'text-left';

  return (
    <div dir={isRtl ? 'rtl' : 'ltr'} className="mx-auto w-full max-w-5xl py-3 space-y-6">
      <input
        ref={fileInputRef}
        type="file"
        accept=".stl,.step,.stp,.iges,.igs,.obj,.inp,.msh,.zip"
        className="hidden"
        onChange={(e) => handleCadImport(e.target.files)}
      />

      {/* 1. Compact Header Row */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-4">
        <div className="flex min-w-0 flex-wrap items-baseline gap-2.5">
          <h1 className="text-lg font-semibold tracking-tight text-slate-100 whitespace-nowrap">
            NASEER CAE
          </h1>
          <span aria-hidden="true" className="text-slate-600">
            ·
          </span>
          <span className="text-xs text-slate-400">{copy.subtitle}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {onOpenUserManual && (
            <button
              type="button"
              onClick={onOpenUserManual}
              className="flex items-center gap-2 rounded-lg border border-sky-500/35 bg-sky-500/10 px-3 py-1.5 text-xs font-medium text-sky-200 transition-colors hover:border-sky-400/60 hover:bg-sky-500/20 whitespace-nowrap shrink-0"
            >
              <BookOpen className="h-3.5 w-3.5 shrink-0" />
              <span>{isRtl ? 'دليل الباحث والمهندس' : 'User Manual'}</span>
            </button>
          )}
          {onOpenAuditModal && (
            <button
              type="button"
              onClick={onOpenAuditModal}
              className="flex items-center gap-2 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-emerald-300 transition-colors hover:border-emerald-500/50 hover:text-emerald-200 whitespace-nowrap shrink-0"
            >
              <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
              <span>{copy.benchmarksBtn}</span>
            </button>
          )}
        </div>
      </div>

      {onOpenIndustrialWizard && (
        <section className="flex flex-col items-start justify-between gap-4 rounded-2xl border border-sky-500/35 bg-gradient-to-r from-sky-950/75 via-slate-900 to-emerald-950/45 p-5 shadow-lg sm:flex-row sm:items-center">
          <div className="flex items-start gap-3.5">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-sky-400/30 bg-sky-500/15 text-sky-300">
              <Factory className="h-6 w-6" />
            </div>
            <div className={alignClass}>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-sm font-bold text-white">
                  {isRtl
                    ? 'المعالج الصناعي الجاهز بـ 3 خطوات (للمصانع والشركات)'
                    : '3-Step Industrial Turnkey Wizard (Factory & R&D Ready)'}
                </h2>
                <span className="rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 text-[10px] font-semibold text-emerald-300">
                  ASME V&amp;V 20 · OpenFOAM · CalculiX
                </span>
              </div>
              <p className="mt-1 text-xs leading-relaxed text-slate-300">
                {isRtl
                  ? 'مسارات جاهزة للمبادلات الحرارية، المضخات والأنابيب، أوعية الضغط (ASME)، وتبريد البطاريات دون تعقيد الإعداد اليدوي.'
                  : 'Turnkey physics workflows for Heat Exchangers, Pumps & Pipes, ASME Pressure Vessels, and Battery/Electronics Cooling.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenIndustrialWizard}
            className="inline-flex shrink-0 items-center gap-2 rounded-xl bg-sky-600 px-4 py-2.5 text-xs font-semibold text-white shadow-sm transition hover:bg-sky-500"
          >
            <Factory className="h-4 w-4" />
            <span>{isRtl ? 'ابدأ المعالج الصناعي' : 'Launch Industrial Wizard'}</span>
          </button>
        </section>
      )}

      {/* 2. Primary Actions Grid */}
      <section className="grid grid-cols-1 gap-3 xl:grid-cols-3">
        <button
          type="button"
          onClick={() => {
            if (onOpenNewProjectWizard) {
              onOpenNewProjectWizard();
            } else {
              onStartProject(generateLocalEngineeringProject('untitled_case.stl', '', 'CFD'));
            }
          }}
          className={`flex items-start justify-between gap-4 rounded-xl border border-sky-500/40 bg-sky-600 px-4 py-4 text-white transition-colors hover:bg-sky-500 ${alignClass}`}
        >
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-semibold">{copy.newSimTitle}</div>
            <p className="text-xs leading-relaxed text-sky-100/90">{copy.newSimDesc}</p>
          </div>
          <Plus className="mt-0.5 h-5 w-5 shrink-0" />
        </button>

        <div
          role="button"
          tabIndex={0}
          onClick={() => {
            if (isImporting) return;
            if (onOpenUploadModal) {
              onOpenUploadModal();
            } else {
              fileInputRef.current?.click();
            }
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              if (isImporting) return;
              if (onOpenUploadModal) onOpenUploadModal();
              else fileInputRef.current?.click();
            }
          }}
          onDragOver={(e) => {
            e.preventDefault();
            setIsDraggingOver(true);
          }}
          onDragLeave={() => setIsDraggingOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setIsDraggingOver(false);
            void handleCadImport(e.dataTransfer.files);
          }}
          className={`flex cursor-pointer items-start justify-between gap-4 rounded-xl border px-4 py-4 transition-colors ${alignClass} ${
            isDraggingOver
              ? 'border-sky-400 bg-sky-950/30'
              : 'border-slate-800 bg-slate-900/75 hover:border-sky-500/50 hover:bg-slate-900'
          }`}
        >
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-semibold text-slate-100">{copy.importTitle}</div>
            <p className="text-xs leading-relaxed text-slate-400">
              {isDraggingOver ? copy.dropHint : copy.importDesc}
            </p>
          </div>
          {isImporting ? (
            <Loader2 className="mt-0.5 h-5 w-5 shrink-0 animate-spin text-sky-400" />
          ) : (
            <Upload className="mt-0.5 h-5 w-5 shrink-0 text-sky-400" />
          )}
        </div>

        <button
          type="button"
          onClick={() => onOpenProjectsLibrary?.()}
          className={`flex items-start justify-between gap-4 rounded-xl border border-slate-800 bg-slate-900/75 px-4 py-4 transition-colors hover:border-slate-700 hover:bg-slate-900 ${alignClass}`}
        >
          <div className="min-w-0 space-y-1">
            <div className="text-sm font-semibold text-slate-100">{copy.libraryTitle}</div>
            <p className="text-xs leading-relaxed text-slate-400 tabular-nums">
              {copy.libraryDesc(savedProjectsCount)}
            </p>
          </div>
          <FolderOpen className="mt-0.5 h-5 w-5 shrink-0 text-slate-300" />
        </button>
      </section>

      {/* 3. Quick-Start Engineering Tools Grid */}
      <section className="space-y-3">
        <h2 className="text-xs font-semibold text-slate-400">{copy.toolsHeading}</h2>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <button
            type="button"
            onClick={() => onOpenMeshGenerator?.()}
            className={`flex items-start gap-3 rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-3.5 transition-colors hover:border-slate-700 hover:bg-slate-900 ${alignClass}`}
          >
            <Grid3X3 className="mt-0.5 h-4 w-4 shrink-0 text-sky-400" />
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-semibold text-slate-100">{copy.meshTitle}</div>
              <p className="text-[11.5px] leading-relaxed text-slate-400">{copy.meshDesc}</p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onOpenMaterialsModal?.()}
            className={`flex items-start gap-3 rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-3.5 transition-colors hover:border-slate-700 hover:bg-slate-900 ${alignClass}`}
          >
            <Database className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-semibold text-slate-100">{copy.materialsTitle}</div>
              <p className="text-[11.5px] leading-relaxed text-slate-400">{copy.materialsDesc}</p>
            </div>
          </button>

          <button
            type="button"
            onClick={() => onOpenParametricSweep?.()}
            className={`flex items-start gap-3 rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-3.5 transition-colors hover:border-slate-700 hover:bg-slate-900 ${alignClass}`}
          >
            <Sliders className="mt-0.5 h-4 w-4 shrink-0 text-indigo-400" />
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-semibold text-slate-100">{copy.sweepTitle}</div>
              <p className="text-[11.5px] leading-relaxed text-slate-400">{copy.sweepDesc}</p>
            </div>
          </button>

          {onOpenCloudSettings && (
          <button
            type="button"
            onClick={() => onOpenCloudSettings?.()}
            className={`flex items-start gap-3 rounded-xl border border-slate-800 bg-slate-900/60 px-4 py-3.5 transition-colors hover:border-slate-700 hover:bg-slate-900 ${alignClass}`}
          >
            <Server className="mt-0.5 h-4 w-4 shrink-0 text-slate-300" />
            <div className="min-w-0 space-y-0.5">
              <div className="text-xs font-semibold text-slate-100">{copy.clusterTitle}</div>
              <p className="text-[11.5px] leading-relaxed text-slate-400">{copy.clusterDesc}</p>
            </div>
          </button>
          )}
        </div>
      </section>

      {/* 4. Minimal Footer Bar */}
      <footer className="border-t border-slate-800/80 pt-3">
        <p dir="ltr" className="font-mono text-[11px] text-slate-500">
          {copy.footerLine}
        </p>
      </footer>
    </div>
  );
};