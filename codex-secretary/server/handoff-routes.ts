import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, readdir, rename, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ProjectStore } from './project-store.js';

type Engine = 'palm' | 'antigravity';
type Entry = { hash: string; size: number; executable: boolean };
type Choice = { path: string; operation: 'add' | 'update' | 'delete' };
type Manifest = { files: Record<string, Entry>; git: { head: string; shallow: string[] } | null; size: number; version: string; omitted: string[];
  dirty?: Choice[]; overlay?: string[]; bundleSize?: number };
type Snapshot = { name: string; manifest: Manifest; recent: string[] };
type Package = { manifest: Manifest; files: Record<string, string>; bundle: unknown };
type ProjectRef = { engine: Engine; id: string; name: string };
type ReviewTask = { id: string; title: string; outputs: string[]; verification?: { status: string; passed: number; failed: number } };
type ReviewReport = { outcome: 'passed' | 'findings' | 'blocked'; text: string; submitted: number };
type Operation = 'add' | 'update' | 'delete' | 'conflict';
type Change = { path: string; operation: Operation; size?: number };
type Review = { targetVersion: string | null; changes: Change[]; gitChange: boolean; gitConflict: boolean;
  agreed?: string[]; agreedGit?: boolean };
type Phase = 'draft' | 'pending' | 'applying' | 'accepted' | 'cancelled' | 'restored';
type Handoff = {
  id: string; state: Phase; created: number; source: ProjectRef; target: ProjectRef;
  existing: boolean; base: Manifest | null; incoming: Manifest; notes: string; recent: string[];
  applied?: Review; accepted?: number; chat?: string; selection?: string[]; shared?: Manifest; recovery?: boolean;
  task?: ReviewTask; report?: ReviewReport; excluded?: string[];
};
type Body = Record<string, unknown>;
type RequireOwner = (request: FastifyRequest, reply: FastifyReply) => boolean;
type AttentionTask = ReturnType<ProjectStore['tasksNeedingAttention']>[number];
export type AttentionItem = {
  engine: Engine; kind: 'handoff' | 'review' | 'failed'; id: string;
  projectId: string; projectName: string; title: string; updated: number;
  chatId?: string; details?: string; handoffTab?: 'inbox' | 'history';
};

const ENGINE = z.enum(['palm', 'antigravity']);
const ID = z.string().uuid();
const PROJECT = /^[a-z0-9][a-z0-9-]{0,63}$/;
const TASK = z.string().min(1).max(128).regex(/^[a-zA-Z0-9:_-]+$/);
const PATHS = z.array(z.string().min(3).max(768)).max(500).transform((files) => [...new Set(files)].sort());
const EXCLUSIONS = z.array(z.string().min(3).max(768)).max(1200).transform((files) => [...new Set(files)].sort());
const WIRE = 46 * 1024 * 1024;

class HandoffIssue extends Error {
  constructor(message: string, readonly status = 409) { super(message); }
}

export class ProjectWrites {
  private readonly reserved = new Set<string>();
  private readonly active = new Map<string, number>();
  private readonly requests = new WeakMap<FastifyRequest, () => void>();

  assertAvailable(project: string) {
    if (this.reserved.has(project)) throw new HandoffIssue('项目正在接替，请稍后重试');
  }

  track(request: FastifyRequest, project: string) {
    this.assertAvailable(project);
    this.active.set(project, (this.active.get(project) ?? 0) + 1);
    this.requests.set(request, () => {
      const remaining = (this.active.get(project) ?? 1) - 1;
      if (remaining) this.active.set(project, remaining);
      else this.active.delete(project);
    });
  }

  finish(request: FastifyRequest) {
    this.requests.get(request)?.();
    this.requests.delete(request);
  }

  async reserve<T>(project: string, available: () => boolean, action: () => Promise<T>): Promise<T> {
    this.assertAvailable(project);
    if (this.active.has(project) || !available()) throw new HandoffIssue('项目有执行中、待核对的任务或文件操作，请等它结束');
    this.reserved.add(project);
    try { return await action(); }
    finally { this.reserved.delete(project); }
  }

