import React from 'react';
import {
  Layers,
  Grid3X3,
  Palette,
  ShieldCheck,
  Table as TableIcon,
  FileText,
  Cpu,
  Upload,
  RotateCcw,
  FolderOpen,
  Save,
  PlusCircle,
  Database,
  Sliders,
  Cloud,
  Printer,
  FileSpreadsheet,
  FileCode,
  Globe,
  FlaskConical,
  Download,
  Sparkles,
  Target,
  Shield,
} from 'lucide-react';
import type { HeaderMenuGroup } from '../components/StudioHeader';
import type { TreeAction } from '../components/SimulationTree';
import type { PanelDocument } from '../components/PropertiesPanel';
import type { WorkflowStep } from '../types/studio';
import { STUDIO_I18N, type StudioLocale } from './i18n';

export interface StudioMenuBuilderParams {
  locale: StudioLocale;
  isViewer: boolean;
  isAdmin: boolean;
  hasProject: boolean;
  hasCompletedRun: boolean;
  activeSolverTaskId: string | null;
  openDocument: (doc: PanelDocument | 'wizard') => void;
  onOpenNewProject: () => void;
  onOpenIndustrialWizard: () => void;
  onOpenProjectsLibrary: () => void;
  onOpenUpload: () => void;
  onSaveProject: () => void;
  onCloseProject: () => void;
  onOpenUserManual: () => void;
  onOpenMeshGenerator: () => void;
  onOpenMaterials: () => void;
  onOpenParametricSweep: () => void;
  onOpenCertifiedDossier: () => void;
  onDownloadSolverCase: (taskId: string) => void;
  onRunExport: (kind: 'word' | 'html' | 'latex' | 'csv') => void;
  onPrint: () => void;
  onOpenCloudModal: () => void;
  onOpenEnterpriseModal: () => void;
}

export function buildStudioStepActions(
  params: Pick<
    StudioMenuBuilderParams,
    | 'locale'
    | 'isViewer'
    | 'openDocument'
    | 'onOpenUpload'
    | 'onOpenMeshGenerator'
    | 'onOpenMaterials'
    | 'onOpenParametricSweep'
  >,
): Record<WorkflowStep, TreeAction[]> {
  const { locale, isViewer, openDocument } = params;
  const t = STUDIO_I18N[locale];

  return {
    geometry: [
      {
        id: 'import',
        label: locale === 'ar' ? 'استيراد نموذج CAD' : 'Import Model',
        icon: <Upload className="h-3.5 w-3.5" />,
        onClick: params.onOpenUpload,
        disabled: isViewer,
        title: isViewer ? t.badgeReadOnly : undefined,
      },
    ],
    mesh: [
      {
        id: 'generator',
        label: locale === 'ar' ? 'مولّد الشبكة (Gmsh)' : 'Mesh Generator',
        icon: <Grid3X3 className="h-3.5 w-3.5" />,
        onClick: params.onOpenMeshGenerator,
        disabled: isViewer,
        title: isViewer ? t.badgeReadOnly : undefined,
      },
      {
        id: 'study',
        label: locale === 'ar' ? 'دراسة استقلالية الشبكة (GCI)' : 'Mesh Study (GCI)',
        icon: <Layers className="h-3.5 w-3.5" />,
        onClick: () => openDocument('mesh'),
      },
    ],
    physics: [
      {
        id: 'wizard',
        label: locale === 'ar' ? 'معالج القنوات والموائع النانوية' : 'Duct & Nanofluid Wizard',
        icon: <FlaskConical className="h-3.5 w-3.5 text-emerald-400" />,
        onClick: () => openDocument('wizard'),
        disabled: isViewer,
        title: isViewer ? t.badgeReadOnly : undefined,
      },
      {
        id: 'materials',
        label: locale === 'ar' ? 'مكتبة المواد (38 مادة)' : 'Materials Database',
        icon: <Database className="h-3.5 w-3.5" />,
        onClick: params.onOpenMaterials,
      },
      {
        id: 'sweep',
        label: locale === 'ar' ? 'المسح البارامتري' : 'Parametric Sweep',
        icon: <Sliders className="h-3.5 w-3.5" />,
        onClick: params.onOpenParametricSweep,
        disabled: isViewer,
        title: isViewer ? t.badgeReadOnly : undefined,
      },
    ],
    boundaries: [],
    contacts: [
      {
        id: 'setup',
        label: locale === 'ar' ? 'ملخص الأسطح المتلامسة' : 'Interface Overview',
        icon: <Cpu className="h-3.5 w-3.5" />,
        onClick: () => openDocument('overview'),
      },
    ],
    solution: [
      {
        id: 'setup',
        label: locale === 'ar' ? 'إعداد وتشغيل المحرك' : 'Solver Setup',
        icon: <Cpu className="h-3.5 w-3.5" />,
        onClick: () => openDocument('overview'),
      },
    ],
    post: [
      {
        id: 'contours',
        label: locale === 'ar' ? 'الكنتور والمتجهات (3D)' : 'Contours & Vectors',
        icon: <Palette className="h-3.5 w-3.5" />,
        onClick: () => openDocument('contours'),
      },
      {
        id: 'validation',
        label: locale === 'ar' ? 'التحقق والمطابقة' : 'Validation',
        icon: <ShieldCheck className="h-3.5 w-3.5" />,
        onClick: () => openDocument('validation'),
      },
      {
        id: 'tables',
        label: locale === 'ar' ? 'جداول البيانات' : 'Data Tables',
        icon: <TableIcon className="h-3.5 w-3.5" />,
        onClick: () => openDocument('tables'),
      },
      {
        id: 'report',
        label: locale === 'ar' ? 'التقرير الهندسي المعتمد' : 'Certified Report',
        icon: <FileText className="h-3.5 w-3.5" />,
        onClick: () => openDocument('report'),
      },
    ],
  };
}

