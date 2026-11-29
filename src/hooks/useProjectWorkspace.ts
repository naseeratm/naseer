import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ProfileSpec,
  ProjectCollaboratorRole,
  ProjectCollaboratorsResponse,
  ProjectRevisionSummary,
  ReferenceDataSet,
  ThesisProject,
  WorkspaceQuotaStatus,
} from '../types/thesis';
import {
  deleteServerProject,
  downloadProjectBundle,
  fetchProjectCollaborators,
  fetchProjectRevisions,
  fetchServerProjects,
  importProjectBundle,
  inviteProjectCollaborator,
  removeProjectCollaborator,
  restoreProjectRevision,
  saveServerProject,
} from '../utils/projectApi';
import { defaultPresets } from '../data/defaultPresets';

export interface UseProjectWorkspaceOptions {
  enterpriseAuthToken: string | null;
  workspaceId?: string;
  workspaceVersion?: number;
  activeSolverTaskId?: string | null;
  onNotify: (message: string, durationMs?: number) => void;
  onProjectOpened?: (project: ThesisProject) => void;
}

export interface UseProjectWorkspaceReturn {
  currentProject: ThesisProject | null;
  setCurrentProject: React.Dispatch<React.SetStateAction<ThesisProject | null>>;
  customProjects: ThesisProject[];
  allAvailableProjects: ThesisProject[];
  workspaceQuota: WorkspaceQuotaStatus | null;
  projectsServerError: string | null;
  isLoadingServerProjects: boolean;
  isMigratingLegacy: boolean;
  legacyLocalProjects: ThesisProject[];
  refreshServerProjects: () => Promise<void>;
  handleStartProject: (newProject: ThesisProject) => void;
  handleCreateNewProject: (createdProject: ThesisProject) => Promise<void>;
  handleSaveCurrentProject: () => Promise<void>;
  handleDeleteCustomProject: (projectId: string) => Promise<void>;
  handleImportProject: (importedProj: ThesisProject) => Promise<void>;
  handleImportBundle: (file: File) => Promise<void>;
  handleExportBundle: (projectId: string, title: string) => Promise<void>;
  handleLoadProjectRevisions: (projectId: string) => Promise<ProjectRevisionSummary[]>;
  handleRestoreRevision: (projectId: string, revisionId: string) => Promise<void>;
  handleLoadProjectCollaborators: (projectId: string) => Promise<ProjectCollaboratorsResponse>;
  handleInviteProjectCollaborator: (
    projectId: string,
    email: string,
    role: ProjectCollaboratorRole,
  ) => Promise<ProjectCollaboratorsResponse>;
  handleRemoveProjectCollaborator: (
    projectId: string,
    email: string,
  ) => Promise<ProjectCollaboratorsResponse>;
  handleMigrateLegacyProjects: () => Promise<void>;
  handleFactoryReset: () => void;
  setReferenceData: (referenceData: ReferenceDataSet | undefined) => void;
  setValidationProfile: (validationProfile: ProfileSpec) => void;
}

/**
 * Domain hook managing server-backed multi-tenant projects, revision lineage,
 * per-project collaborator ACLs, workspace storage quotas, portable `.naseer.zip`
 * bundles, and one-time legacy browser localStorage migration.
 */
