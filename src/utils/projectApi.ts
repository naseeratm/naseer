import {
  ProjectAccessRole,
  ProjectCollaborator,
  ProjectCollaboratorRole,
  ProjectCollaboratorsResponse,
  ProjectRevisionSummary,
  ThesisProject,
  WorkspaceQuotaStatus,
} from '../types/thesis';
import { withEnterpriseAuthHeaders } from './enterpriseAuth';

export class ProjectApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ProjectApiError';
    this.status = status;
    this.code = code;
  }
}

async function parseErrorResponse(res: Response, fallbackMessage: string): Promise<ProjectApiError> {
  try {
    const data = await res.json();
    const detail = data?.detail && typeof data.detail === 'object' ? data.detail : data;
    const code = String(detail?.code || data?.code || `HTTP_${res.status}`);
    const message = String(detail?.error || detail?.message || data?.error || data?.detail || fallbackMessage);
    return new ProjectApiError(res.status, code, message);
  } catch {
    return new ProjectApiError(res.status, `HTTP_${res.status}`, `${fallbackMessage} (HTTP ${res.status})`);
  }
}

export interface ServerProjectsListResponse {
  workspace_id: string;
  projects: ThesisProject[];
  quota: WorkspaceQuotaStatus;
}

export interface ServerProjectDetailResponse {
  project: ThesisProject;
  revisions: ProjectRevisionSummary[];
}

export interface ServerSaveProjectResponse {
  project: ThesisProject;
  revision: ProjectRevisionSummary;
  quota: WorkspaceQuotaStatus;
}

export interface ServerImportBundleResponse extends ServerSaveProjectResponse {
  manifest_verified: boolean;
  imported_filename: string;
}

export async function fetchServerProjects(): Promise<ServerProjectsListResponse> {
  const res = await fetch('/api/projects', {
    method: 'GET',
    headers: withEnterpriseAuthHeaders(),
  });
  if (!res.ok) {
    throw await parseErrorResponse(res, 'تعذر تحميل المشاريع المحفوظة من قاعدة بيانات الخادم');
  }
  const data = await res.json();
  return {
    workspace_id: String(data.workspace_id || 'ws-default'),
    projects: Array.isArray(data.projects) ? (data.projects as ThesisProject[]) : [],
    quota: data.quota as WorkspaceQuotaStatus,
  };
}

export async function fetchServerProject(projectId: string): Promise<ServerProjectDetailResponse> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: 'GET',
    headers: withEnterpriseAuthHeaders(),
  });
  if (!res.ok) {
    throw await parseErrorResponse(res, 'تعذر تحميل بيانات المشروع من الخادم');
  }
  const data = await res.json();
  return {
    project: data.project as ThesisProject,
    revisions: Array.isArray(data.revisions) ? (data.revisions as ProjectRevisionSummary[]) : [],
  };
}

export async function saveServerProject(
  project: ThesisProject,
  opts?: {
    commitMessage?: string;
    parentRevisionId?: string | null;
    linkedTaskId?: string | null;
  },
): Promise<ServerSaveProjectResponse> {
  const res = await fetch('/api/projects', {
    method: 'POST',
    headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      project,
      commit_message: opts?.commitMessage || '',
      parent_revision_id: opts?.parentRevisionId || null,
      linked_task_id: opts?.linkedTaskId || null,
    }),
  });
  if (!res.ok) {
    throw await parseErrorResponse(res, 'فشل حفظ المشروع في قاعدة بيانات الخادم');
  }
  const data = await res.json();
  return {
    project: data.project as ThesisProject,
    revision: data.revision as ProjectRevisionSummary,
    quota: data.quota as WorkspaceQuotaStatus,
  };
}

export async function deleteServerProject(
  projectId: string,
): Promise<{ deleted: boolean; project_id: string; quota: WorkspaceQuotaStatus }> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}`, {
    method: 'DELETE',
    headers: withEnterpriseAuthHeaders(),
  });
  if (!res.ok) {
    throw await parseErrorResponse(res, 'تعذر حذف المشروع من قاعدة بيانات الخادم');
  }
  const data = await res.json();
  return {
    deleted: Boolean(data.deleted),
    project_id: String(data.project_id || projectId),
    quota: data.quota as WorkspaceQuotaStatus,
  };
}

export async function fetchProjectRevisions(projectId: string): Promise<ProjectRevisionSummary[]> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/revisions`, {
    method: 'GET',
    headers: withEnterpriseAuthHeaders(),
  });
  if (!res.ok) {
    throw await parseErrorResponse(res, 'تعذر جلب سجل المراجعات من الخادم');
  }
  const data = await res.json();
  return Array.isArray(data.revisions) ? (data.revisions as ProjectRevisionSummary[]) : [];
}

