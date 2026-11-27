export type Engine = 'unknown' | 'authorization_required' | 'authorizing' | 'ready';
export type TurnStatus = 'queued' | 'running' | 'waiting' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'stopped';
export type FailureCode = 'authorization' | 'region' | 'quota' | 'model' | 'timeout' | 'connection' | 'upstream' | 'no_response' | 'response_limit' | 'interrupted';
export type ConversationTest = { ok: boolean; model: string | null; code: FailureCode | null; message: string; checkedAt: number };

export type Project = { id: string; name: string; archived?: number; model?: string | null };
export type Chat = { id: string; title: string; updated: number; archived?: number };
export type FileItem = { name: string; size: number };
export type Turn = {
  id: string;
  prompt: string;
  reply: string;
  status: TurnStatus;
  details: string | null;
  created: number;
  model?: string | null;
  needs_review?: number;
  attachments?: string[];
  failure_code?: FailureCode | null;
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
  reviewCount?: number;
  focusedTurn?: string | null;
  conversationChecking?: boolean;
};
export type Scope = { projectId: string | null; chatId: string | null; turnId?: string | null };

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

export function getSnapshot({ projectId, chatId, turnId }: Scope, signal?: AbortSignal) {
  const search = new URLSearchParams();
  if (projectId) search.set('project', projectId);
  if (chatId) search.set('chat', chatId);
  if (turnId) search.set('turn', turnId);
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


export function get<T>(route: string, params?: Record<string, string>) {
  return request<T>(params ? route + '?' + new URLSearchParams(params) : route);
}

export type Task = {
  cursor: number; id: string; chat_id: string; chat_title: string; title: string;
  status: TurnStatus; details: string | null; created: number; started: number | null;
  finished: number | null; results: string[]; model: string | null; needs_review: number;
};

export type Match = { chat_id: string; title: string; turn_id: string | null; prompt: string | null; excerpt: string };
export type Model = { id: string; name: string; group: string; groupName: string; effort: string | null };
export type Catalog = { models: Model[]; default: string | null };
export type QuotaWindow = { remaining: number; reset: string | null };
export type Usage = {
  credits: string | null; creditMessage?: string | null;
  quota: { name: string; weekly: QuotaWindow | null; fiveHour: QuotaWindow | null }[];
  checkedAt: number; stale: boolean; unavailable?: string;
};

export function previewHref(project: string, kind: 'inbox' | 'outbox', name: string) {
  return prefix + 'preview?' + new URLSearchParams({ project, kind, name });
}

export function canPreview(name: string) {
  return /\.(txt|md|log|json|csv|yaml|yml|pdf|png|jpe?g|gif|webp)$/i.test(name);
}

export function exportHref(chat: string) {
  return prefix + 'export?' + new URLSearchParams({ chat });
}
