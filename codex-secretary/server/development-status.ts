import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { GithubDevelopmentStatus } from './github-status.js';

const execFileAsync = promisify(execFile);
const MAX_GIT_OUTPUT = 4 * 1024 * 1024;
const MAX_UNTRACKED_HASH_BYTES = 5 * 1024 * 1024;
const MAX_BASELINE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_BASELINE_TOTAL_BYTES = 6 * 1024 * 1024;
const MAX_RECORDED_FILES = 100;

type BaselineFile = { exists: boolean; contentBase64?: string };

export type GitChange = {
  status: string;
  indexStatus: string;
  worktreeStatus: string;
  path: string;
  originalPath?: string;
};

export type GitSnapshot = {
  available: boolean;
  error?: string;
  branch?: string;
  detached?: boolean;
  dirty?: boolean;
  changes?: GitChange[];
  additions?: number;
  deletions?: number;
  commit?: { sha: string; message: string };
  fingerprint?: string;
  unstagedDiff?: string;
  stagedDiff?: string;
  baselineFiles?: Record<string, BaselineFile>;
  baselineIncomplete?: boolean;
};

export type VerificationCommand = {
  command: string;
  status: 'passed' | 'failed';
  exitCode: number;
};

type DevelopmentFile = {
  path: string;
  previousPath?: string;
  kind: 'added' | 'deleted' | 'modified' | 'renamed';
  additions?: number;
  deletions?: number;
};

type DevelopmentDelta = { changedFiles?: number; additions?: number; deletions?: number; files?: DevelopmentFile[]; complete: boolean };

export type DevelopmentResult = {
  detected: boolean;
  recordedFiles?: string[];
  git: {
    available: boolean;
    error?: string;
    branch?: string;
    detached?: boolean;
    dirty?: boolean;
    changedFiles?: number;
    additions?: number;
    deletions?: number;
    deltaComplete?: boolean;
    commit?: { sha: string; message: string };
    commitChanged?: boolean;
    files?: DevelopmentFile[];
  };
  verification: {
    status: 'passed' | 'failed' | 'unverified';
    commands: VerificationCommand[];
  };
  github?: GithubDevelopmentStatus;
  summary: {
    status: 'ready' | 'unverified' | 'failed' | 'clean' | 'unknown';
    label: string;
  };
};

function gitExecutable(): string {
  return process.platform === 'win32' ? 'git' : '/usr/bin/git';
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(gitExecutable(), ['-C', cwd, ...args], {
    timeout: 60_000,
    maxBuffer: MAX_GIT_OUTPUT,
  });
  return stdout;
}

async function optionalGit(cwd: string, args: string[]): Promise<string | undefined> {
  try { return await runGit(cwd, args); }
  catch { return undefined; }
}

export function parsePorcelain(statusText: string): GitChange[] {
  const entries = statusText.split('\0').filter(Boolean);
  const changes: GitChange[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    const indexStatus = entry[0] ?? ' ';
    const worktreeStatus = entry[1] ?? ' ';
    const filePath = entry.slice(3);
    const renamed = ['R', 'C'].includes(indexStatus) || ['R', 'C'].includes(worktreeStatus);
    const originalPath = renamed ? entries[++index] : undefined;
    changes.push({
      status: `${indexStatus}${worktreeStatus}`,
      indexStatus,
      worktreeStatus,
      path: filePath,
      ...(originalPath ? { originalPath } : {}),
    });
  }
  return changes;
}

function parseNumstat(text: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of text.split('\n')) {
    const [added, deleted] = line.split('\t');
    if (/^\d+$/.test(added ?? '')) additions += Number(added);
    if (/^\d+$/.test(deleted ?? '')) deletions += Number(deleted);
  }
  return { additions, deletions };
}

