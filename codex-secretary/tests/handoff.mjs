import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { getegid } from 'node:process';
import { mkdir, mkdtemp, readFile, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { ProjectWrites, registerHandoffRoutes } from '../dist-server/handoff-routes.js';
import { ProjectStore } from '../dist-server/project-store.js';

const appRoot = fileURLToPath(new URL('../', import.meta.url));
const helper = path.join(appRoot, 'antigravity-service', 'handoff_files.py');
const directory = await mkdtemp(path.join(tmpdir(), 'palm-handoff-'));
const workspace = path.join(directory, 'palm');
const root = path.join(directory, 'antigravity-work');
const state = path.join(directory, 'antigravity-state');
const socket = path.join(directory, 'web.sock');
const privateSocket = path.join(directory, 'handoff.sock');
const group = execFileSync('/usr/bin/getent', ['group', String(getegid())], { encoding: 'utf8' }).split(':')[0];
await Promise.all([mkdir(workspace), mkdir(root), mkdir(state)]);

let server, ag;
let projects, writes;
async function start() {
  const store = new ProjectStore(workspace);
  await store.initialize();
  const app = Fastify();
  const reservations = new ProjectWrites();
  registerHandoffRoutes(app, {
    workspace, helper, socket: privateSocket, projects: store, writes: reservations, codexIdle: () => true,
    requireOwner: (request, reply) => {
      if (request.headers['x-fixture'] === 'owner') return true;
      void reply.code(401).send({ error: 'unauthorized' });
      return false;
    },
  });
  projects = store;
  writes = reservations;
  server = app;
}

async function api(method, endpoint, payload, status = 200, owner = true) {
  const response = await server.inject({ method, url: endpoint.startsWith('/api/') ? endpoint : '/api/handoffs' + endpoint, payload,
    headers: owner ? { 'x-fixture': 'owner' } : {} });
  assert.equal(response.statusCode, status, `${method} ${endpoint}: ${response.body}`);
  return response.json();
}

async function agWeb(method, url, data) {
  const body = data ? JSON.stringify(data) : undefined;
  const output = execFileSync('/usr/bin/curl', ['-sS', '--fail-with-body', '--unix-socket', socket, '-X', method,
    '-H', 'Origin: http://fixture.test', '-H', 'Content-Type: application/json',
    ...(body ? ['--data-binary', body] : []), 'http://localhost/api/antigravity' + url]);
  return JSON.parse(output.toString());
}

function git(cwd, ...args) {
  return execFileSync('/usr/bin/git', ['-C', cwd, '-c', 'user.name=Handoff Fixture',
    '-c', 'user.email=handoff@example.invalid', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
async function begin(engine, project, notes, status = 200) {
  return api('POST', '/preview', { engine, project, notes }, status);
}
async function send(record) {
  return api('POST', '/' + record.id + '/send', {});
}
async function detail(record) { return api('GET', '/' + record.id); }
async function accept(record, version, status = 200) {
  return api('POST', '/' + record.id + '/accept', { engine: record.target.engine, targetVersion: version }, status);
}

try {
  ag = spawn('/usr/bin/python3', [path.join(appRoot, 'antigravity-service', 'server.py')], {
    stdio: ['ignore', 'ignore', 'inherit'],
    env: { ...process.env, STATE_DIRECTORY: state, PALM_AGY_WORK: root, PALM_AGY_WEB_SOCKET: socket,
      PALM_AGY_WEB_GROUP: group, PALM_HANDOFF_GROUP: group, PALM_AGY_ORIGIN: 'http://fixture.test' },
  });
  for (let attempt = 0;; attempt++) {
    if (await stat(privateSocket).catch(() => false)) break;
    assert.ok(attempt < 80 && ag.exitCode === null, 'private listener did not start');
    await setTimeout(50);
  }
  await start();
  await api('GET', '?engine=palm', undefined, 401, false);
  const source = await projects.createProject('接替讲义');
  const palm = projects.projectRoot(source.id);
  await writeFile(path.join(palm, 'outbox', '提纲.md'), '# 提纲\n');
  await writeFile(path.join(palm, '页码.txt'), '旧页码');
  await writeFile(path.join(palm, '.env'), 'fixture secret');
  await symlink(path.join(palm, '.env'), path.join(palm, '链接'));
  await writes.reserve(source.id, () => true, async () => assert.throws(() => writes.assertAvailable(source.id)));
  const first = await begin('palm', source.id, '请继续补充案例。');
  assert.equal(first.record.target.engine, 'antigravity');
  assert.deepEqual(first.review.changes.map((item) => item.path).sort(), ['outbox/提纲.md', 'work/页码.txt']);
  assert.equal((await begin('palm', source.id, '请继续补充案例。')).record.id, first.record.id);
  assert.ok(first.record.omitted.includes('work/.env'));
  assert.ok(first.record.omitted.includes('work/链接'));
  await writeFile(path.join(palm, '页码.txt'), '新页码');
  await api('POST', '/' + first.record.id + '/send', {}, 409);
  const draft = await begin('palm', source.id, '请继续补充案例。');
  await send(draft.record);
  await send(draft.record);
  assert.equal((await api('GET', '?engine=antigravity')).items.length, 1);
  assert.equal((await api('GET', '/' + draft.record.id + '/file?path=' + encodeURIComponent('outbox/提纲.md'))).text, '# 提纲\n');
  await server.close();
  await start();
  const offered = await detail(draft.record);
  const taken = await accept(offered.record, offered.review.targetVersion);
  assert.equal((await accept(offered.record, null)).record.target.id, taken.record.target.id);
  assert.ok(taken.record.chat);
  const agProject = path.join(root, taken.record.target.id);
  assert.equal(await readFile(path.join(agProject, 'outbox', '提纲.md'), 'utf8'), '# 提纲\n');
  assert.equal(await stat(path.join(agProject, '.env')).catch(() => null), null);
  const agState = await agWeb('GET', '/state?project=' + taken.record.target.id + '&chat=' + taken.record.chat);
  assert.equal(agState.chatId, taken.record.chat);
  await writeFile(path.join(agProject, 'outbox', '案例.md'), '案例正文');
  await rm(path.join(agProject, '页码.txt'));
  await writeFile(path.join(palm, 'outbox', '独立文件.md'), '本端继续编辑');
  const back = await begin('antigravity', taken.record.target.id, '案例已完成。');
  assert.equal(back.record.target.id, source.id);
  assert.deepEqual(back.review.changes.map((item) => item.operation).sort(), ['add', 'delete']);
  await send(back.record);
  await writeFile(path.join(palm, '页码.txt'), '掌心助理修改');
  await accept(back.record, back.review.targetVersion, 409);
  const conflict = await detail(back.record);
  assert.ok(conflict.review.changes.some((item) => item.operation === 'conflict'));
  await accept(back.record, conflict.review.targetVersion, 409);
  assert.equal(await stat(path.join(palm, 'outbox', '案例.md')).catch(() => null), null);
  await writeFile(path.join(palm, '页码.txt'), '新页码');
  const resolved = await detail(back.record);
  await accept(back.record, resolved.review.targetVersion);
  assert.equal(await readFile(path.join(palm, 'outbox', '案例.md'), 'utf8'), '案例正文');
  assert.equal(await readFile(path.join(palm, 'outbox', '独立文件.md'), 'utf8'), '本端继续编辑');
  assert.equal(await readFile(path.join(palm, '.env'), 'utf8'), 'fixture secret');
  assert.equal(await stat(path.join(palm, '页码.txt')).catch(() => null), null);
  const reverseSource = await agWeb('POST', '/projects', { name: '独立 Antigravity 项目' });
  await writeFile(path.join(root, reverseSource.id, 'draft.md'), '从 Antigravity 起步');
  const reverse = await begin('antigravity', reverseSource.id, '请在掌心助理继续。');
  await send(reverse.record);
  await accept(reverse.record, null);
  assert.equal(await readFile(path.join(projects.projectRoot(reverse.record.target.id), 'draft.md'), 'utf8'), '从 Antigravity 起步');

  const repository = await projects.createProject('浅克隆代码项目');
  const repoRoot = projects.projectRoot(repository.id);
  const origin = path.join(directory, 'origin');
  await mkdir(origin);
  git(origin, 'init', '--initial-branch=main');
  await writeFile(path.join(origin, 'README.md'), '基础');
  git(origin, 'add', 'README.md');
  git(origin, 'commit', '-m', 'base');
  await writeFile(path.join(origin, 'README.md'), '浅克隆头');
  git(origin, 'commit', '-am', 'shallow root');
  git(repoRoot, 'clone', '--depth=1', 'file://' + origin, 'repository');
  await projects.setProjectWorkdir(repository.id, 'repository');
  const work = projects.projectWorkdir(repository.id);
  await writeFile(path.join(work, 'README.md'), '未提交');
  await begin('palm', repository.id, '请补充功能。', 409);
  git(work, 'restore', 'README.md');
  const fromGit = await begin('palm', repository.id, '请补充功能。');
  await send(fromGit.record);
  await accept(fromGit.record, null);
  const gitDestination = path.join(root, fromGit.record.target.id, 'repository');
  assert.equal(git(gitDestination, 'rev-parse', 'HEAD'), git(work, 'rev-parse', 'HEAD'));
  assert.equal(git(gitDestination, 'rev-list', '--count', 'HEAD'), '1');
  await writeFile(path.join(gitDestination, 'README.md'), '交回的新提交');
  git(gitDestination, 'commit', '-am', 'finish');
  const gitBack = await begin('antigravity', fromGit.record.target.id, '新功能已提交。');
  await send(gitBack.record);
  const gitReview = await detail(gitBack.record);
  await accept(gitBack.record, gitReview.review.targetVersion);
  assert.equal(git(work, 'rev-parse', 'HEAD'), git(gitDestination, 'rev-parse', 'HEAD'));
  assert.equal(git(work, 'status', '--porcelain'), '');
  assert.equal(await readFile(path.join(work, 'README.md'), 'utf8'), '交回的新提交');

  const dirtySource = await projects.createProject('未提交改动验证');
  const dirtyWork = path.join(projects.projectRoot(dirtySource.id), 'repository');
  await mkdir(dirtyWork);
  await projects.setProjectWorkdir(dirtySource.id, 'repository');
  git(dirtyWork, 'init', '--initial-branch=main');
  await writeFile(path.join(dirtyWork, 'notes.md'), '提交的讲义');
  await writeFile(path.join(dirtyWork, 'other.md'), '提交的旁稿');
  await writeFile(path.join(dirtyWork, 'remove.md'), '将删除');
  git(dirtyWork, 'add', '.');
  git(dirtyWork, 'commit', '-m', 'base');
  await writeFile(path.join(dirtyWork, 'notes.md'), '暂存的讲义');
  git(dirtyWork, 'add', 'notes.md');
  await writeFile(path.join(dirtyWork, 'notes.md'), '工作区的讲义');
  await writeFile(path.join(dirtyWork, 'other.md'), '不转交的旁稿');
  await writeFile(path.join(dirtyWork, 'extra.bin'), Buffer.from([0, 100, 27]));
  await rm(path.join(dirtyWork, 'remove.md'));
  const index = await readFile(path.join(dirtyWork, '.git', 'index'));
  const choices = await api('POST', '/choices', { engine: 'palm', project: dirtySource.id });
  assert.deepEqual(choices.files.map((item) => item.path), ['work/extra.bin', 'work/notes.md', 'work/other.md', 'work/remove.md']);
  const gitInventory = await api('POST', '/inventory', { engine: 'palm', project: dirtySource.id });
  assert.ok(gitInventory.gitDirty && gitInventory.bundleSize > 0);
  assert.ok(gitInventory.files.every((item) => item.locked));
  assert.equal(gitInventory.edits.find((item) => item.path === 'work/remove.md').size, null);
  const gitDraft = await api('POST', '/preview', { engine: 'palm', project: dirtySource.id, notes: '预检版本包',
    selection: [], excluded: [] });
  assert.equal(gitDraft.record.bundleSize, gitInventory.bundleSize);
  assert.equal(gitDraft.record.size, gitInventory.bundleSize + gitInventory.files.reduce((sum, item) => sum + item.size, 0));
  const pick = await api('POST', '/preview', { engine: 'palm', project: dirtySource.id, notes: '只带两个文件',
    selection: ['work/notes.md', 'work/extra.bin'] });
  await send(pick.record);
  await accept(pick.record, null);
  const alternate = path.join(root, pick.record.target.id, 'repository');
  assert.equal(await readFile(path.join(alternate, 'notes.md'), 'utf8'), '工作区的讲义');
  assert.equal(await readFile(path.join(alternate, 'other.md'), 'utf8'), '提交的旁稿');
  assert.equal(await readFile(path.join(alternate, 'remove.md'), 'utf8'), '将删除');
  assert.deepEqual(await readFile(path.join(dirtyWork, '.git', 'index')), index);
  assert.deepEqual(await readFile(path.join(alternate, 'extra.bin')), Buffer.from([0, 100, 27]));

  await writeFile(path.join(alternate, 'notes.md'), '对方的新讲义');
  await writeFile(path.join(alternate, 'extra.bin'), Buffer.from([0, 120, 29]));
  await writeFile(path.join(dirtyWork, 'notes.md'), '本地的新讲义');
  const dirtyReturn = await api('POST', '/preview', { engine: 'antigravity', project: pick.record.target.id, notes: '交回两个文件',
    selection: ['work/notes.md', 'work/extra.bin'] });
  await send(dirtyReturn.record);
  const dirtyReview = await detail(dirtyReturn.record);
  assert.equal(dirtyReview.review.changes.find((item) => item.path === 'work/notes.md').operation, 'conflict');
  const conflictText = await api('GET', '/' + dirtyReturn.record.id + '/file?path=work%2Fnotes.md');
  assert.deepEqual(conflictText, { text: '对方的新讲义', target: '本地的新讲义' });
  await api('POST', '/' + dirtyReturn.record.id + '/accept', { engine: 'palm', targetVersion: dirtyReview.review.targetVersion,
    paths: ['work/extra.bin'] });
  assert.deepEqual(await readFile(path.join(dirtyWork, 'extra.bin')), Buffer.from([0, 120, 29]));
  assert.deepEqual(await readFile(path.join(dirtyWork, '.git', 'index')), index);
  assert.equal(await readFile(path.join(dirtyWork, 'notes.md'), 'utf8'), '本地的新讲义');
  assert.equal(await readFile(path.join(alternate, 'notes.md'), 'utf8'), '对方的新讲义');
  assert.equal(await stat(path.join(dirtyWork, 'remove.md')).catch(() => null), null);
  await writeFile(path.join(dirtyWork, '.env'), '合入后新增本地文件');
  await api('POST', '/' + dirtyReturn.record.id + '/restore', { engine: 'palm' }, 409);
  assert.equal(await readFile(path.join(dirtyWork, '.env'), 'utf8'), '合入后新增本地文件');
  await rm(path.join(dirtyWork, '.env'));
  assert.equal((await api('POST', '/' + dirtyReturn.record.id + '/restore', { engine: 'palm' })).record.state, 'restored');
  assert.equal((await api('POST', '/' + dirtyReturn.record.id + '/restore', { engine: 'palm' })).record.state, 'restored');
  assert.deepEqual(await readFile(path.join(dirtyWork, 'extra.bin')), Buffer.from([0, 100, 27]));
  assert.deepEqual(await readFile(path.join(dirtyWork, '.git', 'index')), index);
  const palmReviewId = 'review-turn-1';
  await projects.rememberThread('review-thread', source.id, '讲义修改');
  await projects.rememberTask(palmReviewId, 'review-thread', source.id, '复核讲义边界');
  const ask = { engine: 'palm', project: source.id, task: palmReviewId, notes: '请检查遗漏的案例。' };
  await api('POST', '/preview', ask, 409);
  await projects.finishTask('review-thread', palmReviewId, 'completed');
  const reviewRequest = await api('POST', '/preview', ask);
  assert.equal(reviewRequest.record.task.title, '复核讲义边界');
  assert.equal(reviewRequest.record.existing, false);
  assert.match(reviewRequest.record.target.name, /^复核/u);
  assert.match(reviewRequest.record.version, /^[0-9a-f]{64}$/);
  await send(reviewRequest.record);
  const listAttention = async () => (await api('GET', '/api/attention')).items;
  await api('GET', '/api/attention', undefined, 401, false);
  assert.equal((await listAttention()).find((item) => item.id === reviewRequest.record.id).kind, 'handoff');
  const reportBody = { engine: 'antigravity', outcome: 'findings', text: 'outbox/提纲.md:1 缺少边界案例。' };
  await api('POST', '/' + reviewRequest.record.id + '/report', reportBody, 409);
  const reviewCopy = (await accept(reviewRequest.record, null)).record;
  assert.equal((await listAttention()).find((item) => item.id === reviewRequest.record.id).handoffTab, 'history');
  const reviewCopyPath = path.join(root, reviewCopy.target.id);
  assert.equal((await agWeb('GET', `/state?project=${reviewCopy.target.id}&chat=${reviewCopy.chat}`)).turns.length, 0);
  await writeFile(path.join(reviewCopyPath, 'outbox', '提纲.md'), '副本中的试改');
  await begin('antigravity', reviewCopy.target.id, '交回复核副本', 409);
  await api('POST', '/' + reviewRequest.record.id + '/report', { ...reportBody, engine: 'palm' }, 409);
  await api('POST', '/' + reviewRequest.record.id + '/report', reportBody);
  assert.ok(!(await listAttention()).some((item) => item.id === reviewRequest.record.id));
  await api('POST', '/' + reviewRequest.record.id + '/report', reportBody);
  await api('POST', '/' + reviewRequest.record.id + '/report', { ...reportBody, text: '重复覆盖' }, 409);
  const original = await api('GET', `?engine=palm&project=${source.id}&task=${palmReviewId}`);
  assert.equal(original.items.length, 1);
  assert.equal(original.items[0].report.text, reportBody.text);
  assert.equal((await api('GET', '/' + reviewRequest.record.id + '?engine=palm')).versionStatus, 'same');
  assert.equal(await readFile(path.join(palm, 'outbox', '提纲.md'), 'utf8'), '# 提纲\n');
  await writeFile(path.join(palm, 'outbox', '提纲.md'), '后续新版本');
  assert.equal((await api('GET', '/' + reviewRequest.record.id + '?engine=palm')).versionStatus, 'changed');

  const agTaskId = 'f'.repeat(32);
  const agChat = await agWeb('POST', '/chats', { project: reverseSource.id, title: 'AG 源任务' });
  execFileSync('/usr/bin/python3', ['-c', `import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("INSERT INTO turns (id,chat_id,prompt,status,created) VALUES (?,?,?,?,?)", (sys.argv[2],sys.argv[3],"检查课程例子","completed",1))`,
    path.join(state, 'app.sqlite3'), agTaskId, agChat.id]);
  const reverseReview = await api('POST', '/preview', { engine: 'antigravity', project: reverseSource.id, task: agTaskId, notes: '请复核案例。' });
  await send(reverseReview.record);
  await accept(reverseReview.record, null);
  await api('POST', '/' + reverseReview.record.id + '/report', { engine: 'palm', outcome: 'passed', text: '已检查，案例正确。' });
  const submitted = 'pending:attention-review';
  await projects.rememberTask(submitted, 'review-thread', source.id, '提交结果待核对');
  const failure = 'attention-palm-failure';
  await projects.rememberTask(failure, 'review-thread', source.id, '掌心助理失败任务');
  await projects.finishTask('review-thread', failure, 'failed', '模拟失败');
  const agFailure = 'd'.repeat(32);
  const agInterrupted = 'e'.repeat(32);
  execFileSync('/usr/bin/python3', ['-c', `import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    db.executemany("INSERT INTO turns (id,chat_id,prompt,status,created,needs_review) VALUES (?,?,?,?,?,?)", [
        (sys.argv[3],sys.argv[2],"AG 失败任务","failed",2,0),
        (sys.argv[4],sys.argv[2],"AG 中断任务","interrupted",3,1),
    ])`, path.join(state, 'app.sqlite3'), agChat.id, agFailure, agInterrupted]);
  const items = await listAttention();
  assert.deepEqual(items.filter((item) => [failure, agFailure].includes(item.id)).map((item) => item.engine).sort(), ['antigravity', 'palm']);
  assert.equal(items.find((item) => item.id === submitted).kind, 'review');
  assert.equal(items.find((item) => item.id === agInterrupted).kind, 'review');
  await api('POST', '/api/attention/dismiss', { engine: 'palm', project: source.id, task: submitted }, 409);
  await api('POST', '/api/attention/dismiss', { engine: 'palm', project: source.id, task: failure });
  await api('POST', '/api/attention/dismiss', { engine: 'antigravity', project: reverseSource.id, task: agFailure });
  assert.equal(projects.taskRecord(source.id, failure).status, 'failed');
  const exact = await agWeb('GET', `/tasks?project=${reverseSource.id}&task=${agFailure}`);
  assert.deepEqual(exact.tasks.map((task) => task.id), [agFailure]);
  assert.equal(exact.tasks[0].status, 'failed');
  const largeSource = await projects.createProject('预检大附件');
  const sourceFolder = projects.projectRoot(largeSource.id);
  const largeName = 'inbox/大附件.bin';
  const updatedName = 'outbox/摘要.txt';
  await writeFile(path.join(sourceFolder, largeName), '');
  await truncate(path.join(sourceFolder, largeName), 33 * 1024 ** 2);
  await writeFile(path.join(sourceFolder, 'inbox', '共同材料.txt'), '旧材料');
  await writeFile(path.join(sourceFolder, updatedName), '第一版');
  await writeFile(path.join(sourceFolder, '.env'), 'fixture secret');
  const inventory = await api('POST', '/inventory', { engine: 'palm', project: largeSource.id });
  assert.equal(inventory.files.find((item) => item.path === largeName).size, 33 * 1024 ** 2);
  assert.ok(inventory.omitted.some((item) => item.path === 'work/.env' && item.reason.includes('受保护')));
  const fromPalm = { engine: 'palm', project: largeSource.id, notes: '先交接小文件' };
  await api('POST', '/preview', { ...fromPalm, excluded: [] }, 409);
  const preflight = await api('POST', '/preview', { ...fromPalm, excluded: [largeName] });
  assert.equal(preflight.record.fileCount, 2);
  await send(preflight.record);
  await accept(preflight.record, null);
  const destination = path.join(root, preflight.record.target.id);
  assert.equal(await stat(path.join(destination, largeName)).catch(() => null), null);
  assert.equal(await readFile(path.join(destination, updatedName), 'utf8'), '第一版');
  await writeFile(path.join(destination, updatedName), '第二版');
  await writeFile(path.join(destination, 'inbox', '共同材料.txt'), '接收侧还有修改');
  const reverseInventory = await api('POST', '/inventory', { engine: 'antigravity', project: preflight.record.target.id });
  assert.equal(reverseInventory.files.length, 2);
  const preflightBack = await api('POST', '/preview', { engine: 'antigravity', project: preflight.record.target.id,
    notes: '仅交回摘要', excluded: ['inbox/共同材料.txt'] });
  assert.deepEqual(preflightBack.review.changes.map((entry) => entry.path), [updatedName]);
  await send(preflightBack.record);
  await accept(preflightBack.record, preflightBack.review.targetVersion);
  assert.equal(await readFile(path.join(sourceFolder, 'inbox', '共同材料.txt'), 'utf8'), '旧材料');
  assert.equal((await stat(path.join(sourceFolder, largeName))).size, 33 * 1024 ** 2);
  assert.equal(await readFile(path.join(sourceFolder, updatedName), 'utf8'), '第二版');
  await server.close();
  await start();
  assert.ok(!(await listAttention()).some((item) => [failure, agFailure].includes(item.id)));
  assert.ok((await listAttention()).some((item) => item.id === agInterrupted));
  assert.equal((await api('GET', `?engine=antigravity&project=${reverseSource.id}&task=${agTaskId}`)).items[0].report.outcome, 'passed');
  console.log('Manual reviews passed: both ways, completed-task validation, independent copies, report publication, version drift and restart.');
  console.log('Attention list passed: owner access, handoff and review transitions, exact-task lookup and persisted failure dismissals.');
  console.log('Preflight passed: Git bundle accounting, oversized attachment removal, both directions and exclusion preservation.');
  console.log('Handoff passed: both ways, restart, conflicts, clean shallow Git, selective dirty Git, partial apply, preserved index and guarded restore.');
} finally {
  if (server) await server.close();
  if (ag && ag.exitCode === null) {
    const stopped = once(ag, 'exit');
    ag.kill('SIGTERM');
    await stopped;
  }
  await rm(directory, { recursive: true, force: true });
}