export function useProjectWorkspace(
  options: UseProjectWorkspaceOptions,
): UseProjectWorkspaceReturn {
  const {
    enterpriseAuthToken,
    workspaceId = 'ws-default',
    workspaceVersion = 0,
    activeSolverTaskId = null,
    onNotify,
    onProjectOpened,
  } = options;

  const [currentProject, setCurrentProject] = useState<ThesisProject | null>(null);
  const [customProjects, setCustomProjects] = useState<ThesisProject[]>([]);
  const [workspaceQuota, setWorkspaceQuota] = useState<WorkspaceQuotaStatus | null>(null);
  const [projectsServerError, setProjectsServerError] = useState<string | null>(null);
  const [isLoadingServerProjects, setIsLoadingServerProjects] = useState<boolean>(false);
  const [isMigratingLegacy, setIsMigratingLegacy] = useState<boolean>(false);
  const [legacyLocalProjects, setLegacyLocalProjects] = useState<ThesisProject[]>(() => {
    try {
      const saved = localStorage.getItem('workbench_custom_projects');
      if (!saved) return [];
      const parsed = JSON.parse(saved);
      return Array.isArray(parsed)
        ? parsed.filter((item) => item && typeof item === 'object' && item.title)
        : [];
    } catch {
      return [];
    }
  });

  const refreshServerProjects = useCallback(async () => {
    setIsLoadingServerProjects(true);
    try {
      const data = await fetchServerProjects();
      setCustomProjects(data.projects);
      setWorkspaceQuota(data.quota);
      setProjectsServerError(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'تعذر تحميل المشاريع من الخادم (:8000)';
      setProjectsServerError(msg);
    } finally {
      setIsLoadingServerProjects(false);
    }
  }, []);

  // Automatically refresh projects and storage quota whenever workspace or auth token changes.
  useEffect(() => {
    void refreshServerProjects();
  }, [enterpriseAuthToken, workspaceId, workspaceVersion, refreshServerProjects]);

  const allAvailableProjects = useMemo<ThesisProject[]>(() => {
    const defaultBenchmarkProjects = defaultPresets.map((p) => ({ ...p, isCustom: false }));
    const customProjectIds = new Set(customProjects.map((p) => p.id));
    return [
      ...customProjects,
      ...defaultBenchmarkProjects.filter((p) => !customProjectIds.has(p.id)),
    ];
  }, [customProjects]);

  const handleStartProject = useCallback(
    (newProject: ThesisProject) => {
      setCurrentProject(newProject);
      onProjectOpened?.(newProject);
    },
    [onProjectOpened],
  );

  const handleCreateNewProject = useCallback(
    async (createdProject: ThesisProject) => {
      setCurrentProject(createdProject);
      onProjectOpened?.(createdProject);
      try {
        const saved = await saveServerProject(createdProject, {
          commitMessage: 'Initial project creation',
        });
        setCurrentProject(saved.project);
        setCustomProjects((prev) => [
          saved.project,
          ...prev.filter((p) => p.id !== saved.project.id),
        ]);
        setWorkspaceQuota(saved.quota);
        setProjectsServerError(null);
        onNotify(
          `تم إنشاء وحفظ المشروع (${saved.project.title}) في قاعدة البيانات (Rev #${saved.revision.revision_number})`,
          4000,
        );
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'تعذر حفظ المشروع على الخادم';
        setProjectsServerError(msg);
        onNotify(`تحذير: تم فتح المشروع مؤقتاً لكن فشل الحفظ على الخادم — ${msg}`, 5000);
      }
    },
    [onNotify, onProjectOpened],
  );

  const handleFactoryReset = useCallback(() => {
    try {
      localStorage.removeItem('workbench_custom_projects');
      sessionStorage.clear();
    } catch (e) {
      console.error('Error clearing storage:', e);
    }
    setLegacyLocalProjects([]);
    setCurrentProject(null);
    void refreshServerProjects();
  }, [refreshServerProjects]);

  const handleImportProject = useCallback(
    async (importedProj: ThesisProject) => {
      const saved = await saveServerProject(importedProj, {
        commitMessage: `Imported JSON project (${importedProj.title})`,
      });
      setCurrentProject(saved.project);
      setCustomProjects((prev) => [
        saved.project,
        ...prev.filter((p) => p.id !== saved.project.id),
      ]);
      setWorkspaceQuota(saved.quota);
      setProjectsServerError(null);
      onProjectOpened?.(saved.project);
      onNotify(
        `تم استيراد وحفظ المشروع (${saved.project.title}) على الخادم (Rev #${saved.revision.revision_number})`,
        4000,
      );
    },
    [onNotify, onProjectOpened],
  );

  const handleSaveCurrentProject = useCallback(async () => {
    if (!currentProject) return;
    const projectToSave: ThesisProject = {
      ...currentProject,
      isCustom: true,
      lastModified: new Date().toLocaleDateString('ar-EG', {
        year: 'numeric',
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
      }),
    };

    try {
      const saved = await saveServerProject(projectToSave, {
        commitMessage: `Saved snapshot (${projectToSave.field})`,
        linkedTaskId: activeSolverTaskId ?? currentProject.simulationRun?.taskId ?? null,
      });
      setCurrentProject(saved.project);
      setCustomProjects((prev) => [
        saved.project,
        ...prev.filter((p) => p.id !== saved.project.id),
      ]);
      setWorkspaceQuota(saved.quota);
      setProjectsServerError(null);
      onNotify(
        `تم حفظ المشروع بنجاح في قاعدة البيانات — المراجعة Rev #${saved.revision.revision_number}`,
        3500,
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'تعذر حفظ المشروع على الخادم';
      setProjectsServerError(msg);
      onNotify(`فشل الحفظ على الخادم: ${msg}`, 5000);
    }
  }, [activeSolverTaskId, currentProject, onNotify]);

  const handleDeleteCustomProject = useCallback(
    async (projectId: string) => {
      const res = await deleteServerProject(projectId);
      setCustomProjects((prev) => prev.filter((p) => p.id !== projectId));
      setWorkspaceQuota(res.quota);
      setCurrentProject((prev) => (prev?.id === projectId ? null : prev));
      onNotify('تم حذف المشروع ومراجعاته من قاعدة البيانات واسترداد حصة التخزين.', 3500);
    },
    [onNotify],
  );

  const handleMigrateLegacyProjects = useCallback(async () => {
    if (legacyLocalProjects.length === 0) return;
    setIsMigratingLegacy(true);
    try {
      let latestQuota: WorkspaceQuotaStatus | null = workspaceQuota;
      const migrated: ThesisProject[] = [];
      for (const proj of legacyLocalProjects) {
        const saved = await saveServerProject(proj, {
          commitMessage: 'Migrated from legacy browser localStorage',
        });
        migrated.push(saved.project);
        latestQuota = saved.quota;
      }
      localStorage.removeItem('workbench_custom_projects');
      setLegacyLocalProjects([]);
      if (latestQuota) setWorkspaceQuota(latestQuota);
      await refreshServerProjects();
      onNotify(
        `تم ترحيل ${migrated.length} مشروع من المتصفح إلى قاعدة بيانات الخادم بنجاح!`,
        4500,
      );
    } finally {
      setIsMigratingLegacy(false);
    }
  }, [legacyLocalProjects, onNotify, refreshServerProjects, workspaceQuota]);

  const handleImportBundle = useCallback(
    async (file: File) => {
      const imported = await importProjectBundle(file);
      setCurrentProject(imported.project);
      setCustomProjects((prev) => [
        imported.project,
        ...prev.filter((p) => p.id !== imported.project.id),
      ]);
      setWorkspaceQuota(imported.quota);
      setProjectsServerError(null);
      onProjectOpened?.(imported.project);
      onNotify(
        `تم استيراد حزمة ${imported.imported_filename} بنجاح${imported.manifest_verified ? ' (تم التحقق من بصمة SHA-256)' : ''}`,
        4500,
      );
    },
    [onNotify, onProjectOpened],
  );

  const handleExportBundle = useCallback(
    async (projectId: string, title: string) => {
      const filename = await downloadProjectBundle(projectId, title);
      onNotify(`تم تصدير حزمة المشروع المحمولة (${filename}) بنجاح`, 3500);
    },
    [onNotify],
  );

  const handleLoadProjectRevisions = useCallback(
    async (projectId: string): Promise<ProjectRevisionSummary[]> => {
      return fetchProjectRevisions(projectId);
    },
    [],
  );

  const handleRestoreRevision = useCallback(
    async (projectId: string, revisionId: string) => {
      const restored = await restoreProjectRevision(projectId, revisionId);
      setCustomProjects((prev) => [
        restored.project,
        ...prev.filter((p) => p.id !== restored.project.id),
      ]);
      setCurrentProject((prev) => (prev?.id === projectId ? restored.project : prev));
      setWorkspaceQuota(restored.quota);
      onNotify(
        `تمت الاستعادة غير التدميرية كإصدار جديد Rev #${restored.revision.revision_number}`,
        4000,
      );
    },
    [onNotify],
  );

  const handleLoadProjectCollaborators = useCallback(
    async (projectId: string): Promise<ProjectCollaboratorsResponse> => {
      return fetchProjectCollaborators(projectId);
    },
    [],
  );

  const handleInviteProjectCollaborator = useCallback(
    async (
      projectId: string,
      email: string,
      role: ProjectCollaboratorRole,
    ): Promise<ProjectCollaboratorsResponse> => {
      const res = await inviteProjectCollaborator(projectId, email, role);
      setCustomProjects((prev) =>
        prev.map((p) =>
          p.id === projectId ? { ...p, serverCollaboratorCount: res.collaborators.length } : p,
        ),
      );
      return res;
    },
    [],
  );

  const handleRemoveProjectCollaborator = useCallback(
    async (projectId: string, email: string): Promise<ProjectCollaboratorsResponse> => {
      const res = await removeProjectCollaborator(projectId, email);
      setCustomProjects((prev) =>
        prev.map((p) =>
          p.id === projectId ? { ...p, serverCollaboratorCount: res.collaborators.length } : p,
        ),
      );
      return res;
    },
    [],
  );

  const setReferenceData = useCallback((referenceData: ReferenceDataSet | undefined) => {
    setCurrentProject((project) => (project ? { ...project, referenceData } : project));
  }, []);

  const setValidationProfile = useCallback((validationProfile: ProfileSpec) => {
    setCurrentProject((project) => (project ? { ...project, validationProfile } : project));
  }, []);

  return {
    currentProject,
    setCurrentProject,
    customProjects,
    allAvailableProjects,
    workspaceQuota,
    projectsServerError,
    isLoadingServerProjects,
    isMigratingLegacy,
    legacyLocalProjects,
    refreshServerProjects,
    handleStartProject,
    handleCreateNewProject,
    handleSaveCurrentProject,
    handleDeleteCustomProject,
    handleImportProject,
    handleImportBundle,
    handleExportBundle,
    handleLoadProjectRevisions,
    handleRestoreRevision,
    handleLoadProjectCollaborators,
    handleInviteProjectCollaborator,
    handleRemoveProjectCollaborator,
    handleMigrateLegacyProjects,
    handleFactoryReset,
    setReferenceData,
    setValidationProfile,
  };
}
