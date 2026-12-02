import { randomUUID } from 'node:crypto';
import { access, cp, mkdir, open, readFile, readdir, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { constants, lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { ReconciledTurn, SubmissionEvidence } from './task-reconciliation.js';
import {
  aggregateDevelopmentResult,
  developmentFilePaths,
  readGitSnapshot,
  verificationCommand,
  type DevelopmentResult,
  type GitSnapshot,
  type VerificationCommand,
} from './development-status.js';

export type Project = {
  id: string;
  name: string;
  directory: string;
  createdAt: string;
  updatedAt: string;
  model?: string;
  reasoningEffort?: string;
  archivedAt?: string;
  workdir?: string;
};

export type ProjectThread = {
  threadId: string;
  projectId: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
  favorite?: boolean;
};

export type ProjectTask = {
  taskId: string;
  turnId: string;
  threadId: string;
  projectId: string;
  title: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  startedAt: string;
  updatedAt: string;
  completedAt?: string;
  attachments: string[];
  outputPaths: string[];
  errorMessage?: string;
  outputBaseline?: Record<string, string>;
  clientRequestId?: string;
  submissionPending?: boolean;
  attentionDismissed?: boolean;
  submissionEvidence?: SubmissionEvidence;
  reconciledAt?: string;
  gitBaseline?: GitSnapshot;
  verificationCommands?: VerificationCommand[];
  fileChangeDetected?: boolean;
  developmentFiles?: string[];
  developmentResult?: DevelopmentResult;
};

export type DevelopmentTask = Pick<ProjectTask, 'projectId' | 'threadId' | 'turnId' | 'taskId'> & { developmentResult: DevelopmentResult };

type StoreState = { version: 8; projects: Project[]; threads: ProjectThread[]; tasks: ProjectTask[] };

const PROJECT_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const UPLOAD_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}-/i;

export class ProjectStore {
  private readonly stateDir: string;
  private readonly stateFile: string;
  private workspaceReal: string | undefined;
  private state: StoreState = { version: 8, projects: [], threads: [], tasks: [] };
  private writeQueue: Promise<void> = Promise.resolve();
  private committedState = structuredClone(this.state);
  private committedJson = '';
  private writeGeneration = 0;

  constructor(private readonly workspace: string) {
    this.stateDir = path.join(workspace, '.palm');
    this.stateFile = path.join(this.stateDir, 'state.json');
  }

  async initialize(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true, mode: 0o700 });
    this.workspaceReal = await realpath(this.workspace);
    let stateRead = false;
    try {
      const source = await readFile(this.stateFile, 'utf8');
      stateRead = true;
      const parsed = JSON.parse(source) as StoreState | (Omit<StoreState, 'version'> & { version: 3 | 4 | 5 | 6 | 7 }) | (Omit<StoreState, 'version' | 'tasks'> & { version: 2 });
      if (![2, 3, 4, 5, 6, 7, 8].includes(parsed.version) || !Array.isArray(parsed.projects) || !Array.isArray(parsed.threads)) throw new Error('版本不兼容');
      if (parsed.version !== 2 && !Array.isArray(parsed.tasks)) throw new Error('任务记录无效');
      if (parsed.projects.some((project) => !project || !PROJECT_ID.test(project.id) ||
          typeof project.name !== 'string' || typeof project.directory !== 'string' ||
          typeof project.createdAt !== 'string' || typeof project.updatedAt !== 'string' ||
          path.isAbsolute(project.directory) || project.directory.split(/[\\/]/).includes('..'))) throw new Error('项目记录无效');
      if (parsed.threads.some((thread) => !thread || typeof thread.threadId !== 'string' ||
          !parsed.projects.some((project) => project.id === thread.projectId))) throw new Error('对话记录无效');
      if (parsed.version !== 2 && parsed.tasks.some((task) => !task || typeof task.turnId !== 'string' ||
          typeof task.taskId !== 'string' || !['running', 'completed', 'failed', 'interrupted'].includes(task.status) ||
          !parsed.projects.some((project) => project.id === task.projectId))) throw new Error('任务记录无效');
      const parsedTasks = parsed.version === 2 ? [] : parsed.tasks;
      const tasks: ProjectTask[] = Array.isArray(parsedTasks)
        ? parsedTasks.map((task: ProjectTask) => ({
            ...task,
            attachments: Array.isArray(task.attachments) ? task.attachments : [],
            outputPaths: Array.isArray(task.outputPaths) ? task.outputPaths : [],
            verificationCommands: Array.isArray(task.verificationCommands) ? task.verificationCommands : [],
          }))
        : [];
      this.state = { version: 8, projects: parsed.projects, threads: parsed.threads, tasks };
      this.committedState = structuredClone(this.state);
      if (parsed.version !== 8) await this.persist();
    } catch (error) {
      if (stateRead || (error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('项目状态无法读取或迁移，已停止启动并保留原文件。请恢复有效的 state.json 后重启。', { cause: error });
      }
      const now = new Date().toISOString();
      this.state = { version: 8, projects: [{ id: 'default', name: '默认项目', directory: 'default', createdAt: now, updatedAt: now }], threads: [], tasks: [] };
      await this.persist();
    }
    if (!this.state.projects.some((project) => project.id === 'default')) {
      const now = new Date().toISOString();
      this.state.projects.unshift({ id: 'default', name: '默认项目', directory: 'default', createdAt: now, updatedAt: now });
      await this.persist();
    }
    for (const project of this.state.projects) await this.ensureProjectDirectories(project);
    let migratedWorkdirs = false;
    for (const project of this.state.projects) {
      if (project.workdir) continue;
      if ((await stat(path.join(this.projectRoot(project.id), 'repository', '.git')).catch(() => null))?.isDirectory()) {
        project.workdir = 'repository'; await mkdir(this.inbox(project.id), { recursive: true, mode: 0o700 }); await mkdir(this.outbox(project.id), { recursive: true, mode: 0o700 }); migratedWorkdirs = true;
      }
    }
    if (migratedWorkdirs) await this.persist();
    await this.migrateWorkdirPrivateFiles();
    const interruptedAt = new Date().toISOString();
    let recovered = false;
    for (const task of this.state.tasks) {
      if (task.status !== 'running') continue;
      if (task.clientRequestId) {
        task.status = 'interrupted'; task.submissionPending = true;
        task.updatedAt = interruptedAt; delete task.completedAt;
        task.errorMessage = '服务已重启，正在自动核对执行结果';
        recovered = true;
        continue;
      }
      const currentOutputs = await this.snapshotOutbox(task.projectId);
      task.outputPaths = Object.entries(currentOutputs)
        .filter(([name, signature]) => task.outputBaseline?.[name] !== signature)
        .map(([name]) => `outbox/${name}`);
      task.status = 'interrupted'; task.updatedAt = interruptedAt; task.completedAt = interruptedAt;
      task.errorMessage = task.submissionPending ? '请求已登记，但执行结果待核对；确认没有任务运行后再解除阻塞' : '服务重启时任务仍在运行，请确认结果后再重新执行'; delete task.outputBaseline; recovered = true;
      const gitAfter = await readGitSnapshot(this.projectWorkdir(task.projectId));
      task.developmentResult = await aggregateDevelopmentResult(
        this.projectWorkdir(task.projectId), task.gitBaseline, gitAfter,
        task.verificationCommands ?? [], Boolean(task.fileChangeDetected), 'interrupted',
        task.developmentFiles,
      );
      delete task.gitBaseline;
      delete task.verificationCommands;
      delete task.fileChangeDetected;
      delete task.developmentFiles;
    }
    if (recovered) await this.persist();
    await this.migrateLegacyFiles();
  }

  listProjects(): Project[] {
    return [...this.state.projects].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  getProject(id: string): Project {
    if (!PROJECT_ID.test(id)) throw new Error('项目编号无效');
    const project = this.state.projects.find((item) => item.id === id);
    if (!project) throw new Error('项目不存在');
    return project;
  }

  projectRoot(id: string): string {
    const project = this.getProject(id);
    const projectsRoot = path.join(this.workspace, 'projects');
    const resolved = path.resolve(projectsRoot, project.directory);
    if (!resolved.startsWith(`${projectsRoot}${path.sep}`)) throw new Error('项目路径无效');
    return resolved;
  }

  projectWorkdir(id: string): string {
    const project = this.getProject(id);
    const root = this.projectRoot(id);
    const resolved = path.resolve(root, project.workdir || '.');
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) throw new Error('项目工作目录无效');
    return resolved;
  }

  inbox(id: string): string { return path.join(this.projectRoot(id), 'inbox'); }
  outbox(id: string): string { return path.join(this.projectRoot(id), 'outbox'); }

  async createProject(name: string): Promise<Project> {
    const cleanName = name.trim().replace(/[\u0000-\u001f]/g, '').slice(0, 50);
    if (!cleanName) throw new Error('项目名称不能为空');
    const now = new Date().toISOString();
    const id = `p-${randomUUID()}`;
    const project = { id, name: cleanName, directory: id, createdAt: now, updatedAt: now };
    this.state.projects.push(project);
    await this.ensureProjectDirectories(project);
    await this.persist();
    return project;
  }

  async registerHandoffProject(id: string, name: string, repository: boolean): Promise<Project> {
    const existing = this.state.projects.find((project) => project.id === id);
    if (existing) return existing;
    if (!/^p-[0-9a-f-]{36}$/.test(id)) throw new Error('接替项目编号无效');
    const now = new Date().toISOString();
    const project = { id, name, directory: id, createdAt: now, updatedAt: now,
      workdir: repository ? 'repository' : undefined };
    this.state.projects.push(project);
    await this.persist();
    return project;
  }

  async setProjectWorkdir(id: string, workdir?: string): Promise<Project> {
    const project = this.getProject(id);
    const normalized = workdir?.trim().replaceAll('\\', '/');
    if (normalized && (path.isAbsolute(normalized) || normalized.split('/').includes('..'))) throw new Error('项目工作目录无效');
    project.workdir = normalized || undefined;
    project.updatedAt = new Date().toISOString();
    await mkdir(this.inbox(id), { recursive: true, mode: 0o700 });
    await mkdir(this.outbox(id), { recursive: true, mode: 0o700 });
    await this.persist();
    return project;
  }

  hasRunningTask(projectId: string): boolean {
    return this.state.tasks.some((task) => task.projectId === projectId && (task.status === 'running' || task.submissionPending));
  }

  runningTaskIds(): string[] {
    return this.state.tasks
      .filter((task) => task.status === 'running')
      .map((task) => task.taskId);
  }

  async deleteProject(id: string): Promise<void> {
    if (id === 'default') throw new Error('默认项目不能删除');
    if (this.hasRunningTask(id)) throw new Error('项目仍有运行中的任务');
    const root = this.projectRoot(id);
    this.state.projects = this.state.projects.filter((project) => project.id !== id);
    this.state.threads = this.state.threads.filter((thread) => thread.projectId !== id);
    this.state.tasks = this.state.tasks.filter((task) => task.projectId !== id);
    await this.persist();
    await rm(root, { recursive: true, force: true });
  }

  async renameProject(id: string, name: string): Promise<Project> {
    const project = this.getProject(id);
    const cleanName = name.trim().replace(/[\u0000-\u001f]/g, '').slice(0, 50);
    if (!cleanName) throw new Error('项目名称不能为空');
    project.name = cleanName;
    project.updatedAt = new Date().toISOString();
    await this.persist();
    return project;
  }

  async archiveProject(id: string, archived: boolean): Promise<Project> {
    if (id === 'default' && archived) throw new Error('默认项目不能归档');
    if (archived && this.hasRunningTask(id)) throw new Error('项目仍有运行中的任务，任务结束后才能归档');
    const project = this.getProject(id);
    project.archivedAt = archived ? new Date().toISOString() : undefined;
    project.updatedAt = new Date().toISOString();
    await this.persist(); return project;
  }

  async duplicateProject(id: string, name: string): Promise<Project> {
    const source = this.getProject(id);
    const duplicate = await this.createProject(name);
    await cp(this.projectRoot(source.id), this.projectRoot(duplicate.id), { recursive: true, force: false, errorOnExist: false, filter: (entry) => !entry.includes(`${path.sep}.git${path.sep}`) && !entry.endsWith(`${path.sep}.git`) });
    duplicate.model = source.model; duplicate.reasoningEffort = source.reasoningEffort; duplicate.workdir = source.workdir;
    duplicate.updatedAt = new Date().toISOString(); await this.persist(); return duplicate;
  }

  async setProjectModel(id: string, model: string, reasoningEffort?: string): Promise<Project> {
    const project = this.getProject(id);
    project.model = model;
    project.reasoningEffort = reasoningEffort;
    project.updatedAt = new Date().toISOString();
    await this.persist();
    return project;
  }

  listThreads(projectId: string, archived = false): ProjectThread[] {
    this.getProject(projectId);
    return this.state.threads.filter((thread) => thread.projectId === projectId && Boolean(thread.archivedAt) === archived).sort((a, b) => Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) || b.updatedAt.localeCompare(a.updatedAt));
  }

  async updateThread(threadId: string, projectId: string, update: { title?: string; archived?: boolean; favorite?: boolean }): Promise<ProjectThread> {
    this.assertThreadProject(threadId, projectId);
    if (update.archived === true && this.hasRunningTaskForThread(threadId, projectId)) {
      throw new Error('当前对话仍有任务运行，请先停止任务');
    }
    const thread = this.state.threads.find((item) => item.threadId === threadId)!;
    if (update.title !== undefined) {
      const title = update.title.trim().replace(/[\u0000-\u001f]/g, '').slice(0, 80);
      if (!title) throw new Error('对话名称不能为空');
      thread.title = title;
    }
    if (update.archived !== undefined) thread.archivedAt = update.archived ? new Date().toISOString() : undefined;
    if (update.favorite !== undefined) thread.favorite = update.favorite;
    thread.updatedAt = new Date().toISOString();
    await this.persist();
    return thread;
  }

  allThreads(projectId?: string): ProjectThread[] {
    if (projectId) this.getProject(projectId);
    return this.state.threads.filter((thread) => !projectId || thread.projectId === projectId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async deleteThread(threadId: string, projectId: string): Promise<void> {
    this.assertThreadProject(threadId, projectId);
    if (this.hasRunningTaskForThread(threadId, projectId)) {
      throw new Error('当前对话仍有任务运行，请先停止任务');
    }
    this.state.threads = this.state.threads.filter((item) => item.threadId !== threadId);
    this.state.tasks = this.state.tasks.filter((item) => item.threadId !== threadId);
    await this.persist();
  }

  listTasks(projectId: string): ProjectTask[] {
    this.getProject(projectId);
    return this.state.tasks.filter((task) => task.projectId === projectId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 200).map((task) => this.publicTask(task));
  }

  taskRecord(projectId: string, taskId: string): ProjectTask | undefined {
    this.getProject(projectId);
    const task = this.state.tasks.find((item) => item.projectId === projectId && item.taskId === taskId);
    return task && this.publicTask(task);
  }

  developmentTasksForTurns(projectId: string, threadId: string, turns: unknown[]): DevelopmentTask[] {
    const cwd = this.projectWorkdir(projectId);
    const tasks = new Map(this.state.tasks.filter(task => task.projectId === projectId && task.threadId === threadId && task.developmentResult?.detected)
      .map(task => [task.turnId, task]));
    return turns.flatMap(value => {
      if (!value || typeof value !== 'object') return [];
      const turn = value as { id?: string; items?: unknown[] };
      const task = turn.id ? tasks.get(turn.id) : undefined;
      if (!task?.developmentResult) return [];
      const { taskId, turnId, developmentResult } = task;
      const recordedFiles = developmentResult.recordedFiles ??
        (!developmentResult.git.available && Array.isArray(turn.items) ? developmentFilePaths(cwd, turn.items) : undefined);
      return [{ taskId, turnId, projectId, threadId, developmentResult: { ...developmentResult, recordedFiles } }];
    });
  }

  tasksNeedingAttention() {
    const projects = new Map(this.state.projects.filter((item) => !item.archivedAt).map((item) => [item.id, item.name]));
    const threads = new Set(this.state.threads.filter((item) => !item.archivedAt).map((item) => item.threadId));
    const tasks = this.state.tasks.filter((task) => projects.has(task.projectId) && threads.has(task.threadId) &&
      (task.submissionPending || task.status === 'failed' && !task.attentionDismissed));
    return tasks.map((task) => ({
      id: task.taskId, projectId: task.projectId, projectName: projects.get(task.projectId)!,
      chatId: task.threadId, title: task.title, details: task.errorMessage?.slice(0, 300),
      kind: task.submissionPending ? 'review' as const : 'failed' as const, updated: Date.parse(task.updatedAt),
    }));
  }

  async dismissFailedTask(projectId: string, taskId: string) {
    const task = this.state.tasks.find((item) => item.projectId === projectId && item.taskId === taskId);
    if (!task || task.status !== 'failed' || task.submissionPending) return false;
    task.attentionDismissed = true;
    await this.persist();
    return true;
  }

  listCompletedTasksSince(since: string): ProjectTask[] {
    const sinceTime = Date.parse(since);
    if (!Number.isFinite(sinceTime)) throw new Error('完成时间游标无效');
    return this.state.tasks
      .filter((task) => !task.submissionPending && task.status !== 'running' && task.completedAt && Date.parse(task.completedAt) > sinceTime)
      .sort((a, b) => (a.completedAt ?? '').localeCompare(b.completedAt ?? ''))
      .slice(0, 500)
      .map((task) => this.publicTask(task));
  }

  hasRunningTaskForThread(threadId: string, projectId: string): boolean {
    this.assertThreadProject(threadId, projectId);
    return this.state.tasks.some((task) => task.projectId === projectId && task.threadId === threadId && (task.status === 'running' || task.submissionPending));
  }

  findTaskByClientRequestId(projectId: string, clientRequestId: string): ProjectTask | undefined {
    this.getProject(projectId);
    return this.state.tasks.find((task) => task.projectId === projectId && task.clientRequestId === clientRequestId);
  }

  async outputBaseline(projectId: string): Promise<Record<string, string>> {
    return this.snapshotOutbox(projectId);
  }

  async rememberTask(turnId: string, threadId: string, projectId: string, title: string, attachments: string[] = [], outputBaseline?: Record<string, string>, clientRequestId?: string, gitBaseline?: GitSnapshot, evidence?: SubmissionEvidence): Promise<ProjectTask> {
    this.assertThreadProject(threadId, projectId);
    const now = new Date().toISOString();
    let task = this.state.tasks.find((item) => item.turnId === turnId);
    if (!task) {
      task = {
        taskId: turnId, turnId, threadId, projectId,
        title: title.trim().slice(0, 120) || '新任务', status: 'running', startedAt: now, updatedAt: now,
        attachments: [...attachments], outputPaths: [], outputBaseline: outputBaseline ?? await this.snapshotOutbox(projectId), clientRequestId,
        submissionPending: turnId.startsWith('pending:') || undefined,
        submissionEvidence: evidence,
        errorMessage: turnId.startsWith('pending:') ? '正在确认执行是否开始；若连接中断，请核对任务记录' : undefined,
        gitBaseline: gitBaseline ?? await readGitSnapshot(this.projectWorkdir(projectId), false, true), verificationCommands: [],
      };
      this.state.tasks.push(task);
    }
    await this.persist();
    return task;
  }

  async recordTaskExecution(threadId: string, turnId: string | undefined, itemValue: unknown): Promise<void> {
    if (!itemValue || typeof itemValue !== 'object') return;
    const item = itemValue as Record<string, unknown>;
    const task = turnId
      ? this.taskForTurn(threadId, turnId)
      : [...this.state.tasks].reverse().find((entry) => entry.threadId === threadId && entry.status === 'running');
    if (!task || task.status !== 'running') return;
    let changed = false;
    if (item.type === 'fileChange') {
      const files = developmentFilePaths(this.projectWorkdir(task.projectId), [item], task.developmentFiles);
      if (files.length > (task.developmentFiles?.length ?? 0)) {
        task.developmentFiles = files;
        task.fileChangeDetected = true;
        changed = true;
      }
    }
    if (item.type === 'commandExecution') {
      const verification = verificationCommand(item.command, item.exitCode);
      if (verification) {
        const commands = task.verificationCommands ?? [];
        const existing = commands.findIndex((entry) => entry.command === verification.command);
        task.verificationCommands = existing < 0
          ? [...commands, verification]
          : commands.map((entry, index) => index === existing ? verification : entry);
        changed = true;
      }
    }
    if (changed) {
      task.updatedAt = new Date().toISOString();
      await this.persist();
    }
  }

  async finishTask(threadId: string, turnId: string | undefined, status: ProjectTask['status'], errorMessage?: string): Promise<ProjectTask | undefined> {
    const task = turnId
      ? this.taskForTurn(threadId, turnId)
      : [...this.state.tasks].reverse().find((item) => item.threadId === threadId && item.status === 'running');
    if (!task) return undefined;
    if (task.status !== 'running') {
      return { ...task, attachments: [...task.attachments], outputPaths: [...task.outputPaths] };
    }
    const now = new Date().toISOString();
    task.status = status;
    task.updatedAt = now;
    task.completedAt = now;
    task.errorMessage = errorMessage?.trim().slice(0, 500) || undefined;
    const currentOutputs = await this.snapshotOutbox(task.projectId);
    task.outputPaths = Object.entries(currentOutputs)
      .filter(([name, signature]) => task.outputBaseline?.[name] !== signature)
      .map(([name]) => `outbox/${name}`);
    const gitAfter = await readGitSnapshot(this.projectWorkdir(task.projectId));
    task.developmentResult = await aggregateDevelopmentResult(
      this.projectWorkdir(task.projectId), task.gitBaseline,
      gitAfter,
      task.verificationCommands ?? [],
      Boolean(task.fileChangeDetected),
      status === 'interrupted' ? 'interrupted' : status === 'failed' ? 'failed' : 'completed',
      task.developmentFiles,
    );
    delete task.outputBaseline;
    delete task.gitBaseline;
    delete task.verificationCommands;
    delete task.fileChangeDetected;
    delete task.developmentFiles;
    delete task.submissionEvidence;
    await this.persist();
    return this.publicTask(task);
  }

  async interruptRunningTasks(reason: string, taskIds = this.runningTaskIds()): Promise<number> {
    const now = new Date().toISOString();
    const selected = new Set(taskIds);
    const tasks = this.state.tasks.filter((task) => selected.has(task.taskId) && task.status === 'running');
    for (const task of tasks) {
      task.status = 'interrupted'; task.updatedAt = now; task.completedAt = now;
      task.errorMessage = reason.trim().slice(0, 500);
      if (task.clientRequestId) { task.submissionPending = true; delete task.completedAt; }
    }
    for (const task of tasks) {
      if (task.clientRequestId) continue;
      const currentOutputs = await this.snapshotOutbox(task.projectId);
      task.outputPaths = Object.entries(currentOutputs)
        .filter(([name, signature]) => task.outputBaseline?.[name] !== signature)
        .map(([name]) => `outbox/${name}`);
      const gitAfter = await readGitSnapshot(this.projectWorkdir(task.projectId));
      task.developmentResult = await aggregateDevelopmentResult(
        this.projectWorkdir(task.projectId), task.gitBaseline,
        gitAfter,
        task.verificationCommands ?? [],
        Boolean(task.fileChangeDetected),
        'interrupted',
        task.developmentFiles,
      );
      delete task.outputBaseline;
      delete task.gitBaseline;
      delete task.verificationCommands;
      delete task.fileChangeDetected;
      delete task.developmentFiles;
    }
    if (tasks.length) await this.persist();
    return tasks.length;
  }

  assertThreadProject(threadId: string, projectId: string): void {
    const thread = this.state.threads.find((item) => item.threadId === threadId);
    if (!thread || thread.projectId !== projectId) throw new Error('该对话不属于当前项目');
  }

  private publicTask(task: ProjectTask): ProjectTask {
    const visible = { ...task };
    delete visible.outputBaseline;
    delete visible.gitBaseline;
    delete visible.verificationCommands;
    delete visible.fileChangeDetected;
    delete visible.developmentFiles;
    delete visible.submissionEvidence;
    delete visible.attentionDismissed;
    return { ...visible, attachments: [...task.attachments], outputPaths: [...task.outputPaths] };
  }

  async rememberThread(threadId: string, projectId: string, title: string): Promise<ProjectThread> {
    const project = this.getProject(projectId);
    const now = new Date().toISOString();
    let thread = this.state.threads.find((item) => item.threadId === threadId);
    if (thread && thread.projectId !== projectId) throw new Error('该对话已属于另一个项目');
    if (!thread) {
      thread = { threadId, projectId, title: title.trim().slice(0, 80) || '新对话', createdAt: now, updatedAt: now };
      this.state.threads.push(thread);
    } else {
      thread.updatedAt = now;
      if (thread.title === '新对话' && title.trim()) thread.title = title.trim().slice(0, 80);
    }
    project.updatedAt = now;
    await this.persist();
    return thread;
  }

  safeStoredPath(projectId: string, relativePath: string): string {
    const root = this.projectRoot(projectId);
    const inbox = this.inbox(projectId);
    const outbox = this.outbox(projectId);
    const resolved = path.resolve(root, relativePath);
    if (resolved !== inbox && !resolved.startsWith(`${inbox}${path.sep}`) && resolved !== outbox && !resolved.startsWith(`${outbox}${path.sep}`)) {
      throw new Error('文件路径不在当前项目的允许范围内');
    }
    // Reject links in every existing component, including project/inbox roots.
    // Also supports a not-yet-created upload destination.
    let current = this.workspace;
    const workspaceReal = this.workspaceReal ?? (this.workspaceReal = realpathSync(this.workspace));
    for (const segment of path.relative(this.workspace, resolved).split(path.sep)) {
      current = path.join(current, segment);
      try {
        if (lstatSync(current).isSymbolicLink()) throw new Error('不允许访问符号链接文件');
        const real = realpathSync(current);
        if (!real.startsWith(`${workspaceReal}${path.sep}`)) throw new Error('文件真实路径超出工作区');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
        throw error;
      }
    }
    return resolved;
  }

  async openStoredFile(projectId: string, relativePath: string) {
    const filePath = this.safeStoredPath(projectId, relativePath);
    const handle = await open(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      if (!(await handle.stat()).isFile()) throw new Error('不是文件');
      // Linux production: validate the opened descriptor, not a path that can be swapped.
      if (process.platform === 'linux') {
        const openedPath = await realpath(`/proc/self/fd/${handle.fd}`);
        const expected = path.join(realpathSync(this.workspace), path.relative(this.workspace, filePath));
        if (openedPath !== expected) throw new Error('文件路径在打开期间发生变化');
        this.safeStoredPath(projectId, relativePath);
      } else {
        this.safeStoredPath(projectId, relativePath);
        const current = await stat(filePath);
        const opened = await handle.stat();
        if (current.ino !== opened.ino || current.dev !== opened.dev) throw new Error('文件已更改');
      }
      return handle;
    } catch (error) { await handle.close(); throw error; }
  }

  async deleteStoredFile(projectId: string, relativePath: string): Promise<void> {
    const filePath = this.safeStoredPath(projectId, relativePath);
    if (process.platform !== 'linux') {
      if (!(await stat(filePath)).isFile()) throw new Error('不是文件');
      await rm(filePath);
      return;
    }
    const parent = await open(path.dirname(filePath), constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0));
    try {
      const anchor = `/proc/self/fd/${parent.fd}`;
      const expectedParent = path.join(realpathSync(this.workspace), path.relative(this.workspace, path.dirname(filePath)));
      if (await realpath(anchor) !== expectedParent) throw new Error('文件目录已更改');
      this.safeStoredPath(projectId, relativePath);
      const anchoredFile = path.join(anchor, path.basename(filePath));
      if (!(await stat(anchoredFile)).isFile()) throw new Error('不是文件');
      await rm(anchoredFile);
    } finally { await parent.close(); }
  }

  private taskForTurn(threadId: string, turnId: string): ProjectTask | undefined {
    const existing = this.state.tasks.find((task) => task.threadId === threadId && task.turnId === turnId);
    if (existing) {
      if (existing.submissionPending) {
        existing.status = 'running'; delete existing.completedAt; delete existing.submissionPending;
      }
      return existing;
    }
    const pending = this.state.tasks.find((task) => task.threadId === threadId && task.status === 'running' && task.turnId.startsWith('pending:') && !task.submissionEvidence?.knownTurnIds.includes(turnId));
    if (pending) { pending.turnId = turnId; pending.taskId = turnId; delete pending.submissionPending; delete pending.errorMessage; }
    return pending;
  }

  async bindTaskTurn(threadId: string, requestId: string, turnId: string): Promise<void> {
    const task = this.state.tasks.find((entry) => entry.threadId === threadId && entry.clientRequestId === requestId);
    if (!task) throw new Error('任务登记缺失，请核对执行记录');
    if (!task.turnId.startsWith('pending:') && task.turnId !== turnId) throw new Error('任务编号冲突，请核对执行记录');
    task.turnId = turnId;
    task.taskId = turnId;
    delete task.submissionPending;
    if (task.status === 'running') delete task.errorMessage;
    await this.persist();
  }

  async resolveSubmission(projectId: string, taskId: string): Promise<void> {
    this.getProject(projectId);
    const task = this.state.tasks.find((entry) => entry.projectId === projectId && entry.taskId === taskId);
    if (!task?.submissionPending) throw new Error('该任务无需人工核对');
    task.status = 'interrupted';
    task.updatedAt = new Date().toISOString();
    task.completedAt = task.updatedAt;
    task.errorMessage = '用户已核对执行结果并解除阻塞；原请求编号保留，防止自动重发';
    delete task.submissionPending;
    delete task.submissionEvidence;
    delete task.outputBaseline;
    delete task.gitBaseline;
    delete task.verificationCommands;
    delete task.fileChangeDetected;
    delete task.developmentFiles;
    await this.persist();
  }

  reconciliationCandidates(projectId?: string): ProjectTask[] {
    if (projectId) this.getProject(projectId);
    return this.state.tasks.filter((task) => (!projectId || task.projectId === projectId) &&
      (task.submissionPending || task.status === 'running')).map((task) => structuredClone(task));
  }

  async applyReconciliation(projectId: string, taskId: string, turn: ReconciledTurn): Promise<ProjectTask | undefined> {
    const task = this.state.tasks.find((entry) => entry.projectId === projectId && entry.taskId === taskId);
    // A late poll must never overwrite a terminal event or an explicit manual resolution.
    if (!task || (!task.submissionPending && task.status !== 'running')) return undefined;
    if (!task.turnId.startsWith('pending:') && task.turnId !== turn.id) return undefined;
    if (!task.submissionPending && task.status === 'running' && turn.status === 'running') return undefined;
    task.turnId = turn.id; task.taskId = turn.id; task.status = 'running';
    task.reconciledAt = new Date().toISOString(); task.updatedAt = task.reconciledAt;
    delete task.submissionPending; delete task.completedAt; delete task.errorMessage;
    await this.persist();
    for (const item of turn.items) await this.recordTaskExecution(task.threadId, turn.id, item);
    if (turn.status === 'running') return this.publicTask(task);
    return this.finishTask(task.threadId, turn.id, turn.status, turn.errorMessage);
  }

  private async ensureProjectDirectories(project: Project): Promise<void> {
    const root = this.projectRoot(project.id);
    await mkdir(path.join(root, 'inbox'), { recursive: true, mode: 0o700 });
    await mkdir(path.join(root, 'outbox'), { recursive: true, mode: 0o700 });
    const agents = path.join(root, 'AGENTS.md');
    try { await access(agents); }
    catch {
      await writeFile(agents, `# ${project.name}\n\n这是掌心助理的独立项目工作区。\n\n- 只处理当前项目中的文件和对话，不主动读取 \`../\` 下的其他项目。\n- 用户上传的文件在 \`inbox/\`。\n- 生成的可下载成果保存到 \`outbox/\`。\n- 修改、构建和诊断任务可直接执行，无需重复请求常规本地权限。\n`, { mode: 0o600 });
    }
  }

  private async migrateLegacyFiles(): Promise<void> {
    for (const folder of ['inbox', 'outbox'] as const) {
      const legacy = path.join(this.workspace, folder);
      let entries;
      try { entries = await readdir(legacy, { withFileTypes: true }); }
      catch { continue; }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const source = path.join(legacy, entry.name);
        let destination = path.join(this.projectRoot('default'), folder, entry.name);
        try { await access(destination); destination = path.join(this.projectRoot('default'), folder, `${Date.now()}-${entry.name}`); }
        catch { /* destination is free */ }
        await rename(source, destination);
      }
    }
  }

  private async migrateWorkdirPrivateFiles(): Promise<void> {
    for (const project of this.state.projects) {
      const workdir = this.projectWorkdir(project.id);
      const root = this.projectRoot(project.id);
      if (workdir === root) continue;
      const referenced = new Set(this.state.tasks
        .filter((task) => task.projectId === project.id)
        .flatMap((task) => [...task.attachments, ...task.outputPaths]));
      for (const folder of ['inbox', 'outbox'] as const) {
        const source = path.join(workdir, folder);
        const destinationRoot = path.join(root, folder);
        const entries = await readdir(source, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (!entry.isFile()) continue;
          const relativePath = `${folder}/${entry.name}`;
          const knownPalmFile = referenced.has(relativePath) || (folder === 'inbox' && UPLOAD_NAME.test(entry.name));
          // Never infer Palm ownership from Git state. Untracked and ignored files may
          // still be real repository assets, so only migrate files with affirmative
          // Palm provenance (task metadata or the UUID upload naming convention).
          if (!knownPalmFile) continue;
          const sourcePath = path.join(source, entry.name);
          let destination = path.join(destinationRoot, entry.name);
          if (await stat(destination).catch(() => null)) {
            const parsed = path.parse(entry.name);
            destination = path.join(destinationRoot, `${parsed.name}-migrated-${Date.now()}-${randomUUID().slice(0, 8)}${parsed.ext}`);
          }
          await rename(sourcePath, destination);
        }
        await rm(source, { recursive: false }).catch(() => undefined);
      }
    }
  }

  private async snapshotOutbox(projectId: string): Promise<Record<string, string>> {
    const root = this.outbox(projectId);
    const snapshot: Record<string, string> = {};
    const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const details = await stat(path.join(root, entry.name));
      snapshot[entry.name] = `${details.size}:${details.mtimeMs}`;
    }
    return snapshot;
  }

  private async persist(): Promise<void> {
    const data = `${JSON.stringify(this.state)}\n`;
    const generation = this.writeGeneration;
    const operation = this.writeQueue.then(async () => {
      if (generation !== this.writeGeneration) throw new Error('前序保存失败，请重试当前操作');
      const temporary = `${this.stateFile}.${process.pid}.tmp`;
      try {
        if (this.committedState.projects.length) {
          const backup = `${this.stateFile}.backup`;
          const backupData = this.committedJson || `${JSON.stringify(this.committedState)}\n`;
          await writeFile(`${backup}.tmp`, backupData, { mode: 0o600 });
          await rename(`${backup}.tmp`, backup);
        }
        await writeFile(temporary, data, { mode: 0o600 });
        await rename(temporary, this.stateFile);
        this.committedState = JSON.parse(data) as StoreState;
        this.committedJson = data;
      } catch (error) {
        this.writeGeneration += 1;
        this.state = structuredClone(this.committedState);
        throw error;
      }
    });
    this.writeQueue = operation.catch(() => undefined);
    await operation;
  }
}
