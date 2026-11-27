export type Engine = 'unknown' | 'authorization_required' | 'authorizing' | 'ready';
export type TurnStatus = 'queued' | 'running' | 'waiting' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'stopped';

export type Project = { id: string; name: string };
export type Chat = { id: string; title: string; updated: number };
export type FileItem = { name: string; size: number };
export type Turn = {
  id: string;
  prompt: string;
  reply: string;
  status: TurnStatus;
  details: string | null;
  created: number;
};
export type Approval = {
  id: string;
  title: string;
  options: Array<{ id: string; kind: 'allow_once' | 'reject_once' }>;
};
export type Snapshot = {
  projects: Project[];
  projectId: string | null;
  chats: Chat[];
  chatId: string | null;
  turns: Turn[];
  inbox: FileItem[];
  outbox: FileItem[];
  active: { id: string; chat: string } | null;
  permission: Approval | null;
  queued: number;
  engine: Engine;
};
export type Scope = { projectId: string | null; chatId: string | null };

const prefix = '/api/antigravity/';

export class WorkspaceError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(prefix + path, { ...init, credentials: 'same-origin', cache: 'no-store' });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string' ? payload.error : '';
    const message = response.status === 401 ? '请先登录掌心助理。' : detail || '服务暂不可用，请稍后重试。';
    throw new WorkspaceError(message, response.status);
  }
  return payload as T;
}

export function getSnapshot({ projectId, chatId }: Scope, signal?: AbortSignal) {
  const search = new URLSearchParams();
  if (projectId) search.set('project', projectId);
  if (chatId) search.set('chat', chatId);
  return request<Snapshot>('state?' + search, { signal });
}

export function post<T = { ok: boolean }>(path: string, body: unknown) {
  return request<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function fileUrl(project: string, name: string) {
  return new URLSearchParams({ project, name });
}

export function upload(project: string, file: File) {
  return request<FileItem>('upload?' + fileUrl(project, file.name), {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: file,
  });
}

export function downloadHref(project: string, name: string) {
  return prefix + 'download?' + fileUrl(project, name);
}
