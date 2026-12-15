import React, { useState, useRef } from 'react';
import {
  AlertTriangle,
  Archive,
  ArrowRight,
  Award,
  Building2,
  CheckCircle2,
  Clock,
  Cpu,
  Database,
  Download,
  ExternalLink,
  Flame,
  FlaskConical,
  FolderOpen,
  GitBranch,
  HardDrive,
  History,
  Layers,
  Lock,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
  User,
  UserPlus,
  Users,
  Wind,
  X,
  Zap,
} from 'lucide-react';
import {
  ProjectCollaboratorRole,
  ProjectCollaboratorsResponse,
  ProjectRevisionSummary,
  ThesisProject,
  WorkspaceQuotaStatus,
} from '../types/thesis';
import { VV_BENCHMARK_TEMPLATES, VVBenchmarkTemplate } from '../data/vvBenchmarks';
import { exportToJournalHTML, exportToWordDocument, hasRealSimulationRun } from '../utils/exporter';
import { STUDIO_I18N, StudioLocale } from '../utils/i18n';

interface ProjectsLibraryModalProps {
  isOpen: boolean;
  onClose: () => void;
  projects: ThesisProject[];
  currentProjectId?: string;
  quota?: WorkspaceQuotaStatus | null;
  serverOfflineError?: string | null;
  isLoadingProjects?: boolean;
  legacyLocalCount?: number;
  isMigratingLegacy?: boolean;
  onMigrateLegacyProjects?: () => Promise<void>;
  onRefreshProjects?: () => Promise<void>;
  onSelectProject: (project: ThesisProject) => void;
  onSelectBenchmarkTemplate?: (template: VVBenchmarkTemplate) => void;
  onStartBlankProject: () => void;
  onOpenNewProjectWizard?: () => void;
  onDeleteProject?: (projectId: string) => void | Promise<void>;
  onClearCustomProjects?: () => void;
  onImportProject?: (project: ThesisProject) => void | Promise<void>;
  onImportBundle?: (file: File) => Promise<void>;
  onExportBundle?: (projectId: string, title: string) => Promise<void>;
  onLoadRevisions?: (projectId: string) => Promise<ProjectRevisionSummary[]>;
  onRestoreRevision?: (projectId: string, revisionId: string) => Promise<void>;
  onLoadCollaborators?: (projectId: string) => Promise<ProjectCollaboratorsResponse>;
  onInviteCollaborator?: (
    projectId: string,
    email: string,
    role: ProjectCollaboratorRole,
  ) => Promise<ProjectCollaboratorsResponse>;
  onRemoveCollaborator?: (
    projectId: string,
    email: string,
  ) => Promise<ProjectCollaboratorsResponse>;
  onOpenVVCertification?: () => void;
  readOnly?: boolean;
  locale?: StudioLocale;
}

