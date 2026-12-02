export type Engine = 'unknown' | 'authorization_required' | 'authorizing' | 'ready';
export type TurnStatus = 'queued' | 'running' | 'waiting' | 'cancelling' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'stopped';
export type FailureCode = 'authorization' | 'region' | 'quota' | 'model' | 'timeout' | 'connection' | 'upstream' | 'no_response' | 'response_limit' | 'interrupted';
export type ConversationTest = { ok: boolean; model: string | null; code: FailureCode | null; message: string; checkedAt: number };
export type CliJob = { state: 'idle' | 'running' | 'succeeded' | 'failed'; message?: string | null };
export type CliVersion = {
  installedVersion: string | null; latestVersion: string | null; job: CliJob;
  enabled: boolean; updateAvailable: boolean; error: string | null;
};

export type Project = { id: string; name: string; archived?: number; model?: string | null };
export type Chat = { id: string; title: string; updated: number; archived?: number };
export type FileItem = { name: string; size: number };
export type PendingUpload = { id: string; name: string; size: number; received: number; complete: boolean };
export type UploadProgress = { name: string; received: number; size: number; preparing?: boolean };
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
  uploads?: PendingUpload[];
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

export async function getSnapshotConditional(
  { projectId, chatId, turnId }: Scope,
  etag?: string | null,
  signal?: AbortSignal,
): Promise<{ snapshot: Snapshot | null; etag: string | null; notModified: boolean }> {
  const search = new URLSearchParams();
  if (projectId) search.set('project', projectId);
  if (chatId) search.set('chat', chatId);
  if (turnId) search.set('turn', turnId);
  const headers: Record<string, string> = {};
  if (etag) headers['If-None-Match'] = etag;
  const response = await fetch(prefix + 'state?' + search, {
    credentials: 'same-origin',
    cache: 'no-store',
    headers,
    signal,
  });
  const nextEtag = response.headers.get('etag');
  if (response.status === 304) {
    return { snapshot: null, etag: nextEtag ?? etag ?? null, notModified: true };
  }
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const detail = payload && typeof payload === 'object' && 'error' in payload && typeof payload.error === 'string' ? payload.error : '';
    const message = response.status === 401 ? '请先登录掌心助理。' : detail || '服务暂不可用，请稍后重试。';
    throw new WorkspaceError(message, response.status);
  }
  return { snapshot: payload as Snapshot, etag: nextEtag, notModified: false };
}

export function post<T = { ok: boolean }>(path: string, body: unknown) {
  return request<T>(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

export function getCliVersion(refresh = false, signal?: AbortSignal) {
  return request<CliVersion>(refresh ? 'cli/version?refresh=1' : 'cli/version', { signal });
}

function fileUrl(project: string, name: string) {
  return new URLSearchParams({ project, name });
}

export const MAX_UPLOAD_BYTES = 95 * 1024 ** 2;
const PART_BYTES = 8 * 1024 ** 2;
const DIRECT_UPLOAD_BYTES = 20 * 1024 ** 2;

export async function upload(project: string, file: File, options: {
  signal: AbortSignal; resumeId?: string; onProgress: (progress: UploadProgress) => void;
}) {
  const { signal, resumeId, onProgress } = options;
  if (file.size > MAX_UPLOAD_BYTES || file.size === 0) throw new Error('请选择非空文件，单个文件最多 95 MiB。');
  const progress = (received: number, preparing = false) => onProgress({ name: file.name, size: file.size, received, preparing });
  const binary = { 'Content-Type': 'application/octet-stream' };
  try {
    if (!resumeId && file.size <= DIRECT_UPLOAD_BYTES) {
      progress(0);
      const added = await request<FileItem>('upload?' + fileUrl(project, file.name), { method: 'POST', headers: binary, body: file, signal });
      progress(file.size);
      return added;
    }
    progress(0, true);
    const hashes: string[] = [];
    for (let offset = 0; offset < file.size; offset += PART_BYTES) {
      if (signal.aborted) throw new DOMException('Upload paused', 'AbortError');
      const bytes = await file.slice(offset, offset + PART_BYTES).arrayBuffer();
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      hashes.push(Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join(''));
    }
    const open = () => request<PendingUpload>('uploads/open', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project, name: file.name, size: file.size, hashes, resumeId }), signal });
    let session = await open();
    progress(session.received);
    let reconnected = false;
    while (session.received < file.size) {
      const offset = session.received;
      try {
        const next = await request<PendingUpload>('uploads/chunk?' + new URLSearchParams({ project, id: session.id }), {
          method: 'POST', headers: { ...binary, 'X-Upload-Offset': String(offset) },
          body: file.slice(offset, offset + PART_BYTES), signal,
        });
        if (next.received <= offset || next.received > file.size) throw new Error('分片进度未更新，请继续上传。');
        session = next;
      } catch (error) {
        if (signal.aborted || reconnected || (error instanceof WorkspaceError && error.status < 500 && error.status !== 409)) throw error;
        reconnected = true;
        session = await open();
      }
      progress(session.received);
    }
    if (session.complete) return { name: session.name, size: session.size };
    return request<FileItem>('uploads/complete', { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ project, id: session.id }), signal });
  } catch (error) {
    if (signal.aborted || error instanceof WorkspaceError) throw error;
    if (error instanceof TypeError) throw new Error(file.size > DIRECT_UPLOAD_BYTES || resumeId ?
      '连接中断。恢复后可在附件面板继续上传。' : '连接中断，请重新上传附件。');
    throw error;
  }
}

export function downloadHref(project: string, name: string) {
  return prefix + 'download?' + fileUrl(project, name);
}


export function get<T>(route: string, params?: Record<string, string>, signal?: AbortSignal) {
  return request<T>(params ? route + '?' + new URLSearchParams(params) : route, { signal });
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