async function untrackedFileFacts(cwd: string, changes: GitChange[]): Promise<Array<{ path: string; additions: number; hash: string }>> {
  const facts = [];
  for (const change of changes.filter((item) => item.status === '??')) {
    const absolute = path.resolve(cwd, change.path);
    if (absolute !== cwd && !absolute.startsWith(`${cwd}${path.sep}`)) continue;
    const details = await stat(absolute).catch(() => undefined);
    if (!details?.isFile()) continue;
    if (details.size > MAX_UNTRACKED_HASH_BYTES) {
      facts.push({ path: change.path, additions: 0, hash: `large:${details.size}:${details.mtimeMs}` });
      continue;
    }
    const content = await readFile(absolute).catch(() => undefined);
    if (!content) continue;
    const binary = content.includes(0);
    const additions = binary || content.length === 0
      ? 0
      : content.toString('utf8').split('\n').length - (content.at(-1) === 10 ? 1 : 0);
    facts.push({ path: change.path, additions, hash: createHash('sha256').update(content).digest('hex') });
  }
  return facts;
}

function safeGitPath(cwd: string, relativePath: string): string | undefined {
  if (!relativePath || path.isAbsolute(relativePath) || relativePath.split(/[\\/]/).includes('..')) return;
  const absolute = path.resolve(cwd, relativePath);
  return absolute.startsWith(`${path.resolve(cwd)}${path.sep}`) ? absolute : undefined;
}

async function captureBaselineFiles(cwd: string, changes: GitChange[]): Promise<{ files: Record<string, BaselineFile>; incomplete: boolean }> {
  const paths = new Set(changes.flatMap((change) => [change.path, change.originalPath]
    .filter((value): value is string => typeof value === 'string' && isDevelopmentPath(value))));
  const files: Record<string, BaselineFile> = {};
  let totalBytes = 0;
  let incomplete = false;
  for (const relativePath of paths) {
    const absolute = safeGitPath(cwd, relativePath);
    if (!absolute) { incomplete = true; continue; }
    const details = await stat(absolute).catch(() => undefined);
    if (!details?.isFile()) { files[relativePath] = { exists: false }; continue; }
    if (details.size > MAX_BASELINE_FILE_BYTES || totalBytes + details.size > MAX_BASELINE_TOTAL_BYTES) {
      files[relativePath] = { exists: true };
      incomplete = true;
      continue;
    }
    const content = await readFile(absolute);
    totalBytes += content.length;
    files[relativePath] = { exists: true, contentBase64: content.toString('base64') };
  }
  return { files, incomplete };
}