type LibraryTab = 'saved' | 'benchmarks';

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export const ProjectsLibraryModal: React.FC<ProjectsLibraryModalProps> = ({
  isOpen,
  onClose,
  projects,
  currentProjectId,
  quota,
  serverOfflineError,
  isLoadingProjects = false,
  legacyLocalCount = 0,
  isMigratingLegacy = false,
  onMigrateLegacyProjects,
  onRefreshProjects,
  onSelectProject,
  onSelectBenchmarkTemplate,
  onStartBlankProject,
  onOpenNewProjectWizard,
  onDeleteProject,
  onClearCustomProjects,
  onImportProject,
  onImportBundle,
  onExportBundle,
  onLoadRevisions,
  onRestoreRevision,
  onLoadCollaborators,
  onInviteCollaborator,
  onRemoveCollaborator,
  onOpenVVCertification,
  readOnly = false,
  locale = 'en',
}) => {
  const isAr = locale === 'ar';
  const t = STUDIO_I18N[locale];
  const [activeTab, setActiveTab] = useState<LibraryTab>('saved');
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedField, setSelectedField] = useState<string>('all');
  const [confirmReset, setConfirmReset] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [isImportingBundle, setIsImportingBundle] = useState(false);
  const [exportingProjectId, setExportingProjectId] = useState<string | null>(null);
  const [expandedLineageId, setExpandedLineageId] = useState<string | null>(null);
  const [revisionsByProject, setRevisionsByProject] = useState<Record<string, ProjectRevisionSummary[]>>({});
  const [loadingLineageId, setLoadingLineageId] = useState<string | null>(null);
  const [restoringRevisionId, setRestoringRevisionId] = useState<string | null>(null);
  const [expandedCollabId, setExpandedCollabId] = useState<string | null>(null);
  const [collabDataByProject, setCollabDataByProject] = useState<Record<string, ProjectCollaboratorsResponse>>({});
  const [loadingCollabId, setLoadingCollabId] = useState<string | null>(null);
  const [inviteEmail, setInviteEmail] = useState('');
  const [inviteRole, setInviteRole] = useState<ProjectCollaboratorRole>('viewer');
  const [isSubmittingCollab, setIsSubmittingCollab] = useState(false);
  const [removingCollabEmail, setRemovingCollabEmail] = useState<string | null>(null);
  const [collabFeedback, setCollabFeedback] = useState<string | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingProjectId, setDeletingProjectId] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const bundleInputRef = useRef<HTMLInputElement>(null);

  if (!isOpen) return null;

  const filteredProjects = projects.filter((p) => {
    const q = searchQuery.toLowerCase();
    const matchesSearch =
      p.title.toLowerCase().includes(q) ||
      (p.titleEn && p.titleEn.toLowerCase().includes(q)) ||
      (p.author && p.author.toLowerCase().includes(q)) ||
      (p.university && p.university.toLowerCase().includes(q)) ||
      (p.softwareType && p.softwareType.toLowerCase().includes(q));

    const matchesField =
      selectedField === 'all' ||
      p.field.toLowerCase() === selectedField.toLowerCase();

    return matchesSearch && matchesField;
  });

  const getDomainIcon = (field: string) => {
    switch (field) {
      case 'Thermal':
        return <Flame className="w-5 h-5 text-amber-400" />;
      case 'CFD':
        return <Wind className="w-5 h-5 text-sky-400" />;
      case 'FEA':
        return <Cpu className="w-5 h-5 text-emerald-400" />;
      case 'Electromagnetic':
        return <Zap className="w-5 h-5 text-violet-400" />;
      default:
        return <Layers className="w-5 h-5 text-indigo-400" />;
    }
  };

  const getDomainBadge = (field: string) => {
    switch (field) {
      case 'Thermal':
        return (
          <span className="px-2.5 py-0.5 rounded-full text-xs font-bold font-mono bg-amber-500/15 text-amber-300 border border-amber-500/30">
            Thermal · Heat Transfer
          </span>
        );
      case 'CFD':
        return (
          <span className="px-2.5 py-0.5 rounded-full text-xs font-bold font-mono bg-sky-500/15 text-sky-300 border border-sky-500/30">
            CFD · Fluid Dynamics
          </span>
        );
      case 'FEA':
        return (
          <span className="px-2.5 py-0.5 rounded-full text-xs font-bold font-mono bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
            FEA · Structural Mechanics
          </span>
        );
      case 'Electromagnetic':
        return (
          <span className="px-2.5 py-0.5 rounded-full text-xs font-bold font-mono bg-violet-500/15 text-violet-300 border border-violet-500/30">
            EM · Electromagnetics
          </span>
        );
      default:
        return (
          <span className="px-2.5 py-0.5 rounded-full text-xs font-bold font-mono bg-indigo-500/15 text-indigo-300 border border-indigo-500/30">
            Multiphysics CAE
          </span>
        );
    }
  };

  const handleExportJSON = () => {
    if (projects.length === 0) return;
    const dataStr = 'data:text/json;charset=utf-8,' + encodeURIComponent(JSON.stringify(projects, null, 2));
    const downloadAnchor = document.createElement('a');
    downloadAnchor.setAttribute('href', dataStr);
    downloadAnchor.setAttribute('download', `naseer_cae_projects_${Date.now()}.json`);
    document.body.appendChild(downloadAnchor);
    downloadAnchor.click();
    downloadAnchor.remove();
  };

  const handleImportFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (readOnly) return;
    const file = e.target.files?.[0];
    if (!file) return;
    setActionError(null);
    const reader = new FileReader();
    reader.onload = async (event) => {
      try {
        const parsed = JSON.parse(event.target?.result as string);
        const importedList: ThesisProject[] = Array.isArray(parsed) ? parsed : [parsed];
        if (importedList.length === 0 || !importedList[0]?.title) {
          setActionError(
            isAr
              ? 'الملف لا يحتوي على بنية مشروع CAE صالحة.'
              : 'The file does not contain a valid CAE project structure.',
          );
          return;
        }
        await onImportProject?.(importedList[0]);
      } catch (err) {
        setActionError(
          err instanceof Error
            ? err.message
            : isAr
              ? 'تعذر قراءة ملف JSON: يرجى التأكد من سلامة تنسيق الملف.'
              : 'Unable to parse JSON file: please verify the file format.',
        );
      }
    };
    reader.readAsText(file);
    if (fileInputRef.current) fileInputRef.current.value = '';
  };

  const handleImportBundleFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    if (readOnly) return;
    const file = e.target.files?.[0];
    if (!file || !onImportBundle) return;
    setActionError(null);
    setIsImportingBundle(true);
    try {
      await onImportBundle(file);
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : isAr
            ? 'فشل استيراد حزمة .naseer.zip'
            : 'Failed to import .naseer.zip archive',
      );
    } finally {
      setIsImportingBundle(false);
      if (bundleInputRef.current) bundleInputRef.current.value = '';
    }
  };

  const handleToggleLineage = async (projectId: string) => {
    if (expandedLineageId === projectId) {
      setExpandedLineageId(null);
      return;
    }
    setExpandedLineageId(projectId);
    if (!onLoadRevisions) return;
    setLoadingLineageId(projectId);
    setActionError(null);
    try {
      const list = await onLoadRevisions(projectId);
      setRevisionsByProject((prev) => ({ ...prev, [projectId]: list }));
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : isAr
            ? 'تعذر تحميل سجل المراجعات لهذا المشروع.'
            : 'Unable to load revision history for this project.',
      );
    } finally {
      setLoadingLineageId(null);
    }
  };

  const handleRestoreRevClick = async (projectId: string, revisionId: string) => {
    if (readOnly || !onRestoreRevision) return;
    setRestoringRevisionId(revisionId);
    setActionError(null);
    try {
      await onRestoreRevision(projectId, revisionId);
      if (onLoadRevisions) {
        const refreshed = await onLoadRevisions(projectId);
        setRevisionsByProject((prev) => ({ ...prev, [projectId]: refreshed }));
      }
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : isAr
            ? 'فشل استعادة المراجعة.'
            : 'Failed to restore revision.',
      );
    } finally {
      setRestoringRevisionId(null);
    }
  };

  const handleExportBundleClick = async (projectId: string, title: string) => {
    if (!onExportBundle) return;
    setExportingProjectId(projectId);
    setActionError(null);
    try {
      await onExportBundle(projectId, title);
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : isAr
            ? 'فشل تصدير حزمة .naseer.zip'
            : 'Failed to export .naseer.zip archive',
      );
    } finally {
      setExportingProjectId(null);
    }
  };

  const handleToggleCollaborators = async (projectId: string) => {
    if (expandedCollabId === projectId) {
      setExpandedCollabId(null);
      setCollabFeedback(null);
      return;
    }
    setExpandedCollabId(projectId);
    setCollabFeedback(null);
    setInviteEmail('');
    setInviteRole('viewer');
    if (!onLoadCollaborators) return;
    setLoadingCollabId(projectId);
    setActionError(null);
    try {
      const resp = await onLoadCollaborators(projectId);
      setCollabDataByProject((prev) => ({ ...prev, [projectId]: resp }));
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : isAr
            ? 'تعذر تحميل قائمة المتعاونين لهذا المشروع.'
            : 'Unable to load collaborators for this project.',
      );
    } finally {
      setLoadingCollabId(null);
    }
  };

  const handleInviteSubmit = async (e: React.FormEvent, projectId: string) => {
    e.preventDefault();
    if (readOnly || !onInviteCollaborator) return;
    const trimmed = inviteEmail.trim();
    if (!trimmed) {
      setActionError(
        isAr
          ? 'يرجى إدخال البريد الإلكتروني للمستخدم داخل مساحة العمل.'
          : 'Please enter a workspace member email address.',
      );
      return;
    }
    setIsSubmittingCollab(true);
    setActionError(null);
    setCollabFeedback(null);
    try {
      const updated = await onInviteCollaborator(projectId, trimmed, inviteRole);
      setCollabDataByProject((prev) => ({ ...prev, [projectId]: updated }));
      setInviteEmail('');
      setCollabFeedback(
        isAr
          ? `تم منح ${trimmed} صلاحية ${inviteRole === 'editor' ? 'محرر (Editor)' : 'مشاهد (Viewer)'} بنجاح.`
          : `Granted ${trimmed} ${inviteRole === 'editor' ? 'Editor' : 'Viewer'} access.`,
      );
    } catch (err) {
      setActionError(
        err instanceof Error ? err.message : isAr ? 'تعذر دعوة المتعاون.' : 'Unable to invite collaborator.',
      );
    } finally {
      setIsSubmittingCollab(false);
    }
  };

  const handleChangeCollaboratorRole = async (
    projectId: string,
    email: string,
    newRole: ProjectCollaboratorRole,
  ) => {
    if (readOnly || !onInviteCollaborator) return;
    setIsSubmittingCollab(true);
    setActionError(null);
    setCollabFeedback(null);
    try {
      const updated = await onInviteCollaborator(projectId, email, newRole);
      setCollabDataByProject((prev) => ({ ...prev, [projectId]: updated }));
      setCollabFeedback(
        isAr
          ? `تم تحديث صلاحية ${email} إلى ${newRole === 'editor' ? 'محرر (Editor)' : 'مشاهد (Viewer)'}.`
          : `Updated ${email} role to ${newRole === 'editor' ? 'Editor' : 'Viewer'}.`,
      );
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : isAr
            ? 'تعذر تحديث صلاحية المتعاون.'
            : 'Unable to update collaborator role.',
      );
    } finally {
      setIsSubmittingCollab(false);
    }
  };

  const handleRemoveCollaboratorClick = async (projectId: string, email: string) => {
    if (readOnly || !onRemoveCollaborator) return;
    setRemovingCollabEmail(email);
    setActionError(null);
    setCollabFeedback(null);
    try {
      const updated = await onRemoveCollaborator(projectId, email);
      setCollabDataByProject((prev) => ({ ...prev, [projectId]: updated }));
      setCollabFeedback(
        isAr ? `تمت إزالة صلاحية وصول ${email} بنجاح.` : `Removed access for ${email}.`,
      );
    } catch (err) {
      setActionError(
        err instanceof Error
          ? err.message
          : isAr
            ? 'تعذر إزالة المتعاون.'
            : 'Unable to remove collaborator.',
      );
    } finally {
      setRemovingCollabEmail(null);
    }
  };

  const quotaPct = quota ? Math.min(100, Math.max(0, quota.usage_percent)) : 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-950/80 backdrop-blur-md animate-in fade-in duration-200">
      <input
        ref={fileInputRef}
        type="file"
        accept=".json"
        disabled={readOnly}
        className="hidden"
        onChange={handleImportFile}
      />
      <input
        ref={bundleInputRef}
        type="file"
        accept=".zip,.naseer.zip"
        disabled={readOnly}
        className="hidden"
        onChange={handleImportBundleFile}
      />
      <div
        dir={isAr ? 'rtl' : 'ltr'}
        className="bg-slate-900 border border-slate-800 rounded-3xl max-w-5xl w-full max-h-[90vh] flex flex-col shadow-2xl overflow-hidden"
      >
        {/* Modal Header */}
        <div className="px-6 py-5 border-b border-slate-800 flex items-center justify-between bg-slate-900/90 gap-4">
          <div className="flex items-center gap-3.5">
            <div className="w-11 h-11 rounded-2xl bg-sky-500/10 border border-sky-500/30 text-sky-400 flex items-center justify-center shadow-lg shadow-sky-950/50">
              <Database className="w-6 h-6" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="text-lg sm:text-xl font-bold text-slate-100">
                  {t.projectsHubTitle}
                </h2>
                <span className="px-2 py-0.5 rounded text-[11px] font-bold font-mono bg-slate-800 text-slate-300 border border-slate-700">
                  {projects.length} {t.projectsCountSuffix}
                </span>
                {quota && (
                  <span className="px-2 py-0.5 rounded text-[11px] font-bold font-mono bg-sky-500/15 text-sky-300 border border-sky-500/30">
                    WS: {quota.workspace_id}
                  </span>
                )}
                {readOnly && (
                  <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded text-[10px] font-bold font-mono bg-amber-500/15 text-amber-300 border border-amber-500/30">
                    <Lock className="w-3 h-3" />
                    {isAr ? 'قراءة فقط' : 'Read-Only'}
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                {t.projectsHubSubtitle}
              </p>
            </div>
          </div>

          <button type="button"
            onClick={onClose}
            className="w-9 h-9 rounded-xl bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-white flex items-center justify-center transition-colors shrink-0"
            title={isAr ? 'إغلاق' : 'Close'}
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        {/* Workspace Storage Quota Bar (Real Backend Telemetry) */}
        {quota && (
          <div className="px-6 py-3 bg-slate-950/90 border-b border-slate-800/90 flex flex-wrap items-center justify-between gap-4 text-xs">
            <div className="flex items-center gap-2.5 min-w-[220px]">
              <HardDrive className="w-4 h-4 text-sky-400 shrink-0" />
              <div>
                <span className="text-slate-300 font-bold block">{t.workspaceStorageQuota}</span>
                <span className="text-[11px] font-mono text-slate-400">
                  {quota.project_count} projects · {quota.revision_count} revisions
                </span>
              </div>
            </div>

            <div className="flex-1 min-w-[220px] max-w-md space-y-1">
              <div className="flex items-center justify-between text-[11px] font-mono">
                <span className="text-slate-300">
                  {formatBytes(quota.used_bytes)} / {formatBytes(quota.quota_bytes)}
                </span>
                <span
                  className={
                    quotaPct >= 90
                      ? 'text-rose-400 font-bold'
                      : quotaPct >= 75
                      ? 'text-amber-400 font-bold'
                      : 'text-emerald-400 font-bold'
                  }
                >
                  {quota.usage_percent.toFixed(2)}%
                </span>
              </div>
              <div className="h-2 w-full rounded-full bg-slate-900 border border-slate-800 overflow-hidden">
                <div
                  className={`h-full rounded-full transition-all duration-300 ${
                    quotaPct >= 90
                      ? 'bg-rose-500'
                      : quotaPct >= 75
                      ? 'bg-amber-500'
                      : 'bg-gradient-to-r from-sky-500 to-emerald-400'
                  }`}
                  style={{ width: `${Math.max(quota.used_bytes > 0 ? 2 : 0, quotaPct)}%` }}
                />
              </div>
            </div>

            {onRefreshProjects && (
              <button
                type="button"
                onClick={() => {
                  setActionError(null);
                  onRefreshProjects();
                }}
                disabled={isLoadingProjects}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-[11px] font-semibold flex items-center gap-1.5 transition-colors disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isLoadingProjects ? 'animate-spin text-sky-400' : ''}`} />
                <span>{isAr ? 'تحديث' : 'Refresh'}</span>
              </button>
            )}
          </div>
        )}

        {/* Primary Mode Tabs */}
        <div className="px-6 pt-3 bg-slate-950/80 border-b border-slate-800 flex items-center gap-2">
          <button
            type="button"
            onClick={() => setActiveTab('saved')}
            className={`px-4 py-2.5 text-xs font-bold border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'saved'
                ? 'border-sky-500 text-sky-300 bg-sky-500/5 rounded-t-lg'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <FolderOpen className="w-4 h-4" />
            <span>
              {isAr ? `مشاريع مساحة العمل (${projects.length})` : `Workspace Projects (${projects.length})`}
            </span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('benchmarks')}
            className={`px-4 py-2.5 text-xs font-bold border-b-2 transition-colors flex items-center gap-2 ${
              activeTab === 'benchmarks'
                ? 'border-emerald-500 text-emerald-300 bg-emerald-500/5 rounded-t-lg'
                : 'border-transparent text-slate-400 hover:text-slate-200'
            }`}
          >
            <FlaskConical className="w-4 h-4" />
            <span>
              {isAr
                ? `قوالب التحقق القياسية V&V — تشغيل حي (${VV_BENCHMARK_TEMPLATES.length})`
                : `V&V Benchmark Templates (${VV_BENCHMARK_TEMPLATES.length})`}
            </span>
          </button>
        </div>

        {/* Server Offline / Unreachable Warning */}
        {serverOfflineError && (
          <div className="mx-6 mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/40 bg-amber-950/40 px-4 py-3 text-xs text-amber-100">
            <div className="flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
              <div>
                <strong className="block text-amber-200">
                  {isAr
                    ? 'تعذر الاتصال بقاعدة بيانات عنقود الحوسبة (Compute Cluster)'
                    : 'Unable to reach Compute Cluster project database'}
                </strong>
                <span className="text-amber-200/80">{serverOfflineError}</span>
              </div>
            </div>
            {onRefreshProjects && (
              <button
                type="button"
                onClick={() => onRefreshProjects()}
                className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold text-[11px] flex items-center gap-1.5"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>{isAr ? 'إعادة المحاولة' : 'Retry'}</span>
              </button>
            )}
          </div>
        )}

        {/* Legacy localStorage One-Time Migration Banner */}
        {!readOnly && legacyLocalCount > 0 && onMigrateLegacyProjects && (
          <div className="mx-6 mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-500/40 bg-sky-950/40 px-4 py-3 text-xs text-sky-100">
            <div className="flex items-center gap-2.5">
              <Database className="w-4 h-4 text-sky-400 shrink-0" />
              <div>
                <strong className="block text-sky-200">
                  {isAr
                    ? `تم اكتشاف ${legacyLocalCount} مشروع محفوظ سابقاً في التخزين المحلي للمتصفح (Legacy localStorage)`
                    : `Detected ${legacyLocalCount} legacy browser-saved project(s)`}
                </strong>
                <span className="text-sky-200/80">
                  {isAr
                    ? 'انقلها بنقرة واحدة إلى قاعدة بيانات الخادم للاستفادة من سجل المراجعات وحزم .naseer.zip ثم تنظيف المتصفح.'
                    : 'Migrate them in one click to the workspace database for revision history and .naseer.zip archive support.'}
                </span>
              </div>
            </div>
            <button
              type="button"
              onClick={async () => {
                setActionError(null);
                try {
                  await onMigrateLegacyProjects();
                } catch (err) {
                  setActionError(
                    err instanceof Error
                      ? err.message
                      : isAr
                        ? 'فشل ترحيل المشاريع المحلية.'
                        : 'Failed to migrate legacy local projects.',
                  );
                }
              }}
              disabled={isMigratingLegacy}
              className="px-3.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-bold text-[11px] flex items-center gap-1.5 disabled:opacity-50"
            >
              <Upload className="w-3.5 h-3.5" />
              <span>
                {isMigratingLegacy
                  ? isAr
                    ? 'جاري الترحيل...'
                    : 'Migrating...'
                  : isAr
                    ? 'ترحيل إلى قاعدة البيانات الآن'
                    : 'Migrate to Database'}
              </span>
            </button>
          </div>
        )}

        {/* Inline Action Error Banner */}
        {actionError && (
          <div className="mx-6 mt-4 flex items-center justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-950/40 px-4 py-2.5 text-xs text-rose-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
              <span>{actionError}</span>
            </div>
            <button
              type="button"
              onClick={() => setActionError(null)}
              className="text-rose-300 hover:text-white"
              aria-label={isAr ? 'إغلاق التنبيه' : 'Dismiss error'}
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* TAB 1: SAVED PROJECTS */}
        {activeTab === 'saved' && (
          <>
            {/* Search, Filter & Actions Toolbar */}
            <div className="px-6 py-4 bg-slate-950/60 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3 text-xs">
              <div className="relative flex-1 min-w-[200px]">
                <Search className={`w-4 h-4 text-slate-500 absolute ${isAr ? 'right-3.5' : 'left-3.5'} top-1/2 -translate-y-1/2`} />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder={
                    isAr
                      ? 'ابحث باسم المشروع أو المحرك أو المهندس...'
                      : 'Search by project title, solver, or engineer...'
                  }
                  className={`w-full ${isAr ? 'pr-10 pl-4' : 'pl-10 pr-4'} py-2 rounded-xl bg-slate-900 border border-slate-700 text-slate-200 placeholder-slate-500 text-xs focus:outline-none focus:border-sky-500 transition-colors`}
                />
              </div>

              <div className="flex items-center gap-1.5 flex-wrap">
                {[
                  { id: 'all', label: isAr ? 'الكل' : 'All' },
                  { id: 'CFD', label: 'CFD' },
                  { id: 'FEA', label: 'FEA' },
                  { id: 'Thermal', label: 'Thermal' },
                  { id: 'Electromagnetic', label: 'EM' },
                  { id: 'Multiphysics', label: 'Multiphysics' },
                ].map((f) => (
                  <button
                    key={f.id}
                    type="button"
                    onClick={() => setSelectedField(f.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-all ${
                      selectedField === f.id
                        ? 'bg-sky-600 text-white shadow-sm font-bold'
                        : 'bg-slate-800/80 hover:bg-slate-700 text-slate-400 hover:text-slate-200 border border-slate-700'
                    }`}
                  >
                    {f.label}
                  </button>
                ))}
              </div>

              <div className="flex items-center gap-2 flex-wrap">
                {!readOnly && onOpenNewProjectWizard && (
                  <button
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenNewProjectWizard();
                    }}
                    className="px-3.5 py-1.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold text-xs flex items-center gap-1.5 shadow-md shadow-emerald-950/40 transition-all active:scale-95"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>{isAr ? 'مشروع جديد' : 'New Project'}</span>
                  </button>
                )}

                {!readOnly && onImportBundle && (
                  <button
                    type="button"
                    onClick={() => bundleInputRef.current?.click()}
                    disabled={isImportingBundle}
                    className="px-2.5 py-1.5 rounded-xl bg-indigo-600/20 hover:bg-indigo-600/30 text-indigo-200 border border-indigo-500/40 text-xs font-bold flex items-center gap-1.5 transition-colors disabled:opacity-50"
                    title={
                      isAr
                        ? 'استيراد حزمة مشروع محمولة وموقّعة (.naseer.zip)'
                        : 'Import signed portable project archive (.naseer.zip)'
                    }
                  >
                    <Archive className="w-3.5 h-3.5 text-indigo-300" />
                    <span>
                      {isImportingBundle
                        ? isAr
                          ? 'جاري الاستيراد...'
                          : 'Importing...'
                        : isAr
                          ? 'استيراد .naseer.zip'
                          : 'Import .naseer.zip'}
                    </span>
                  </button>
                )}

                {!readOnly && onImportProject && (
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-xs font-semibold flex items-center gap-1 transition-colors"
                    title={
                      isAr
                        ? 'استيراد مشروع من ملف JSON وحفظه على الخادم'
                        : 'Import project from JSON file and save to workspace'
                    }
                  >
                    <Upload className="w-3.5 h-3.5 text-emerald-400" />
                    <span className="hidden sm:inline">{isAr ? 'استيراد JSON' : 'Import JSON'}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={handleExportJSON}
                  disabled={projects.length === 0}
                  className="px-2.5 py-1.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-xs font-semibold flex items-center gap-1 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  title={isAr ? 'تصدير نسخة احتياطية JSON' : 'Export JSON backup'}
                >
                  <Download className="w-3.5 h-3.5 text-sky-400" />
                  <span className="hidden sm:inline">{isAr ? 'تصدير JSON' : 'Export JSON'}</span>
                </button>

                {!readOnly &&
                  onClearCustomProjects &&
                  (confirmReset ? (
                    <div className="flex items-center gap-1.5 bg-rose-950/80 border border-rose-500/60 px-2 py-1 rounded-xl">
                      <span className="text-[11px] text-rose-200 font-bold">
                        {isAr ? 'إعادة تعيين الجلسة؟' : 'Reset session?'}
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          onClearCustomProjects();
                          setConfirmReset(false);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-bold text-[11px]"
                      >
                        {isAr ? 'تأكيد' : 'Confirm'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmReset(false)}
                        className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 text-[11px]"
                      >
                        {isAr ? 'إلغاء' : 'Cancel'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setConfirmReset(true)}
                      className="px-2.5 py-1.5 rounded-xl bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/40 text-xs font-bold flex items-center gap-1 transition-colors"
                    >
                      <RotateCcw className="w-3.5 h-3.5 text-rose-400" />
                      <span className="hidden md:inline">{isAr ? 'تصفير الواجهة' : 'Reset Session'}</span>
                    </button>
                  ))}
              </div>
            </div>

            {/* Saved Projects List */}
            <div className="p-6 overflow-y-auto space-y-4 flex-1">
              {isLoadingProjects && projects.length === 0 ? (
                <div className="text-center py-12 text-slate-400 space-y-2">
                  <RefreshCw className="w-8 h-8 text-sky-400 animate-spin mx-auto" />
                  <p className="text-sm font-semibold text-slate-300">
                    {isAr
                      ? 'جاري تحميل مشاريع مساحة العمل من قاعدة البيانات...'
                      : 'Loading workspace projects from database...'}
                  </p>
                </div>
              ) : filteredProjects.length === 0 ? (
                <div className="text-center py-12 text-slate-400 space-y-3">
                  <FolderOpen className="w-12 h-12 text-slate-600 mx-auto" />
                  <p className="text-sm font-semibold text-slate-300">
                    {projects.length === 0
                      ? isAr
                        ? 'لا توجد مشاريع محفوظة في مساحة العمل هذه بعد'
                        : 'No saved projects in this workspace yet'
                      : isAr
                        ? 'لم يتم العثور على مشروع يطابق معايير البحث'
                        : 'No projects match your search criteria'}
                  </p>
                  <p className="text-xs text-slate-500 max-w-md mx-auto">
                    {projects.length === 0
                      ? isAr
                        ? 'أنشئ مشروعاً جديداً، استورد حزمة .naseer.zip، أو افتح «قوالب التحقق القياسية V&V» لاختبار المحركات الحقيقية فوراً.'
                        : 'Create a new project, import a .naseer.zip archive, or open V&V Benchmark Templates to run live solver validation.'
                      : isAr
                        ? 'جرّب تعديل نص البحث أو إزالة التصفية.'
                        : 'Try adjusting your search query or clearing the domain filter.'}
                  </p>
                  <div className="flex items-center justify-center gap-2 pt-2">
                    {projects.length === 0 ? (
                      <button
                        type="button"
                        onClick={() => setActiveTab('benchmarks')}
                        className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold flex items-center gap-1.5"
                      >
                        <FlaskConical className="w-3.5 h-3.5" />
                        <span>{isAr ? 'استعراض قوالب التحقق V&V الحية' : 'Browse V&V Benchmark Templates'}</span>
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() => {
                          setSearchQuery('');
                          setSelectedField('all');
                        }}
                        className="text-xs text-sky-400 hover:underline font-mono"
                      >
                        {isAr ? 'إلغاء التصفية وإظهار كافة المشاريع' : 'Clear filters and show all projects'}
                      </button>
                    )}
                  </div>
                </div>
              ) : (
                filteredProjects.map((proj) => {
                  const isCurrent = proj.id === currentProjectId;
                  const solved = hasRealSimulationRun(proj);
                  const revNumber = proj.serverRevisionNumber ?? proj.serverRevisionCount ?? null;
                  const isServerPersisted = revNumber !== null;
                  const accessRole = proj.serverAccessRole || 'owner';
                  const collabCount = proj.serverCollaboratorCount ?? 0;
                  const isLineageOpen = expandedLineageId === proj.id;
                  const isCollabOpen = expandedCollabId === proj.id;
                  const revList = revisionsByProject[proj.id] || [];
                  const collabInfo = collabDataByProject[proj.id];

                  return (
                    <div
                      key={proj.id}
                      className={`rounded-2xl border p-5 transition-all space-y-4 relative overflow-hidden ${
                        isCurrent
                          ? 'bg-slate-800/60 border-sky-500/60 shadow-lg shadow-sky-950/40'
                          : 'bg-slate-950/70 hover:bg-slate-950 border-slate-800 hover:border-slate-700'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2 flex-wrap">
                          <div className="w-8 h-8 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-center">
                            {getDomainIcon(proj.field)}
                          </div>
                          {getDomainBadge(proj.field)}
                          {isServerPersisted && (
                            <span className="px-2 py-0.5 rounded text-[10px] font-mono font-bold bg-indigo-500/15 text-indigo-300 border border-indigo-500/30 flex items-center gap-1">
                              <GitBranch className="w-3 h-3" />
                              <span>Rev #{revNumber}</span>
                            </span>
                          )}
                          {isServerPersisted && (
                            <span
                              className={`px-2 py-0.5 rounded text-[10px] font-mono font-bold border ${
                                accessRole === 'owner'
                                  ? 'bg-amber-500/15 text-amber-300 border-amber-500/30'
                                  : accessRole === 'editor'
                                    ? 'bg-sky-500/15 text-sky-300 border-sky-500/30'
                                    : 'bg-slate-800 text-slate-300 border-slate-600'
                              }`}
                            >
                              {accessRole === 'owner'
                                ? isAr
                                  ? 'Owner · مالك'
                                  : 'Owner'
                                : accessRole === 'editor'
                                  ? isAr
                                    ? 'Editor · محرر'
                                    : 'Editor'
                                  : isAr
                                    ? 'Viewer · مشاهد فقط'
                                    : 'Viewer'}
                            </span>
                          )}
                          <span
                            className={`px-2 py-0.5 rounded text-[10px] font-mono border ${
                              solved
                                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/30'
                                : 'bg-slate-800 text-slate-400 border-slate-700'
                            }`}
                          >
                            {solved
                              ? isAr
                                ? 'Solved · نتائج حقيقية محفوظة'
                                : 'Solved · Results Saved'
                              : isAr
                                ? 'Draft · بانتظار التشغيل'
                                : 'Draft · Pending Run'}
                          </span>
                        </div>

                        <div className="flex items-center gap-2 text-xs">
                          {typeof proj.serverStorageBytes === 'number' && proj.serverStorageBytes > 0 && (
                            <span className="text-slate-400 font-mono text-[11px]">
                              {formatBytes(proj.serverStorageBytes)}
                            </span>
                          )}
                          {isCurrent && (
                            <span className="flex items-center gap-1 text-emerald-400 font-bold px-2.5 py-1 rounded-lg bg-emerald-500/10 border border-emerald-500/30 font-mono text-[11px]">
                              <CheckCircle2 className="w-3.5 h-3.5" />
                              <span>{isAr ? 'المشروع النشط' : 'Active Project'}</span>
                            </span>
                          )}
                          <span className="text-slate-400 font-mono text-[11px]">
                            {proj.serverUpdatedAt
                              ? new Date(proj.serverUpdatedAt).toLocaleDateString(isAr ? 'ar-EG' : 'en-US', {
                                  year: 'numeric',
                                  month: 'short',
                                  day: 'numeric',
                                })
                              : proj.date || '2026'}
                          </span>
                        </div>
                      </div>

                      <div className="space-y-1">
                        <h3 className="text-base sm:text-lg font-bold text-white">
                          {isAr ? proj.title : proj.titleEn || proj.title}
                        </h3>
                        {isAr && proj.titleEn && (
                          <p className="text-xs text-slate-400 font-sans direction-ltr text-right line-clamp-1">
                            {proj.titleEn}
                          </p>
                        )}
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs bg-slate-900/80 p-3 rounded-xl border border-slate-800/80 text-slate-300">
                        <div className="flex items-center gap-1.5 truncate">
                          <User className="w-3.5 h-3.5 text-sky-400 shrink-0" />
                          <span className="text-slate-400">{isAr ? 'المهندس:' : 'Engineer:'}</span>
                          <strong className="text-slate-200 truncate">{proj.author || 'CAE Engineer'}</strong>
                        </div>
                        <div className="flex items-center gap-1.5 truncate">
                          <Building2 className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                          <span className="text-slate-400">{isAr ? 'الجهة:' : 'Organization:'}</span>
                          <strong className="text-slate-200 truncate">{proj.university || 'Engineering Workspace'}</strong>
                        </div>
                        <div className="flex items-center gap-1.5 truncate">
                          <ShieldCheck className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
                          <span className="text-slate-400">{isAr ? 'المحرك:' : 'Solver:'}</span>
                          <strong className="text-emerald-300 truncate">{proj.softwareType}</strong>
                        </div>
                      </div>

                      {/* Expandable Revision Lineage Panel */}
                      {isLineageOpen && (
                        <div className="rounded-xl border border-indigo-500/30 bg-slate-900/95 p-3.5 space-y-2.5 text-xs">
                          <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                            <span className="font-bold text-indigo-300 flex items-center gap-1.5">
                              <History className="w-3.5 h-3.5" />
                              <span>
                                {isAr
                                  ? 'سجل المراجعات والتتبع غير التدميري (Immutable Revision Lineage)'
                                  : 'Immutable Revision History'}
                              </span>
                            </span>
                            <button
                              type="button"
                              onClick={() => setExpandedLineageId(null)}
                              className="text-slate-400 hover:text-white text-[11px]"
                            >
                              {isAr ? 'إخفاء' : 'Hide'}
                            </button>
                          </div>

                          {loadingLineageId === proj.id ? (
                            <div className="py-3 text-center text-slate-400 flex items-center justify-center gap-2">
                              <RefreshCw className="w-3.5 h-3.5 animate-spin text-indigo-400" />
                              <span>
                                {isAr ? 'جاري جلب المراجعات من قاعدة البيانات...' : 'Loading revisions from database...'}
                              </span>
                            </div>
                          ) : revList.length === 0 ? (
                            <p className="text-slate-500 text-center py-2">
                              {isAr ? 'لا توجد مراجعات مسجلة على الخادم بعد.' : 'No saved revisions recorded yet.'}
                            </p>
                          ) : (
                            <div className="space-y-2 max-h-56 overflow-y-auto">
                              {revList.map((rev, idx) => (
                                <div
                                  key={rev.id}
                                  className="flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-lg bg-slate-950/90 border border-slate-800"
                                >
                                  <div className="space-y-0.5 min-w-[200px]">
                                    <div className="flex items-center gap-2 flex-wrap">
                                      <span className="px-1.5 py-0.5 rounded bg-indigo-500/20 text-indigo-300 font-mono font-bold text-[10px]">
                                        Rev #{rev.revision_number}
                                      </span>
                                      {idx === 0 && (
                                        <span className="px-1.5 py-0.5 rounded bg-emerald-500/15 text-emerald-300 font-mono text-[10px]">
                                          HEAD
                                        </span>
                                      )}
                                      <span className="text-slate-200 font-semibold">{rev.commit_message || 'Saved snapshot'}</span>
                                    </div>
                                    <div className="flex items-center gap-3 text-[10px] font-mono text-slate-400 flex-wrap">
                                      <span className="flex items-center gap-1">
                                        <Clock className="w-3 h-3" />
                                        {rev.created_at ? new Date(rev.created_at).toLocaleString('en-US') : '—'}
                                      </span>
                                      <span>SHA-256: {rev.sha256.slice(0, 12)}</span>
                                      <span>{formatBytes(rev.size_bytes)}</span>
                                      <span>{rev.author_email}</span>
                                    </div>
                                  </div>

                                  {idx > 0 && !readOnly && onRestoreRevision && accessRole !== 'viewer' && (
                                    <button
                                      type="button"
                                      onClick={() => handleRestoreRevClick(proj.id, rev.id)}
                                      disabled={restoringRevisionId === rev.id}
                                      className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white font-bold text-[11px] flex items-center gap-1 transition-colors disabled:opacity-50"
                                    >
                                      <RotateCcw className="w-3 h-3" />
                                      <span>
                                        {restoringRevisionId === rev.id
                                          ? isAr
                                            ? 'جاري الاستعادة...'
                                            : 'Restoring...'
                                          : isAr
                                            ? 'استعادة'
                                            : 'Restore'}
                                      </span>
                                    </button>
                                  )}
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {/* Expandable Invite Collaborator & Shared Roles Panel */}
                      {isCollabOpen && (
                        <div className="rounded-xl border border-teal-500/35 bg-slate-900/95 p-3.5 space-y-3 text-xs">
                          <div className="flex items-center justify-between border-b border-slate-800 pb-2">
                            <span className="font-bold text-teal-300 flex items-center gap-1.5">
                              <Users className="w-3.5 h-3.5" />
                              <span>
                                {isAr
                                  ? 'مشاركة المشروع وإدارة المتعاونين (Invite Collaborator · Viewer / Editor)'
                                  : 'Project Sharing & Collaborators (Viewer / Editor)'}
                              </span>
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setExpandedCollabId(null);
                                setCollabFeedback(null);
                              }}
                              className="text-slate-400 hover:text-white text-[11px]"
                            >
                              {isAr ? 'إخفاء' : 'Hide'}
                            </button>
                          </div>

                          {loadingCollabId === proj.id ? (
                            <div className="py-3 text-center text-slate-400 flex items-center justify-center gap-2">
                              <RefreshCw className="w-3.5 h-3.5 animate-spin text-teal-400" />
                              <span>
                                {isAr ? 'جاري تحميل المتعاونين من قاعدة البيانات...' : 'Loading collaborators...'}
                              </span>
                            </div>
                          ) : (
                            <>
                              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400 bg-slate-950/70 px-3 py-2 rounded-lg border border-slate-800">
                                <span>
                                  {isAr ? 'مالك المشروع:' : 'Project Owner:'}{' '}
                                  <strong className="text-slate-200 font-mono">
                                    {collabInfo?.owner_email || proj.serverOwnerEmail || 'local@naseer.local'}
                                  </strong>
                                </span>
                                <span className="font-mono text-teal-300">
                                  {isAr ? 'صلاحيتك الحالية:' : 'Your Role:'}{' '}
                                  {(collabInfo?.caller_role || accessRole).toUpperCase()}
                                </span>
                              </div>

                              {!readOnly && (collabInfo?.can_manage ?? accessRole === 'owner') && onInviteCollaborator && (
                                <form
                                  onSubmit={(e) => handleInviteSubmit(e, proj.id)}
                                  className="flex flex-wrap items-center gap-2"
                                >
                                  <input
                                    type="email"
                                    value={inviteEmail}
                                    onChange={(e) => setInviteEmail(e.target.value)}
                                    placeholder={
                                      isAr
                                        ? 'engineer@company.com (مستخدم داخل نفس مساحة العمل)'
                                        : 'engineer@company.com (workspace member)'
                                    }
                                    className="flex-1 min-w-[210px] px-3 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-slate-100 placeholder-slate-500 text-xs font-mono focus:outline-none focus:border-teal-500"
                                    dir="ltr"
                                    required
                                  />
                                  <select
                                    value={inviteRole}
                                    onChange={(e) => setInviteRole(e.target.value as ProjectCollaboratorRole)}
                                    className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-700 text-slate-200 text-xs focus:outline-none focus:border-teal-500"
                                  >
                                    <option value="viewer">{isAr ? 'Viewer — مشاهد فقط' : 'Viewer — Read-Only'}</option>
                                    <option value="editor">{isAr ? 'Editor — محرر ومراجعات' : 'Editor — Edit & Save'}</option>
                                  </select>
                                  <button
                                    type="submit"
                                    disabled={isSubmittingCollab}
                                    className="px-3 py-1.5 rounded-lg bg-teal-600 hover:bg-teal-500 text-white font-bold text-[11px] flex items-center gap-1.5 transition-colors disabled:opacity-50"
                                  >
                                    <UserPlus className="w-3.5 h-3.5" />
                                    <span>
                                      {isSubmittingCollab
                                        ? isAr
                                          ? 'جاري الحفظ...'
                                          : 'Saving...'
                                        : isAr
                                          ? 'دعوة متعاون'
                                          : 'Invite'}
                                    </span>
                                  </button>
                                </form>
                              )}

                              {collabFeedback && (
                                <div className="px-3 py-1.5 rounded-lg bg-emerald-950/50 border border-emerald-500/35 text-emerald-200 text-[11px]">
                                  {collabFeedback}
                                </div>
                              )}

                              {!collabInfo || collabInfo.collaborators.length === 0 ? (
                                <p className="text-slate-500 text-center py-2">
                                  {isAr
                                    ? 'لا يوجد متعاونون مضافون على هذا المشروع حالياً (وصول خاص بالمالك ومسؤول مساحة العمل).'
                                    : 'No collaborators added to this project yet (private to owner and workspace admins).'}
                                </p>
                              ) : (
                                <div className="space-y-1.5 max-h-48 overflow-y-auto">
                                  {collabInfo.collaborators.map((c) => (
                                    <div
                                      key={c.id}
                                      className="flex flex-wrap items-center justify-between gap-2 p-2 rounded-lg bg-slate-950/90 border border-slate-800"
                                    >
                                      <div className="flex items-center gap-2 min-w-[180px]">
                                        <User className="w-3.5 h-3.5 text-teal-400 shrink-0" />
                                        <span className="font-mono text-slate-200">{c.user_email}</span>
                                        <span className="text-[10px] text-slate-500 font-mono">
                                          ({isAr ? `بدعوة من ${c.invited_by}` : `invited by ${c.invited_by}`})
                                        </span>
                                      </div>
                                      <div className="flex items-center gap-2">
                                        {!readOnly && collabInfo.can_manage && onInviteCollaborator ? (
                                          <select
                                            value={c.role}
                                            disabled={isSubmittingCollab}
                                            onChange={(e) =>
                                              handleChangeCollaboratorRole(
                                                proj.id,
                                                c.user_email,
                                                e.target.value as ProjectCollaboratorRole,
                                              )
                                            }
                                            className="px-2 py-1 rounded bg-slate-900 border border-slate-700 text-slate-200 text-[11px]"
                                          >
                                            <option value="viewer">{isAr ? 'Viewer · مشاهد' : 'Viewer'}</option>
                                            <option value="editor">{isAr ? 'Editor · محرر' : 'Editor'}</option>
                                          </select>
                                        ) : (
                                          <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 font-mono text-[10px]">
                                            {c.role === 'editor'
                                              ? isAr
                                                ? 'Editor · محرر'
                                                : 'Editor'
                                              : isAr
                                                ? 'Viewer · مشاهد'
                                                : 'Viewer'}
                                          </span>
                                        )}
                                        {!readOnly && collabInfo.can_manage && onRemoveCollaborator && (
                                          <button
                                            type="button"
                                            disabled={removingCollabEmail === c.user_email}
                                            onClick={() => handleRemoveCollaboratorClick(proj.id, c.user_email)}
                                            className="px-2 py-1 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30 text-[11px] font-semibold disabled:opacity-50"
                                          >
                                            {removingCollabEmail === c.user_email ? '...' : isAr ? 'إزالة' : 'Remove'}
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </>
                          )}
                        </div>
                      )}

                      <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-800">
                        <div className="flex items-center gap-2 flex-wrap">
                          {isServerPersisted && onLoadCollaborators && (
                            <button
                              type="button"
                              onClick={() => handleToggleCollaborators(proj.id)}
                              className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold flex items-center gap-1 transition-colors border ${
                                isCollabOpen
                                  ? 'bg-teal-600/25 text-teal-200 border-teal-500/50'
                                  : 'bg-slate-800 hover:bg-slate-700 text-teal-300 border-slate-700'
                              }`}
                              title={
                                isAr
                                  ? 'دعوة متعاون وإدارة صلاحيات المشاهد والمحرر على المشروع'
                                  : 'View or manage project collaborators'
                              }
                            >
                              <UserPlus className="w-3 h-3" />
                              <span>
                                {!readOnly && accessRole === 'owner'
                                  ? isAr
                                    ? 'دعوة متعاون'
                                    : 'Share'
                                  : isAr
                                    ? 'المتعاونون'
                                    : 'Collaborators'}
                                {collabCount > 0 ? ` (${collabCount})` : ''}
                              </span>
                            </button>
                          )}

                          {isServerPersisted && onLoadRevisions && (
                            <button
                              type="button"
                              onClick={() => handleToggleLineage(proj.id)}
                              className={`px-2.5 py-1.5 rounded-lg text-[11px] font-semibold flex items-center gap-1 transition-colors border ${
                                isLineageOpen
                                  ? 'bg-indigo-600/25 text-indigo-200 border-indigo-500/50'
                                  : 'bg-slate-800 hover:bg-slate-700 text-indigo-300 border-slate-700'
                              }`}
                              title={
                                isAr
                                  ? 'عرض سجل المراجعات واستعادة إصدار سابق'
                                  : 'Inspect revision history'
                              }
                            >
                              <History className="w-3 h-3" />
                              <span>
                                {isAr ? `سجل المراجعات (${revNumber})` : `Revisions (${revNumber})`}
                              </span>
                            </button>
                          )}

                          {isServerPersisted && onExportBundle && (
                            <button
                              type="button"
                              onClick={() => handleExportBundleClick(proj.id, proj.titleEn || proj.title)}
                              disabled={exportingProjectId === proj.id}
                              className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-sky-300 border border-slate-700 text-[11px] font-semibold flex items-center gap-1 transition-colors disabled:opacity-50"
                              title={
                                isAr
                                  ? 'تصدير حزمة المشروع المحمولة مع manifest.json و SHA-256 (.naseer.zip)'
                                  : 'Export signed portable archive with manifest.json and SHA-256 (.naseer.zip)'
                              }
                            >
                              <Archive className="w-3 h-3 text-sky-400" />
                              <span>
                                {exportingProjectId === proj.id
                                  ? isAr
                                    ? 'جاري التصدير...'
                                    : 'Exporting...'
                                  : '.naseer.zip'}
                              </span>
                            </button>
                          )}

                          <button
                            type="button"
                            onClick={() => exportToJournalHTML(proj)}
                            disabled={!solved}
                            className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-[11px] flex items-center gap-1 transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                            title={
                              solved
                                ? isAr
                                  ? 'تصدير تقرير المحاكاة الحقيقي بصيغة HTML'
                                  : 'Export simulation report as HTML'
                                : isAr
                                  ? 'يتطلب تشغيل المحاكاة أولاً'
                                  : 'Requires completed simulation results'
                            }
                          >
                            <ExternalLink className="w-3 h-3 text-cyan-400" />
                            <span>HTML Report</span>
                          </button>

                          <button
                            type="button"
                            onClick={() => exportToWordDocument(proj)}
                            disabled={!solved}
                            className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 hover:text-white text-[11px] flex items-center gap-1 transition-colors disabled:cursor-not-allowed disabled:opacity-40"
                            title={
                              solved
                                ? isAr
                                  ? 'تصدير تقرير المحاكاة الحقيقي بصيغة Word'
                                  : 'Export simulation report as Word (.doc)'
                                : isAr
                                  ? 'يتطلب تشغيل المحاكاة أولاً'
                                  : 'Requires completed simulation results'
                            }
                          >
                            <Download className="w-3 h-3 text-sky-400" />
                            <span>Word (.doc)</span>
                          </button>

                          {!readOnly && onDeleteProject && isServerPersisted && accessRole === 'owner' && (
                            confirmDeleteId === proj.id ? (
                              <div className="inline-flex items-center gap-1 rounded-lg border border-rose-500/60 bg-rose-950/80 px-2 py-1">
                                <span className="text-[10.5px] font-bold text-rose-200">{isAr ? 'حذف نهائي؟' : 'Delete?'}</span>
                                <button type="button" disabled={deletingProjectId === proj.id} onClick={async () => { setActionError(null); setDeletingProjectId(proj.id); try { await onDeleteProject(proj.id); setConfirmDeleteId(null); } catch (err) { setActionError(err instanceof Error ? err.message : isAr ? 'فشل حذف المشروع.' : 'Failed to delete project.'); } finally { setDeletingProjectId(null); } }} className="rounded bg-rose-600 px-2 py-0.5 text-[10.5px] font-bold text-white hover:bg-rose-500 disabled:opacity-50">{deletingProjectId === proj.id ? '...' : isAr ? 'تأكيد' : 'Confirm'}</button>
                                <button type="button" disabled={deletingProjectId === proj.id} onClick={() => setConfirmDeleteId(null)} className="rounded bg-slate-800 px-1.5 py-0.5 text-[10.5px] text-slate-300 hover:bg-slate-700">{isAr ? 'إلغاء' : 'Cancel'}</button>
                              </div>
                            ) : (
                              <button type="button" onClick={() => setConfirmDeleteId(proj.id)} className="px-2.5 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 text-rose-300 border border-rose-500/30 text-[11px] flex items-center gap-1 transition-colors" title={isAr ? 'حذف هذا المشروع ومراجعاته نهائياً واسترداد حصة التخزين' : 'Permanently delete this project and reclaim storage quota'}>
                                <Trash2 className="w-3 h-3" /><span>{isAr ? 'حذف' : 'Delete'}</span>
                              </button>
                            )
                          )}
                        </div>

                        <button
                          type="button"
                          onClick={() => {
                            onSelectProject(proj);
                            onClose();
                          }}
                          className="px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 shadow-md transition-all active:scale-95 bg-gradient-to-r from-sky-500 to-indigo-600 hover:from-sky-400 hover:to-indigo-500 text-white"
                        >
                          <span>
                            {isCurrent
                              ? isAr
                                ? 'الاستمرار في العمل'
                                : 'Continue Working'
                              : isAr
                                ? 'فتح المشروع'
                                : 'Open Project'}
                          </span>
                          <ArrowRight className={`w-3.5 h-3.5 ${isAr ? 'rotate-180' : ''}`} />
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </>
        )}

        {/* TAB 2: LIVE V&V BENCHMARK TEMPLATES */}
        {activeTab === 'benchmarks' && (
          <div className="p-6 overflow-y-auto space-y-4 flex-1">
            <div className="rounded-2xl border border-emerald-500/30 bg-emerald-950/20 p-4 text-xs text-emerald-100 flex flex-wrap items-center justify-between gap-3">
              <div className="space-y-1.5 flex-1 min-w-[260px]">
                <div className="flex items-center gap-2 font-bold text-emerald-300">
                  <ShieldCheck className="w-4 h-4" />
                  <span>
                    {isAr
                      ? 'الحزمة الدولية الموحّدة — 6 معايير معتمدة (ASME V&V 20 / NAFEMS / NASA TMR / ElmerFEM)'
                      : 'Certified International Suite — 6 Benchmarks (ASME V&V 20 / NAFEMS / NASA TMR / ElmerFEM)'}
                  </span>
                </div>
                <p className="text-slate-300 leading-relaxed">
                  {isAr ? (
                    <>
                      هذه القوالب الستة متطابقة حرفياً 1-إلى-1 مع <strong>مركز شهادة التحقق الآلية V&amp;V</strong>: يمكنك تحميل أي قالب منفرد لدراسته داخل العارض ثلاثي الأبعاد ورسم منحنى التطابق في <strong>Validation</strong>، أو تشغيل الحزمة الكاملة دفعة واحدة لإصدار شهادة تحقق موقّعة ببصمة <code>SHA-256</code>.
                    </>
                  ) : (
                    <>
                      These six templates map 1-to-1 with the automated <strong>V&amp;V Certification Suite</strong>: load any template into the 3D workbench to inspect its profile against analytical reference curves, or run the full suite for a <code>SHA-256</code> signed certificate.
                    </>
                  )}
                </p>
              </div>
              {onOpenVVCertification && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenVVCertification();
                  }}
                  className="px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 text-white font-bold text-xs flex items-center gap-2 shadow-md transition-colors shrink-0"
                >
                  <Award className="w-4 h-4" />
                  <span>
                    {isAr ? 'فتح مركز شهادة التحقق الآلية (تشغيل الـ 6 معاً)' : 'Open V&V Certification Suite'}
                  </span>
                </button>
              )}
            </div>

            {VV_BENCHMARK_TEMPLATES.map((tpl) => (
              <div
                key={tpl.id}
                className="rounded-2xl border border-slate-800 bg-slate-950/75 hover:border-emerald-500/40 p-5 space-y-3.5 transition-all"
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2 flex-wrap">
                    <div className="w-8 h-8 rounded-lg bg-slate-900 border border-slate-800 flex items-center justify-center">
                      {getDomainIcon(tpl.project.field)}
                    </div>
                    <span className="px-2 py-0.5 rounded font-mono text-[11px] font-bold bg-slate-800 text-sky-300 border border-slate-700">
                      {tpl.code}
                    </span>
                    {getDomainBadge(tpl.project.field)}
                    <span className="px-2.5 py-0.5 rounded-full text-[11px] font-semibold bg-amber-500/15 text-amber-300 border border-amber-500/30">
                      {isAr ? 'تشغيل حي مطلوب' : 'Live Solver Run Required'}
                    </span>
                  </div>
                  <span className="text-[11px] font-mono text-slate-400">{tpl.standardRef}</span>
                </div>

                <div className="space-y-1">
                  <h3 className="text-base font-bold text-white">
                    {isAr ? tpl.project.title : tpl.project.titleEn || tpl.project.title}
                  </h3>
                  <p className="text-xs text-slate-400">
                    {isAr ? tpl.formulaSummaryAr : tpl.project.abstractEn || tpl.formulaLatex}
                  </p>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-xs bg-slate-900/90 p-3 rounded-xl border border-slate-800/80">
                  <div className="truncate">
                    <span className="text-slate-500">{isAr ? 'المحرك الحقيقي: ' : 'Physics Solver: '}</span>
                    <strong className="text-emerald-300 font-mono">{tpl.engineLabel}</strong>
                  </div>
                  <div className="truncate">
                    <span className="text-slate-500">{isAr ? 'النقاط المرجعية: ' : 'Reference Points: '}</span>
                    <strong className="text-sky-300 font-mono">
                      {tpl.project.referenceData?.points.length ?? 0} analytical pts
                    </strong>
                  </div>
                  <div className="truncate">
                    <span className="text-slate-500">{isAr ? 'مقطع المقارنة: ' : 'Profile Cut: '}</span>
                    <strong className="text-slate-200 font-mono">
                      {tpl.project.validationProfile?.kind} @ {tpl.project.validationProfile?.position}
                    </strong>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-3 pt-2 border-t border-slate-800">
                  <code
                    dir="ltr"
                    className="text-[11px] font-mono text-slate-400 bg-slate-900 px-2.5 py-1 rounded-lg border border-slate-800"
                  >
                    {tpl.formulaLatex}
                  </code>
                  <button
                    type="button"
                    disabled={readOnly}
                    title={
                      readOnly
                        ? isAr
                          ? 'وضع المشاهد لا يسمح بإنشاء أو تحميل قوالب جديدة'
                          : 'Viewer role has read-only access'
                        : undefined
                    }
                    onClick={() => {
                      if (readOnly) return;
                      if (onSelectBenchmarkTemplate) {
                        onSelectBenchmarkTemplate(tpl);
                      } else {
                        onSelectProject(tpl.project);
                      }
                      onClose();
                    }}
                    className="px-4 py-2 rounded-xl text-xs font-bold flex items-center gap-2 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white shadow-md transition-all active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <Play className="w-3.5 h-3.5" />
                    <span>
                      {isAr ? 'تحميل القالب وتهيئة المدخلات للتشغيل الحي' : 'Load Template into Workbench'}
                    </span>
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Modal Footer */}
        <div className="px-6 py-4 bg-slate-950 border-t border-slate-800 flex flex-wrap items-center justify-between gap-3 text-xs text-slate-400">
          <div className="flex items-center gap-2">
            <span className={`w-2 h-2 rounded-full ${serverOfflineError ? 'bg-amber-400' : 'bg-emerald-400'}`} />
            <span>
              {serverOfflineError
                ? isAr
                  ? 'عنقود الحوسبة غير متاح حالياً — الحفظ معطّل مؤقتاً لحين عودة الاتصال.'
                  : 'Compute cluster currently unavailable — saving paused until connection resumes.'
                : isAr
                  ? 'الحفظ السحابي معزول حسب مساحة العمل (workspace_id) مع توقيع SHA-256 لكل مراجعة.'
                  : 'Cloud persistence is workspace-isolated with SHA-256 integrity hashing per revision.'}
            </span>
          </div>

          <div className="flex items-center gap-2">
            {!readOnly && (
              <button
                type="button"
                onClick={() => {
                  onStartBlankProject();
                  onClose();
                }}
                className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 font-semibold"
              >
                {isAr ? 'بدء مشروع فارغ' : 'Start Blank Project'}
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 font-medium"
            >
              {isAr ? 'إغلاق' : 'Close'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