export function buildStudioMenuGroups(params: StudioMenuBuilderParams): HeaderMenuGroup[] {
  const {
    locale,
    isViewer,
    isAdmin,
    hasProject,
    hasCompletedRun,
    activeSolverTaskId,
    openDocument,
  } = params;
  const t = STUDIO_I18N[locale];

  return [
    {
      id: 'project',
      label: t.menuProject,
      items: [
        {
          id: 'new',
          label: t.newProject,
          icon: <PlusCircle className="h-3.5 w-3.5" />,
          onClick: params.onOpenNewProject,
          disabled: isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : undefined,
          title: isViewer ? 'Read-Only Viewer role cannot create projects' : 'Create a new engineering CAE simulation project',
        },
        {
          id: 'industrial-wizard',
          label: locale === 'ar' ? 'المعالج الصناعي (3 خطوات)' : 'Industrial Wizard (3-Step)',
          icon: <Cpu className="h-3.5 w-3.5 text-sky-400" />,
          onClick: params.onOpenIndustrialWizard,
          disabled: isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : undefined,
          title: 'Launch 3-step industrial turnkey wizard for Heat Exchangers, Pumps, ASME Vessels & Battery Thermal',
        },
        {
          id: 'library',
          label: t.projectsLibrary,
          icon: <FolderOpen className="h-3.5 w-3.5 text-sky-400" />,
          onClick: params.onOpenProjectsLibrary,
          title: 'Open multi-tenant workspace projects, revisions & collaborator access',
        },
        {
          id: 'import',
          label: t.importFiles,
          icon: <Upload className="h-3.5 w-3.5" />,
          onClick: params.onOpenUpload,
          disabled: isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : undefined,
          title: isViewer ? 'Read-Only Viewer role cannot import files' : 'Import CAD geometry (.step/.stl/.iges), mesh, or solver deck',
        },
        {
          id: 'save',
          label: t.saveToLibrary,
          icon: <Save className="h-3.5 w-3.5" />,
          onClick: params.onSaveProject,
          disabled: !hasProject || isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : !hasProject ? t.badgeRequiresProject : undefined,
          title: isViewer
            ? 'Read-Only Viewer role cannot save revisions'
            : hasProject
              ? 'Save immutable snapshot revision to workspace server'
              : 'Open or create a project first',
        },
        {
          id: 'workflow',
          label: t.workflowGuide,
          icon: <Layers className="h-3.5 w-3.5 text-sky-400" />,
          onClick: params.onCloseProject,
          title: 'Return to workspace dashboard & guided CAE workflow',
        },
        {
          id: 'close',
          label: t.closeProject,
          icon: <RotateCcw className="h-3.5 w-3.5" />,
          onClick: params.onCloseProject,
          disabled: !hasProject,
          disabledBadge: !hasProject ? t.badgeRequiresProject : undefined,
          title: hasProject ? 'Close active project and return home' : 'No active project open',
        },
      ],
    },
    {
      id: 'tools',
      label: t.menuTools,
      items: [
        {
          id: 'user-manual',
          label: locale === 'ar' ? 'دليل الباحث والمهندس (PDF)' : 'Researcher & Engineer Manual (PDF)',
          icon: <FileText className="h-3.5 w-3.5 text-sky-400" />,
          onClick: params.onOpenUserManual,
          title: 'Open interactive step-by-step platform manual with PDF export',
        },
        {
          id: 'wizard',
          label: t.ductWizard,
          icon: <FlaskConical className="h-3.5 w-3.5 text-emerald-400" />,
          onClick: () => openDocument('wizard'),
          disabled: !hasProject || isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : !hasProject ? t.badgeRequiresProject : undefined,
          title: 'Internal duct, heat-exchanger & nanofluid parametric setup wizard',
        },
        {
          id: 'mesh',
          label: t.meshGenerator,
          icon: <Grid3X3 className="h-3.5 w-3.5" />,
          onClick: params.onOpenMeshGenerator,
          disabled: isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : undefined,
          title: 'Gmsh tetrahedral/hexahedral mesh generator & checkMesh quality verifier',
        },
        {
          id: 'materials',
          label: t.materialsDb,
          icon: <Database className="h-3.5 w-3.5" />,
          onClick: params.onOpenMaterials,
          disabled: !hasProject,
          disabledBadge: !hasProject ? t.badgeRequiresProject : undefined,
          title: hasProject
            ? 'Open ASME standard & workspace custom materials database'
            : 'Open a project to inspect or assign materials',
        },
        {
          id: 'sweep',
          label: t.parametricSweep,
          icon: <Sliders className="h-3.5 w-3.5" />,
          onClick: params.onOpenParametricSweep,
          disabled: !hasProject || isViewer,
          disabledBadge: isViewer ? t.badgeReadOnly : !hasProject ? t.badgeRequiresProject : undefined,
          title: hasProject
            ? 'Design of Experiments (DOE) multi-case parametric sweep'
            : 'Open a project to run a parametric sweep',
        },
        {
          id: 'physics-ai',
          label: locale === 'ar' ? 'النموذج البديل الذكي (Physics-AI)' : 'Physics-AI Surrogate (GP + UQ)',
          icon: <Sparkles className="h-3.5 w-3.5 text-sky-400" />,
          onClick: () => openDocument('physics_ai'),
          disabled: !hasProject,
          disabledBadge: !hasProject ? t.badgeRequiresProject : undefined,
          title: 'Train exact Gaussian Process / Kriging surrogates from real workspace runs with UQ & Docker verification',
        },
        {
          id: 'optimization',
          label: locale === 'ar' ? 'التحسين التصميمي (Pareto + Adjoint)' : 'Design Optimization (Pareto + Adjoint)',
          icon: <Target className="h-3.5 w-3.5 text-emerald-400" />,
          onClick: () => openDocument('optimization'),
          disabled: !hasProject,
          disabledBadge: !hasProject ? t.badgeRequiresProject : undefined,
          title: 'Bayesian GP-EI/ParEGO multi-objective Pareto optimization & OpenFOAM adjointOptimisationFoam',
        },
      ],
    },
    {
      id: 'export',
      label: t.menuExport,
      items: [
        {
          id: 'certified-dossier',
          label: locale === 'ar' ? 'شهادة الاعتماد الهندسي (SHA-256)' : 'Certified Engineering Dossier (SHA-256)',
          icon: <Shield className="h-3.5 w-3.5 text-emerald-400" />,
          onClick: params.onOpenCertifiedDossier,
          disabled: !hasProject,
          title: 'Issue tamper-evident SHA-256 certified engineering report for a completed live solve',
        },
        {
          id: 'solver-zip',
          label: t.solverZip,
          icon: <Download className="h-3.5 w-3.5 text-sky-400" />,
          onClick: () => activeSolverTaskId && params.onDownloadSolverCase(activeSolverTaskId),
          disabled: !activeSolverTaskId,
          disabledBadge: !activeSolverTaskId ? t.badgeRunRequired : undefined,
          title: activeSolverTaskId
            ? 'Download real solver case deck (OpenFOAM / CalculiX / Elmer / VTK / solver.log) as ZIP'
            : 'Run a solver job first to export its real case archive',
        },
        {
          id: 'word',
          label: t.exportWord,
          icon: <FileText className="h-3.5 w-3.5" />,
          onClick: () => params.onRunExport('word'),
          disabled: !hasCompletedRun,
          disabledBadge: !hasCompletedRun ? t.badgeRunRequired : undefined,
          title: hasCompletedRun
            ? 'Export certified B2B engineering simulation report (.doc) with tables & contours'
            : 'Requires a completed simulation run',
        },
        {
          id: 'html',
          label: t.exportHtml,
          icon: <Globe className="h-3.5 w-3.5" />,
          onClick: () => params.onRunExport('html'),
          disabled: !hasCompletedRun,
          disabledBadge: !hasCompletedRun ? t.badgeRunRequired : undefined,
          title: hasCompletedRun
            ? 'Export standalone ASME V&V 20 design verification report (HTML)'
            : 'Requires a completed simulation run',
        },
        {
          id: 'latex',
          label: t.exportLatex,
          icon: <FileCode className="h-3.5 w-3.5" />,
          onClick: () => params.onRunExport('latex'),
          disabled: !hasCompletedRun,
          disabledBadge: !hasCompletedRun ? t.badgeRunRequired : undefined,
          title: hasCompletedRun
            ? 'Export structured technical LaTeX report (.tex)'
            : 'Requires a completed simulation run',
        },
        {
          id: 'csv',
          label: t.exportCsv,
          icon: <FileSpreadsheet className="h-3.5 w-3.5" />,
          onClick: () => params.onRunExport('csv'),
          disabled: !hasCompletedRun,
          disabledBadge: !hasCompletedRun ? t.badgeRunRequired : undefined,
          title: hasCompletedRun
            ? 'Export raw simulation matrices & validation tables (.csv)'
            : 'Requires completed simulation results',
        },
        {
          id: 'print',
          label: t.printReport,
          icon: <Printer className="h-3.5 w-3.5" />,
          onClick: params.onPrint,
          disabled: !hasCompletedRun,
          disabledBadge: !hasCompletedRun ? t.badgeRunRequired : undefined,
          title: hasCompletedRun
            ? 'Print certified engineering verification report'
            : 'Requires completed simulation results',
        },
      ],
    },
    ...(isAdmin
      ? [
          {
            id: 'settings',
            label: t.menuInfrastructure,
            items: [
              {
                id: 'cloud',
                label: t.hpcCluster,
                icon: <Cloud className="h-3.5 w-3.5" />,
                onClick: params.onOpenCloudModal,
                title: 'Configure workspace MPI/OpenMP cluster, workers & server-synced HPC settings',
              },
              {
                id: 'enterprise',
                label: t.enterpriseConsole,
                icon: <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />,
                onClick: params.onOpenEnterpriseModal,
                title: 'Multi-tenant RBAC, Core-Hours metering, storage quotas, global job queue, S3 & K8s',
              },
            ],
          },
        ]
      : []),
  ];
}