  isReserved(project: string) { return this.reserved.has(project); }
}

function local<T>(helper: string, body: Body): Promise<T> {
  return new Promise((resolve, reject) => {
    const proc = execFile('/usr/bin/python3', [helper], { timeout: 87_000, maxBuffer: WIRE, encoding: 'utf8' },
      (error, stdout) => {
        if (error) return reject(new HandoffIssue('项目文件服务未确认结果，请稍后检查交接记录', 503));
        try {
          const result = JSON.parse(stdout);
          if (typeof result.error === 'string') return reject(new HandoffIssue(result.error));
          resolve(result as T);
        } catch { reject(new HandoffIssue('项目文件服务响应无效', 503)); }
      });
    proc.stdin?.once('error', () => undefined);
    proc.stdin?.end(JSON.stringify(body));
  });
}

function antigravity<T>(socketPath: string, body: Body, timeout = 88_000): Promise<T> {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body));
    const connection = httpRequest({ socketPath, path: '/handoff', method: 'POST', timeout,
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length } }, (response) => {
      let total = 0;
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => {
        total += chunk.length;
        if (total > WIRE) connection.destroy(new Error('handoff response too large'));
        else chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          const value = JSON.parse(Buffer.concat(chunks).toString());
          if (response.statusCode !== 200) return reject(new HandoffIssue(
            typeof value.error === 'string' ? value.error : 'Antigravity 暂时无法接替', response.statusCode ?? 503,
          ));
          resolve(value as T);
        } catch { reject(new HandoffIssue('Antigravity 接替服务响应无效', 503)); }
      });
      response.on('error', () => reject(new HandoffIssue('Antigravity 接替连接中断', 503)));
    });
    connection.on('timeout', () => connection.destroy(new Error('handoff timeout')));
    connection.on('error', () => reject(new HandoffIssue('Antigravity 接替服务暂时不可用', 503)));
    connection.end(payload);
  });
}

function equal(first: Entry | undefined, second: Entry | undefined) {
  return first?.hash === second?.hash && first?.executable === second?.executable;
}

export function compareHandoff(base: Manifest | null, incoming: Manifest, current: Manifest | null, excluded: string[] = []): Review {
  const changes: Change[] = [];
  const before = base?.files ?? {};
  const after = incoming.files;
  const destination = current?.files ?? {};
  const names = new Set([...Object.keys(before), ...Object.keys(after)]);
  const finalPaths = new Set(Object.keys(destination));
  const agreed = [];
  for (const name of [...names].sort()) {
    if (excluded.some((entry) => name === entry || name.startsWith(entry + '/'))) continue;
    const from = before[name], to = after[name], atTarget = destination[name];
    if (equal(from, to)) continue;
    if (equal(to, atTarget)) {
      if (current) agreed.push(name);
      continue;
    }
    const conflict = !equal(from, atTarget);
    changes.push({ path: name, operation: conflict ? 'conflict' : !to ? 'delete' : atTarget ? 'update' : 'add', size: to?.size });
    if (!conflict) {
      if (to) finalPaths.add(name);
      else finalPaths.delete(name);
    }
  }
  for (const item of changes) {
    if (item.operation === 'delete' || item.operation === 'conflict') continue;
    const parts = item.path.split('/');
    if (parts.some((_, index) => index > 1 && finalPaths.has(parts.slice(0, index).join('/'))) ||
        [...finalPaths].some((name) => name.startsWith(item.path + '/'))) item.operation = 'conflict';
  }
  const oldHead = base?.git?.head ?? null;
  const newHead = incoming.git?.head ?? null;
  const currentHead = current?.git?.head ?? null;
  const gitChange = newHead !== oldHead && newHead !== currentHead;
  const gitConflict = Boolean(current && (Boolean(current.git) !== Boolean(incoming.git) ||
    (gitChange && oldHead !== currentHead)));
  return { targetVersion: current?.version ?? null, changes, gitChange, gitConflict, agreed,
    agreedGit: Boolean(current && newHead === currentHead) };
}