export async function readGitSnapshot(cwd: string, includeDiffs = false, captureBaseline = false): Promise<GitSnapshot> {
  try {
    if ((await runGit(cwd, ['rev-parse', '--is-inside-work-tree'])).trim() !== 'true') {
      return { available: false, error: '当前项目还没有 Git 仓库' };
    }
    const statusText = await runGit(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const changes = parsePorcelain(statusText);
    const branchText = (await optionalGit(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']))?.trim();
    const headText = (await optionalGit(cwd, ['log', '-1', '--format=%H%x00%s']))?.trim();
    const [sha, message = ''] = headText?.split('\0') ?? [];
    const hasHead = Boolean(sha);
    const trackedDiff = hasHead
      ? await optionalGit(cwd, ['diff', '--numstat', 'HEAD']) ?? ''
      : `${await optionalGit(cwd, ['diff', '--cached', '--numstat']) ?? ''}\n${await optionalGit(cwd, ['diff', '--numstat']) ?? ''}`;
    const diffForFingerprint = hasHead
      ? await optionalGit(cwd, ['diff', '--binary', 'HEAD']) ?? ''
      : `${await optionalGit(cwd, ['diff', '--cached', '--binary']) ?? ''}\n${await optionalGit(cwd, ['diff', '--binary']) ?? ''}`;
    const untrackedFacts = await untrackedFileFacts(cwd, changes);
    const totals = parseNumstat(trackedDiff);
    totals.additions += untrackedFacts.reduce((sum, item) => sum + item.additions, 0);
    const fingerprint = createHash('sha256')
      .update(JSON.stringify({ branch: branchText || null, sha: sha || null, statusText, diffForFingerprint, untrackedFacts }))
      .digest('hex');
    const [unstagedDiff, stagedDiff] = includeDiffs
      ? await Promise.all([
          optionalGit(cwd, ['diff', '--no-ext-diff', '--unified=3']),
          optionalGit(cwd, ['diff', '--cached', '--no-ext-diff', '--unified=3']),
        ])
      : [undefined, undefined];
    const baseline = captureBaseline ? await captureBaselineFiles(cwd, changes) : undefined;
    return {
      available: true,
      branch: branchText || undefined,
      detached: !branchText,
      dirty: changes.length > 0,
      changes,
      additions: totals.additions,
      deletions: totals.deletions,
      ...(sha ? { commit: { sha, message } } : {}),
      fingerprint,
      ...(baseline ? { baselineFiles: baseline.files, baselineIncomplete: baseline.incomplete } : {}),
      ...(includeDiffs ? {
        unstagedDiff: (unstagedDiff ?? '').slice(0, 1_000_000),
        stagedDiff: (stagedDiff ?? '').slice(0, 1_000_000),
      } : {}),
    };
  } catch (error) {
    return { available: false, error: error instanceof Error ? error.message : 'Git 状态暂时无法读取' };
  }
}

async function gitBlob(cwd: string, sha: string, relativePath: string): Promise<Buffer | undefined> {
  try {
    const result = await execFileAsync(gitExecutable(), ['-C', cwd, 'show', `${sha}:${relativePath}`], {
      encoding: 'buffer', timeout: 30_000, maxBuffer: MAX_GIT_OUTPUT,
    }) as unknown as { stdout: Buffer };
    return Buffer.from(result.stdout);
  } catch { return undefined; }
}

async function baselineContent(cwd: string, before: GitSnapshot, relativePath: string): Promise<{ content?: Buffer; complete: boolean }> {
  if (before.baselineFiles && Object.hasOwn(before.baselineFiles, relativePath)) {
    const file = before.baselineFiles[relativePath];
    if (!file.exists) return { complete: true };
    if (file.contentBase64 === undefined) return { complete: false };
    return { content: Buffer.from(file.contentBase64, 'base64'), complete: true };
  }
  if (before.changes?.some(change => change.path === relativePath || change.originalPath === relativePath)) return { complete: false };
  if (!before.commit?.sha) return { complete: true };
  return { content: await gitBlob(cwd, before.commit.sha, relativePath), complete: true };
}

async function currentContent(cwd: string, relativePath: string): Promise<Buffer | undefined> {
  const absolute = safeGitPath(cwd, relativePath);
  if (!absolute) return;
  const details = await stat(absolute).catch(() => undefined);
  if (!details?.isFile()) return;
  if (details.size > MAX_UNTRACKED_HASH_BYTES) throw new Error('文件过大，无法计算本次代码变更');
  return readFile(absolute);
}

async function commitChangedPaths(cwd: string, before: GitSnapshot, after: GitSnapshot): Promise<string[]> {
  if (before.commit?.sha && after.commit?.sha && before.commit.sha !== after.commit.sha) {
    return (await runGit(cwd, ['diff', '--name-only', '-z', '--no-renames', before.commit.sha, after.commit.sha])).split('\0').filter(Boolean);
  }
  if (!before.commit?.sha && after.commit?.sha) {
    return (await runGit(cwd, ['ls-tree', '-r', '--name-only', '-z', after.commit.sha])).split('\0').filter(Boolean);
  }
  return [];
}

async function noIndexNumstat(cwd: string, beforeDirectory: string, afterDirectory: string): Promise<string> {
  try {
    return await runGit(cwd, ['diff', '--no-index', '--no-ext-diff', '--numstat', '-z', '-M', '--', beforeDirectory, afterDirectory]);
  } catch (error) {
    const { code, stdout } = error as { code?: unknown; stdout?: unknown };
    if (code === 1 && typeof stdout === 'string') return stdout;
    throw error;
  }
}

function parseDeltaFiles(numstat: string, beforeDirectory: string, afterDirectory: string): DevelopmentFile[] {
  const records = numstat.split('\0');
  const files: DevelopmentFile[] = [];
  for (let index = 0; index < records.length && records[index]; index += 3) {
    const [added, deleted] = records[index].split('\t');
    const previous = records[index + 1];
    const current = records[index + 2];
    if (!previous || !current) throw new Error('代码变更记录不完整');
    const oldPath = previous === '/dev/null' ? undefined : path.relative(beforeDirectory, previous);
    const newPath = current === '/dev/null' ? undefined : path.relative(afterDirectory, current);
    const relativePath = newPath ?? oldPath;
    if (!relativePath) throw new Error('代码变更路径不完整');
    files.push({
      path: relativePath,
      kind: !oldPath ? 'added' : !newPath ? 'deleted' : oldPath === newPath ? 'modified' : 'renamed',
      previousPath: oldPath !== newPath && newPath ? oldPath : undefined,
      additions: added === '-' ? undefined : Number(added),
      deletions: deleted === '-' ? undefined : Number(deleted),
    });
  }
  return files;
}

const DEVELOPMENT_EXTENSIONS = new Set([
  '.c', '.cc', '.clj', '.cljs', '.cpp', '.cs', '.css', '.cxx', '.dart', '.ejs', '.erl', '.ex', '.exs',
  '.fs', '.fsx', '.go', '.gradle', '.graphql', '.gql', '.h', '.hpp', '.htm', '.html', '.java', '.js', '.jsx',
  '.kt', '.kts', '.less', '.lua', '.m', '.mm', '.mjs', '.php', '.proto', '.ps1', '.py', '.rb', '.rs', '.sass',
  '.scala', '.scss', '.sh', '.sql', '.svelte', '.swift', '.tsx', '.ts', '.vue', '.xml', '.zsh',
]);

const DEVELOPMENT_FILES = new Set([
  '.dockerignore', '.editorconfig', '.env.example', '.gitattributes', '.gitignore', '.npmrc', '.nvmrc',
  'cargo.lock', 'cargo.toml', 'composer.json', 'composer.lock', 'dockerfile', 'eslint.config.js',
  'eslint.config.mjs', 'gemfile', 'gemfile.lock', 'go.mod', 'go.sum', 'gradle.properties', 'gradlew', 'gradlew.bat',
  'makefile', 'next.config.js', 'next.config.mjs', 'next.config.ts', 'package-lock.json', 'package.json',
  'pnpm-lock.yaml', 'pyproject.toml', 'requirements.txt', 'settings.gradle', 'settings.gradle.kts',
  'tailwind.config.js', 'tailwind.config.ts', 'tsconfig.json', 'vite.config.js', 'vite.config.ts', 'yarn.lock',
]);

const NON_DEVELOPMENT_EXTENSIONS = new Set([
  '.7z', '.aac', '.avi', '.bmp', '.csv', '.doc', '.docx', '.flac', '.gif', '.heic', '.jpeg', '.jpg',
  '.jsonl', '.key', '.log', '.m4a', '.md', '.mov', '.mp3', '.mp4', '.numbers', '.ods', '.odt', '.pages',
  '.pdf', '.png', '.ppt', '.pptx', '.rtf', '.svg', '.tar', '.tif', '.tiff', '.tsv', '.txt', '.wav', '.webm',
  '.webp', '.xls', '.xlsm', '.xlsx', '.zip',
]);

const DEVELOPMENT_DIRECTORIES = new Set([
  '.github', '.husky', 'api', 'app', 'bin', 'buildSrc', 'cmd', 'config', 'deploy', 'deployment', 'docker',
  'entry', 'gradle', 'infra', 'lib', 'migrations', 'packages', 'scripts', 'server', 'src', 'test', 'tests', 'tools',
]);

/** A Git change is development work only when its path is code, build/configuration, or test infrastructure. */
export function isDevelopmentPath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized.split('/').some((part) => part === '..')) return false;
  const parts = normalized.split('/');
  if (parts[0] === 'inbox' || parts[0] === 'outbox') return false;
  const basename = parts.at(-1)?.toLowerCase() ?? '';
  if (DEVELOPMENT_FILES.has(basename)) return true;
  const extension = path.extname(basename).toLowerCase();
  // User documents remain non-development even under a conventional source directory.
  if (NON_DEVELOPMENT_EXTENSIONS.has(extension)) return false;
  if (parts.slice(0, -1).some((part) => DEVELOPMENT_DIRECTORIES.has(part))) return true;
  return DEVELOPMENT_EXTENSIONS.has(extension);
}

export function developmentFilePaths(cwd: string, items: unknown[], previous: string[] = []): string[] {
  const files = new Set(previous);
  for (const value of items) {
    if (!value || typeof value !== 'object') continue;
    const item = value as Record<string, unknown>;
    if (item.type !== 'fileChange' || !Array.isArray(item.changes) ||
        (item.status !== undefined && item.status !== 'completed')) continue;
    for (const change of item.changes) {
      if (!change || typeof change.path !== 'string') continue;
      const relative = path.relative(cwd, path.resolve(cwd, change.path));
      if (isDevelopmentPath(relative)) files.add(relative);
      if (files.size >= MAX_RECORDED_FILES) return [...files];
    }
  }
  return [...files];
}

async function developmentDelta(cwd: string, before: GitSnapshot, after: GitSnapshot): Promise<DevelopmentDelta> {
  if (!before.available || !after.available || before.baselineIncomplete) return { complete: false };
  const candidates = new Set<string>([
    ...(before.changes ?? []).flatMap((change) => [change.path, change.originalPath].filter((value): value is string => Boolean(value))),
    ...(after.changes ?? []).flatMap((change) => [change.path, change.originalPath].filter((value): value is string => Boolean(value))),
    ...await commitChangedPaths(cwd, before, after),
  ].filter(isDevelopmentPath));
  if (!candidates.size) return { changedFiles: 0, additions: 0, deletions: 0, complete: true };
  const temporary = await mkdtemp(path.join(tmpdir(), 'palm-git-delta-'));
  const beforeDirectory = path.join(temporary, 'before');
  const afterDirectory = path.join(temporary, 'after');
  await Promise.all([mkdir(beforeDirectory), mkdir(afterDirectory)]);
  try {
    for (const relativePath of candidates) {
      const safeBefore = safeGitPath(beforeDirectory, relativePath);
      const safeAfter = safeGitPath(afterDirectory, relativePath);
      if (!safeBefore || !safeAfter) return { complete: false };
      const baseline = await baselineContent(cwd, before, relativePath);
      if (!baseline.complete) return { complete: false };
      const current = await currentContent(cwd, relativePath);
      if (baseline.content) { await mkdir(path.dirname(safeBefore), { recursive: true }); await writeFile(safeBefore, baseline.content); }
      if (current) { await mkdir(path.dirname(safeAfter), { recursive: true }); await writeFile(safeAfter, current); }
    }
    const numstat = await noIndexNumstat(cwd, beforeDirectory, afterDirectory);
    const files = parseDeltaFiles(numstat, beforeDirectory, afterDirectory);
    return {
      changedFiles: files.length,
      additions: files.reduce((total, file) => total + (file.additions ?? 0), 0),
      deletions: files.reduce((total, file) => total + (file.deletions ?? 0), 0),
      files: files.slice(0, MAX_RECORDED_FILES),
      complete: true,
    };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

export function verificationCommand(commandValue: unknown, exitCodeValue: unknown): VerificationCommand | undefined {
  const command = Array.isArray(commandValue)
    ? commandValue.map(String).join(' ')
    : typeof commandValue === 'string' ? commandValue : '';
  const exitCode = typeof exitCodeValue === 'number' && Number.isInteger(exitCodeValue) ? exitCodeValue : undefined;
  if (!command.trim() || exitCode === undefined) return;
  const shell = command.trim().replace(/^(?:(?:\/usr)?\/bin\/)?(?:bash|sh|zsh)\s+-[a-z]*c\s+/, '');
  const executable = shell.replace(/^(["'])(.*)\1$/, '$2');
  // Only accept a single verification command or an AND chain of verification commands.
  const commands = executable.split(/\s*&&\s*/);
  if (commands.some(part => /[|;&\n\r`()]|\$|--if-present\b/.test(part))) return;
  const verificationPattern = /^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|build|check|lint)(?::[\w-]+)*|(?:python(?:3)?\s+-m\s+)?pytest|python(?:3)?\s+-m\s+unittest|node\s+(?:--test|(?:\.\/)?tests\/[\w./-]+\.(?:mjs|cjs|js))|go\s+test|cargo\s+test|dotnet\s+test|mvn(?:w)?\s+(?:test|verify)|(?:\.\/)?gradlew?\s+(?:test|check)|make\s+(?:test|check)|(?:npx\s+)?tsc)(?=\s|$)/i;
  if (!commands.every(part => verificationPattern.test(part))) return;
  return { command: command.trim().slice(0, 500), status: exitCode === 0 ? 'passed' : 'failed', exitCode };
}

export async function aggregateDevelopmentResult(
  cwd: string,
  before: GitSnapshot | undefined,
  after: GitSnapshot,
  commands: VerificationCommand[],
  fileChangeDetected = false,
  taskStatus: 'completed' | 'failed' | 'interrupted' = 'completed',
  recordedFiles?: string[],
): Promise<DevelopmentResult> {
  const gitChanged = Boolean(
    before?.available && after.available && (
      before.fingerprint !== after.fingerprint ||
      before.branch !== after.branch ||
      before.commit?.sha !== after.commit?.sha
    ),
  );
  const comparable = Boolean(before?.available && after.available);
  const incomplete = { complete: false };
  const delta: DevelopmentDelta = gitChanged && before
    ? await developmentDelta(cwd, before, after).catch(() => incomplete)
    : comparable ? { changedFiles: 0, additions: 0, deletions: 0, complete: true } : incomplete;
  const detected = gitChanged
    ? delta.complete ? (delta.changedFiles ?? 0) > 0 : true
    : ((!before?.available || !after.available) && fileChangeDetected);
  const verificationStatus = commands.some((command) => command.status === 'failed')
    ? 'failed'
    : commands.length > 0 && commands.every((command) => command.status === 'passed')
      ? 'passed'
      : 'unverified';
  let summary: DevelopmentResult['summary'];
  if (!detected) summary = { status: 'clean', label: '本次执行没有检测到代码变化' };
  else if (taskStatus === 'interrupted') summary = { status: 'unknown', label: '任务被中断，请确认代码状态后再继续' };
  else if (taskStatus === 'failed') summary = { status: 'failed', label: '任务执行失败，请检查执行记录和变更' };
  else if (verificationStatus === 'failed') summary = { status: 'failed', label: '验证失败，需要继续处理' };
  else if (!after.available || !delta.complete) summary = { status: 'unknown', label: '本次代码变更暂时无法完整核对' };
  else if (verificationStatus === 'passed') summary = { status: 'ready', label: '本次记录的本地验证已通过' };
  else summary = { status: 'unverified', label: '代码已有修改，但尚未完成验证' };
  return {
    detected,
    recordedFiles: detected && recordedFiles?.length ? recordedFiles : undefined,
    git: {
      available: after.available,
      error: after.available ? undefined : (after.error || 'Git 状态暂时无法读取'),
      branch: after.branch,
      detached: after.detached,
      dirty: after.dirty,
      changedFiles: delta.changedFiles,
      additions: delta.additions,
      deletions: delta.deletions,
      deltaComplete: delta.complete,
      commit: after.commit,
      commitChanged: comparable ? before?.commit?.sha !== after.commit?.sha : undefined,
      files: delta.files,
    },
    verification: { status: verificationStatus, commands: [...commands] },
    summary,
  };
}