export async function restoreProjectRevision(
  projectId: string,
  revisionId: string,
): Promise<ServerSaveProjectResponse> {
  const res = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/revisions/${encodeURIComponent(revisionId)}/restore`,
    {
      method: 'POST',
      headers: withEnterpriseAuthHeaders(),
    },
  );
  if (!res.ok) {
    throw await parseErrorResponse(res, 'تعذر استعادة المراجعة المحددة');
  }
  const data = await res.json();
  return {
    project: data.project as ThesisProject,
    revision: data.revision as ProjectRevisionSummary,
    quota: data.quota as WorkspaceQuotaStatus,
  };
}

export async function downloadProjectBundle(projectId: string, title?: string): Promise<string> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/bundle`, {
    method: 'GET',
    headers: withEnterpriseAuthHeaders(),
  });
  if (!res.ok) {
    throw await parseErrorResponse(res, 'تعذر تصدير حزمة المشروع (.naseer.zip)');
  }
  const blob = await res.blob();
  const disposition = res.headers.get('content-disposition') || '';
  const nameMatch = disposition.match(/filename="?([^";]+)"?/i);
  const safeFallback =
    (title || projectId)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 64) || 'project';
  const downloadName = nameMatch?.[1] || `${safeFallback}.naseer.zip`;

  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = downloadName;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return downloadName;
}

export async function importProjectBundle(file: File): Promise<ServerImportBundleResponse> {
  const form = new FormData();
  form.append('file', file, file.name);
  const res = await fetch('/api/projects/import-bundle', {
    method: 'POST',
    headers: withEnterpriseAuthHeaders(),
    body: form,
  });
  if (!res.ok) {
    throw await parseErrorResponse(res, 'فشل استيراد حزمة المشروع (.naseer.zip)');
  }
  const data = await res.json();
  return {
    project: data.project as ThesisProject,
    revision: data.revision as ProjectRevisionSummary,
    quota: data.quota as WorkspaceQuotaStatus,
    manifest_verified: Boolean(data.manifest_verified),
    imported_filename: String(data.imported_filename || file.name),
  };
}

export async function fetchProjectCollaborators(
  projectId: string,
): Promise<ProjectCollaboratorsResponse> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/collaborators`, {
    method: 'GET',
    headers: withEnterpriseAuthHeaders(),
  });
  if (!res.ok) {
    throw await parseErrorResponse(res, 'تعذر جلب قائمة المتعاونين لهذا المشروع');
  }
  const data = await res.json();
  return {
    project_id: String(data.project_id || projectId),
    owner_email: String(data.owner_email || ''),
    caller_role: (data.caller_role || 'viewer') as ProjectAccessRole,
    can_manage: Boolean(data.can_manage),
    collaborators: Array.isArray(data.collaborators) ? (data.collaborators as ProjectCollaborator[]) : [],
  };
}

export async function inviteProjectCollaborator(
  projectId: string,
  email: string,
  role: ProjectCollaboratorRole,
): Promise<ProjectCollaboratorsResponse> {
  const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/collaborators`, {
    method: 'POST',
    headers: withEnterpriseAuthHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ email: email.trim(), role }),
  });
  if (!res.ok) {
    throw await parseErrorResponse(res, 'تعذر دعوة المتعاون أو تحديث صلاحياته');
  }
  const data = await res.json();
  return {
    project_id: String(data.project_id || projectId),
    owner_email: String(data.owner_email || ''),
    caller_role: (data.caller_role || 'owner') as ProjectAccessRole,
    can_manage: Boolean(data.can_manage),
    collaborators: Array.isArray(data.collaborators) ? (data.collaborators as ProjectCollaborator[]) : [],
  };
}

export async function removeProjectCollaborator(
  projectId: string,
  collaboratorEmail: string,
): Promise<ProjectCollaboratorsResponse> {
  const res = await fetch(
    `/api/projects/${encodeURIComponent(projectId)}/collaborators/${encodeURIComponent(collaboratorEmail.trim())}`,
    {
      method: 'DELETE',
      headers: withEnterpriseAuthHeaders(),
    },
  );
  if (!res.ok) {
    throw await parseErrorResponse(res, 'تعذر إزالة المتعاون من المشروع');
  }
  const data = await res.json();
  return {
    project_id: String(data.project_id || projectId),
    owner_email: String(data.owner_email || ''),
    caller_role: (data.caller_role || 'owner') as ProjectAccessRole,
    can_manage: Boolean(data.can_manage),
    collaborators: Array.isArray(data.collaborators) ? (data.collaborators as ProjectCollaborator[]) : [],
  };
}