function visible(record: Handoff) {
  const { incoming, source, target, ...fields } = record;
  return { id: fields.id, state: fields.state, created: fields.created, notes: fields.notes, recent: fields.recent,
    source, target, existing: record.existing, size: incoming.size + (incoming.bundleSize ?? 0), git: incoming.git?.head ?? null,
    bundleSize: incoming.bundleSize, fileCount: Object.keys(incoming.files).length, excluded: record.excluded,
    omitted: incoming.omitted, chat: fields.chat, recovery: record.recovery === true, selectable: record.existing,
    version: incoming.version, task: record.task, report: record.report };
}

function sharedAfter(record: Handoff, plan: Review): Manifest {
  if (!record.base) return record.incoming;
  const files = { ...record.base.files };
  for (const path of [...plan.changes.map((entry) => entry.path), ...(plan.agreed ?? [])]) {
    if (record.incoming.files[path]) files[path] = record.incoming.files[path];
    else delete files[path];
  }
  const git = plan.gitChange || plan.agreedGit ? record.incoming.git : record.base.git;
  const { incoming } = record;
  return { ...incoming, files, git, version: createHash('sha256').update(JSON.stringify({ files, git })).digest('hex') };
}

function relation(record: Handoff, engine: Engine, project: string) {
  if (record.task) return undefined;
  return record.source.engine === engine && record.source.id === project ? record.target
    : record.target.engine === engine && record.target.id === project ? record.source : undefined;
}

export function registerHandoffRoutes(app: FastifyInstance, options: {
  workspace: string; helper: string; socket: string; projects: ProjectStore; requireOwner: RequireOwner;
  writes: ProjectWrites; codexIdle: (project: string) => boolean;
}) {
  const { workspace, projects, helper, socket, requireOwner, writes, codexIdle } = options;
  const ledger = path.join(workspace, '.palm', 'handoffs');
  let chain = Promise.resolve<void>(undefined);
  let waiting = 0;

  function serial<T>(work: () => Promise<T>): Promise<T> {
    if (waiting >= 8) throw new HandoffIssue('接替操作正在处理，请稍后刷新', 429);
    waiting++;
    const result = chain.then(work).finally(() => { waiting--; });
    chain = result.then(() => undefined, () => undefined);
    return result;
  }
  function ledgerFile(id: string, type = 'json') { return path.join(ledger, `${ID.parse(id)}.${type}`); }

  async function save(id: string, type: string, value: unknown) {
    await mkdir(ledger, { recursive: true, mode: 0o700 });
    const location = ledgerFile(id, type);
    const temporary = path.join(ledger, randomUUID() + '.tmp');
    try {
      const file = await open(temporary, 'wx', 0o600);
      try { await file.writeFile(JSON.stringify(value)); await file.sync(); }
      finally { await file.close(); }
      await rename(temporary, location);
      const dir = await open(ledger, 'r');
      try { await dir.sync(); }
      finally { await dir.close(); }
    } finally { await rm(temporary, { force: true }); }
  }
  async function read<T>(id: string, type = 'json'): Promise<T> {
    const raw = await readFile(ledgerFile(id, type), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new HandoffIssue('接替记录不存在或已结束', 404);
      throw error;
    });
    return JSON.parse(raw) as T;
  }
  async function all(): Promise<Handoff[]> {
    const names = await readdir(ledger).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    const items = await Promise.all(names.filter((name) => name.endsWith('.json') && ID.safeParse(name.slice(0, -5)).success)
      .map((name) => read<Handoff>(name.slice(0, -5))));
    return items.sort((a, b) => b.created - a.created);
  }
  function setState(record: Handoff, state: Phase) {
    record.state = state;
    return save(record.id, 'json', record);
  }
  function palmRef(id: string) {
    let target;
    try { target = projects.getProject(id); }
    catch { throw new HandoffIssue('掌心助理项目不存在', 404); }
    if (target.archivedAt) throw new HandoffIssue('请先恢复归档项目再接替');
    return { name: target.name, root: projects.projectRoot(id), workdir: target.workdir };
  }
  function palmRecent(project: string) {
    return projects.listTasks(project).slice(0, 4).map((task) => task.title.slice(0, 140));
  }
  async function sourceTask(engine: Engine, project: string, id: string): Promise<ReviewTask> {
    if (engine === 'antigravity') return antigravity<ReviewTask>(socket, { action: 'review-task', project, task: id });
    palmRef(project);
    const task = projects.listTasks(project).find((item) => item.taskId === id);
    if (!task || task.status !== 'completed' || task.submissionPending) throw new HandoffIssue('只能从已完成的任务发起复核');
    const result = task.developmentResult?.verification;
    return { id, title: task.title.slice(0, 240), outputs: task.outputPaths.slice(0, 20),
      verification: result && { status: result.status, passed: result.commands.filter((command) => command.status === 'passed').length,
        failed: result.commands.filter((command) => command.status === 'failed').length } };
  }
  async function snapshot(ref: Pick<ProjectRef, 'engine' | 'id'>, selection?: 'all' | 'choices' | string[],
    options?: { excluded?: string[]; target?: boolean }): Promise<Snapshot> {
    if (ref.engine === 'antigravity') {
      const value = await antigravity<Snapshot>(socket, { action: 'snapshot', project: ref.id, selection, ...options });
      return { ...value, recent: value.recent ?? [] };
    }
    return writes.reserve(ref.id, () => codexIdle(ref.id), async () => {
      const target = palmRef(ref.id);
      const manifest = await local<Manifest>(helper, { action: 'snapshot', ...target, selection, ...options });
      return { name: target.name, manifest, recent: palmRecent(ref.id) };
    });
  }
  async function pack(ref: ProjectRef, selection?: string[], excluded?: string[]) {
    if (ref.engine === 'antigravity') return antigravity<Package>(socket, { action: 'snapshot', project: ref.id, data: true, selection, excluded });
    return writes.reserve(ref.id, () => codexIdle(ref.id), async () =>
      local<Package>(helper, { action: 'snapshot', ...palmRef(ref.id), data: true, selection, excluded }));
  }
  async function review(record: Handoff) {
    const target = record.existing
      ? (await snapshot(record.target, record.selection ? 'all' : undefined, { target: Boolean(record.excluded) })).manifest : null;
    const plan = compareHandoff(record.base, record.incoming, target,
      record.excluded ? [...record.excluded, ...record.incoming.omitted] : []);
    if (!record.selection) return plan;
    if (target && target.git?.head !== record.incoming.git?.head) plan.gitConflict = true;
    if (target) {
      const selected = new Set(record.selection);
      plan.changes = plan.changes.filter(({ path }) => !path.startsWith('work/') || selected.has(path) || !target.git);
      plan.agreed = plan.agreed?.filter((path) => !path.startsWith('work/') || selected.has(path) || !target.git);
      for (const item of plan.changes) if (target.omitted.includes(item.path)) item.operation = 'conflict';
    } else {
      for (const path of record.incoming.overlay ?? []) {
        if (!Object.hasOwn(record.incoming.files, path)) plan.changes.push({ path, operation: 'delete' });
      }
    }
    return plan;
  }
  async function apply(record: Handoff, plan: Review, data: Package) {
    const payload = { action: 'install', id: record.id, name: record.target.name, package: data,
      targetVersion: plan.targetVersion, gitChange: plan.gitChange, selective: Boolean(record.selection), preflight: Boolean(record.excluded),
      changes: plan.changes.map((entry) => entry.path), reviewCopy: Boolean(record.task) };
    if (record.target.engine === 'antigravity') {
      return antigravity<{ chat: string }>(socket, { ...payload, project: record.target.id });
    }
    return writes.reserve(record.target.id, () => !record.existing || codexIdle(record.target.id), async () => {
      const repository = Boolean(data.manifest.git);
      const target = record.existing ? palmRef(record.target.id) : {
        root: path.join(workspace, 'projects', record.target.id), workdir: repository ? 'repository' : undefined,
      };
      await local(helper, { ...payload, ...target });
      if (!record.existing) await projects.registerHandoffProject(record.target.id, record.target.name, repository);
      return { chat: undefined };
    });
  }
  function get(endpoint: string, operation: (request: FastifyRequest) => Promise<unknown>) {
    app.get(endpoint, async (request, reply) => run(request, reply, operation));
  }
  function post(endpoint: string, operation: (request: FastifyRequest) => Promise<unknown>) {
    app.post(endpoint, async (request, reply) => run(request, reply, operation));
  }
  async function run(request: FastifyRequest, reply: FastifyReply, operation: (request: FastifyRequest) => Promise<unknown>) {
    if (!requireOwner(request, reply)) return;
    reply.header('Cache-Control', 'no-store');
    try { return await operation(request); }
    catch (error) {
      if (error instanceof HandoffIssue) return reply.code(error.status).send({ error: error.message });
      if (error instanceof z.ZodError) return reply.code(400).send({ error: '接替请求参数无效' });
      request.log.error({ errorType: error instanceof Error ? error.name : typeof error }, '接替操作未完成');
      return reply.code(503).send({ error: '接替暂时未完成，请刷新接替记录后重试' });
    }
  }
  function id(request: FastifyRequest) { return ID.parse((request.params as { id?: string }).id); }

  get('/api/attention', async (request) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(30).max(1000).default(60) }).parse(request.query);
    const [handoffs, companion] = await Promise.allSettled([
      all(),
      antigravity<{ tasks: AttentionTask[] }>(socket, { action: 'attention' }, 3500),
    ]);
    const items: AttentionItem[] = projects.tasksNeedingAttention().map((task) => ({ ...task, engine: 'palm' }));
    const unavailable = [];
    if (companion.status === 'fulfilled') items.push(...companion.value.tasks.map((task): AttentionItem => ({ ...task, engine: 'antigravity' })));
    else unavailable.push('antigravity');
    if (handoffs.status === 'fulfilled') {
      for (const record of handoffs.value) {
        const reportPending = record.state === 'accepted' && record.task && !record.report;
        if (record.state !== 'pending' && !reportPending) continue;
        items.push({
          engine: record.target.engine, kind: reportPending ? 'review' : 'handoff', id: record.id,
          projectId: record.target.id, projectName: record.existing ? record.target.name : record.source.name,
          title: record.task?.title ?? record.source.name, updated: (record.accepted ?? record.created),
          handoffTab: reportPending ? 'history' : 'inbox',
          details: reportPending ? '复核副本已接收，待提交报告。' : record.task ? '收到手动复核请求。' : undefined,
        });
      }
    } else unavailable.push('handoffs');
    const order = { handoff: 0, review: 1, failed: 2 };
    items.sort((a, b) => order[a.kind] - order[b.kind] || b.updated - a.updated);
    return { items: items.slice(0, limit), more: items.length > limit, unavailable };
  });
  post('/api/attention/dismiss', async (request) => {
    const { engine, project, task } = z.object({ engine: ENGINE, project: z.string().regex(PROJECT), task: TASK }).parse(request.body);
    const ok = engine === 'palm' ? await projects.dismissFailedTask(project, task) :
      (await antigravity<{ ok: boolean }>(socket, { action: 'dismiss-failed', project, task }, 3500)).ok;
    if (!ok) throw new HandoffIssue('任务状态已变化，请刷新待处理列表', 409);
    return { ok };
  });
  get('/api/handoffs', async (request) => {
    const query = z.object({ engine: ENGINE, project: z.string().regex(PROJECT).optional(), task: TASK.optional() }).parse(request.query);
    const { engine } = query;
    return { items: (await all()).filter((record) => record.state !== 'draft' &&
      (query.task ? record.task?.id === query.task && record.source.engine === engine && record.source.id === query.project
        : record.source.engine === engine || record.target.engine === engine)).slice(0, 40).map(visible) };
  });
  post('/api/handoffs/choices', async (request) => serial(async () => {
    const { engine, project } = z.object({ engine: ENGINE, project: z.string().regex(PROJECT) }).parse(request.body);
    const { manifest } = await snapshot({ engine, id: project }, 'choices');
    return { git: manifest.git?.head ?? null, files: manifest.dirty ?? [], omitted: manifest.omitted };
  }));
  post('/api/handoffs/inventory', async (request) => serial(async () => {
    const { engine, project } = z.object({ engine: ENGINE, project: z.string().regex(PROJECT) }).parse(request.body);
    if (engine === 'antigravity') return antigravity(socket, { action: 'inventory', project });
    return writes.reserve(project, () => codexIdle(project), async () =>
      local(helper, { action: 'inventory', ...palmRef(project) }));
  }));
  post('/api/handoffs/preview', async (request) => serial(async () => {
    const body = z.object({ engine: ENGINE, project: z.string().regex(PROJECT), notes: z.string().trim().min(1).max(3000),
      selection: PATHS.optional(), excluded: EXCLUSIONS.optional(), task: TASK.optional() }).parse(request.body);
    if (body.selection?.some((name) => !name.startsWith('work/'))) throw new HandoffIssue('只可选择 Git 工作区文件', 400);
    const items = await all();
    if (items.some((record) => record.task && record.state === 'accepted' &&
        record.target.engine === body.engine && record.target.id === body.project)) {
      throw new HandoffIssue('复核副本请通过复核记录提交报告');
    }
    const task = body.task ? await sourceTask(body.engine, body.project, body.task) : undefined;
    const from = await snapshot({ engine: body.engine, id: body.project }, body.selection, { excluded: body.excluded });
    if (task && body.excluded) task.outputs = task.outputs.filter((name) => Object.hasOwn(from.manifest.files, name));
    const last = task ? undefined : items.filter((record) => record.state === 'accepted' && relation(record, body.engine, body.project))
      .sort((a, b) => (b.accepted ?? 0) - (a.accepted ?? 0))[0];
    const related = last && relation(last, body.engine, body.project);
    const base = last?.shared ?? last?.incoming;
    const other: Engine = body.engine === 'palm' ? 'antigravity' : 'palm';
    const busy = !task && items.find((record) => ['pending', 'applying'].includes(record.state) && relation(record, body.engine, body.project));
    if (busy) throw new HandoffIssue('这个项目已有待接手的交接，请先完成或撤回');
    const existing = items.find((record) => record.state === 'draft' && record.source.engine === body.engine &&
      record.source.id === body.project && record.incoming.version === from.manifest.version && record.notes === body.notes &&
      JSON.stringify(record.excluded) === JSON.stringify(body.excluded) &&
      record.task?.id === task?.id && record.target.id === (related?.id ?? record.target.id) && record.base?.version === base?.version);
    const newId = randomUUID();
    const record: Handoff = existing ?? {
      id: newId, state: 'draft', created: Date.now(),
      source: { engine: body.engine, id: body.project, name: from.name },
      target: related ?? { engine: other, id: other === 'palm' ? `p-${newId}` : newId.replaceAll('-', ''),
        name: task ? `复核 · ${from.name}`.slice(0, 50) : from.name },
      existing: Boolean(related), base: base ?? null, incoming: from.manifest, notes: body.notes, recent: from.recent,
      selection: body.selection, task, excluded: body.excluded,
    };
    const plan = await review(record);
    if (!existing) await save(record.id, 'json', record);
    return { record: visible(record), review: plan };
  }));
  post('/api/handoffs/:id/send', async (request) => serial(async () => {
    const record = await read<Handoff>(id(request));
    if (record.state === 'pending') return { record: visible(record) };
    if (record.state !== 'draft') throw new HandoffIssue('这份交接已经处理');
    const items = await all();
    if (record.task && items.some((item) => item.id !== record.id && item.task?.id === record.task?.id &&
        item.source.engine === record.source.engine && item.source.id === record.source.id &&
        ['pending', 'applying'].includes(item.state))) throw new HandoffIssue('这个任务已有待接收的复核');
    if (items.filter((item) => item.state === 'pending' || item.state === 'applying').length >= 10) {
      throw new HandoffIssue('已有 10 份待处理交接，请先完成或撤回旧交接');
    }
    if (!record.task && items.some((item) => (item.state === 'pending' || item.state === 'applying') &&
        relation(item, record.source.engine, record.source.id))) throw new HandoffIssue('这个项目已有待接手的交接');
    if (!record.task && items.some((item) => item.state === 'accepted' && (item.accepted ?? 0) >= record.created &&
        relation(item, record.source.engine, record.source.id))) throw new HandoffIssue('项目交接记录已更新，请重新预览');
    const payload = await pack(record.source, record.selection, record.excluded);
    if (payload.manifest.version !== record.incoming.version || payload.manifest.bundleSize !== record.incoming.bundleSize)
      throw new HandoffIssue('源项目内容已变化，请重新预览');
    await save(record.id, 'payload', payload);
    await setState(record, 'pending');
    return { record: visible(record) };
  }));
  get('/api/handoffs/:id', async (request) => {
    const record = await read<Handoff>(id(request));
    if (record.state === 'pending') {
      try { return { record: visible(record), review: await review(record) }; }
      catch (error) {
        if (error instanceof HandoffIssue) return { record: visible(record), review: null, reviewError: error.message };
        throw error;
      }
    }
    let versionStatus: 'same' | 'changed' | 'unknown' | undefined;
    const engine = (request.query as { engine?: string })?.engine;
    if (record.report && engine === record.source.engine) {
      try {
        const current = await snapshot(record.source, record.selection, { excluded: record.excluded });
        versionStatus = current.manifest.version === record.incoming.version ? 'same' : 'changed';
      } catch {
        versionStatus = 'unknown';
        if (record.incoming.git) {
          try {
            const { manifest } = await snapshot(record.source, 'all', { excluded: record.excluded });
            const files = record.selection ? record.selection : Object.keys({ ...record.incoming.files, ...manifest.files });
            if (manifest.git?.head !== record.incoming.git.head ||
                files.some((file) => !equal(record.incoming.files[file], manifest.files[file]))) versionStatus = 'changed';
          } catch { /* The current workspace cannot be compared reliably. */ }
        }
      }
    }
    return { record: visible(record), review: record.applied ?? null, versionStatus };
  });
  get('/api/handoffs/:id/file', async (request) => {
    const name = z.string().min(3).max(768).parse((request.query as { path?: unknown }).path);
    const record = await read<Handoff>(id(request));
    if (record.state !== 'pending' && record.state !== 'applying') throw new HandoffIssue('这份交接的文件预览已结束', 404);
    const entry = Object.hasOwn(record.incoming.files, name) && record.incoming.files[name];
    if (!entry && (!record.base || !Object.hasOwn(record.base.files, name))) return { text: null };
    let text: string | null = null;
    if (entry && entry.size <= 64 * 1024) {
      const payload = await read<Package>(record.id, 'payload');
      try {
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(payload.files[name], 'base64'));
        if (!/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(decoded)) text = decoded;
      } catch { /* Binary files have no text preview. */ }
    }
    if (!record.existing) return { text };
    const target = record.target;
    const remote = { action: 'text', path: name };
    const current = target.engine === 'antigravity'
      ? await antigravity<{ text: string | null }>(socket, { ...remote, project: target.id })
      : await writes.reserve(target.id, () => codexIdle(target.id), async () =>
        local<{ text: string | null }>(helper, { ...remote, ...palmRef(target.id) }));
    return { text, target: current.text };
  });
  post('/api/handoffs/:id/accept', async (request) => serial(async () => {
    const record = await read<Handoff>(id(request));
    if (record.state === 'accepted') return { record: visible(record) };
    if (record.state !== 'pending' && record.state !== 'applying') throw new HandoffIssue('当前记录无法接手');
    const body = z.object({ engine: ENGINE, targetVersion: z.string().length(64).nullable(), paths: PATHS.optional() }).parse(request.body);
    if (body.engine !== record.target.engine) throw new HandoffIssue('请在接收侧确认交接');
    const known = record.state === 'applying' && record.applied ? record.applied : await review(record);
    const paths = new Set(body.paths);
    if (body.paths && record.state === 'pending' && (!record.existing || !paths.size ||
      [...paths].some((path) => !known.changes.some((entry) => entry.path === path)))) throw new HandoffIssue('请至少选择一个可合入文件');
    const plan = body.paths && record.state === 'pending' ? { ...known, changes: known.changes.filter(({ path }) => paths.has(path)) } : known;
    if (plan.gitChange && body.paths && known.changes.some(({ path }) => path.startsWith('work/') && !paths.has(path))) {
      throw new HandoffIssue('已提交的 Git 版本需整体合入');
    }
    if (plan.targetVersion !== body.targetVersion) throw new HandoffIssue('目标项目已变化，请重新打开差异预览');
    if (plan.gitConflict || plan.changes.some((entry) => entry.operation === 'conflict')) {
      throw new HandoffIssue('存在双方都修改的文件或 Git 版本冲突，请先处理冲突再接手');
    }
    const payload = await read<Package>(record.id, 'payload');
    record.applied = plan;
    await setState(record, 'applying');
    try {
      const result = await apply(record, plan, payload);
      record.chat = result.chat;
    } catch (error) {
      if (error instanceof HandoffIssue && error.status < 500) {
        delete record.applied;
        await setState(record, 'pending');
      }
      throw error;
    }
    record.accepted = Date.now();
    record.shared = sharedAfter(record, plan);
    record.recovery = record.existing;
    await setState(record, 'accepted');
    await rm(ledgerFile(record.id, 'payload'), { force: true }).catch(() => undefined);
    return { record: visible(record) };
  }));
  post('/api/handoffs/:id/restore', async (request) => serial(async () => {
    const record = await read<Handoff>(id(request));
    const { engine } = z.object({ engine: ENGINE }).parse(request.body);
    if (engine !== record.target.engine || !record.recovery) throw new HandoffIssue('此接替无法在当前入口恢复');
    if (record.state === 'restored') return { record: visible(record) };
    if (record.state !== 'accepted') throw new HandoffIssue('这次合入未完成');
    if ((await all()).some((item) => item.id !== record.id && relation(item, engine, record.target.id) && (
      item.state === 'pending' || item.state === 'applying' || item.state === 'accepted' && (item.accepted ?? 0) > (record.accepted ?? 0)))) {
      throw new HandoffIssue('项目有后续交接，请先处理最新的交接记录');
    }
    const body = { action: 'restore', id: record.id };
    if (engine === 'antigravity') await antigravity(socket, { ...body, project: record.target.id });
    else await writes.reserve(record.target.id, () => codexIdle(record.target.id), async () =>
      local(helper, { ...body, ...palmRef(record.target.id) }));
    await setState(record, 'restored');
    return { record: visible(record) };
  }));
  post('/api/handoffs/:id/report', async (request) => serial(async () => {
    const record = await read<Handoff>(id(request));
    const body = z.object({ engine: ENGINE, outcome: z.enum(['passed', 'findings', 'blocked']),
      text: z.string().trim().min(1).max(12000) }).parse(request.body);
    if (!record.task || record.state !== 'accepted' || record.target.engine !== body.engine) {
      throw new HandoffIssue('请在接收侧打开已接手的复核后提交报告');
    }
    if (record.report) {
      if (record.report.outcome === body.outcome && record.report.text === body.text) return { record: visible(record) };
      throw new HandoffIssue('复核报告已提交。需要补充时可从原任务再次发起复核');
    }
    record.report = { outcome: body.outcome, text: body.text, submitted: Date.now() };
    await save(record.id, 'json', record);
    return { record: visible(record) };
  }));
  post('/api/handoffs/:id/cancel', async (request) => serial(async () => {
    const record = await read<Handoff>(id(request));
    if (record.state !== 'pending' && record.state !== 'draft' && record.state !== 'cancelled') {
      throw new HandoffIssue('接手已开始，不能撤回');
    }
    await setState(record, 'cancelled');
    await rm(ledgerFile(record.id, 'payload'), { force: true });
    return { record: visible(record) };
  }));
}
