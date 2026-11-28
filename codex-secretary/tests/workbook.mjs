import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import Fastify from 'fastify';
import { Workbook, registerWorkbook, workbookError } from '../dist-server/workbook.js';

const folder = await mkdtemp(path.join(tmpdir(), 'palm-workbook-'));
const allRequests = [];
const first = 'fixture-token-A@example';
const second = 'fixture-token-B@example';
const active = new Map([[first, 'a'], [second, 'b']]);
let incorrectAccount = false;
const evidence = [{ name: '安全培训.pdf', ext: 'pdf', section: 3, origin: 'ocr', excerpt: '新增夜班培训。' },
  { name: '回顾录音.mp3', ext: 'mp3', start: 74250, origin: 'speech', excerpt: '核对当月记录。' }];
const workbook = new Workbook(folder, 'test-fixture-secret', async (url, opts) => {
  assert.equal(opts.method, 'GET');
  assert.equal(opts.redirect, 'error');
  assert.equal(url.origin, 'https://wiseliang.cloud');
  const token = opts.headers.Authorization.slice(7);
  const account = active.get(token);
  allRequests.push([url.pathname, [...url.searchParams]]);
  if (!account) return new Response('reflected-token=' + token, { status: 401 });
  const headers = { 'X-Palm-User': incorrectAccount ? account + '-wrong' : account };
  const recordId = url.pathname.split('/').pop();
  const prefix = { id: account + '-1', title: '安全培训记录', project: '安全培训', occurred: '2025-12-15',
    link: '/palm-work/#/records/' + account + '-1', outcome: '仅测试脱敏 ' + token };
  if (recordId !== 'review') {
    if (recordId !== account + '-1') return new Response('', { status: 404 });
    return Response.json({ record: prefix, evidence, next: null }, { headers });
  }
  if (url.searchParams.size === 1) return Response.json({ rows: [], next: null }, { headers });
  if (url.searchParams.get('q') === '无内容') return Response.json({ rows: [], next: null }, { headers });
  if (url.searchParams.get('month') === '10') return Response.json({ rows: [{ ...prefix, occurred: '2026-10-20' }], next: null }, { headers });
  const page = +url.searchParams.get('page');
  const rows = [{ ...prefix, id: account + '-' + page, occurred: page === 1 ? '2025-12-15' : '2026-01-15',
    evidence }];
  return Response.json({ rows, next: page < 4 ? (page === 2 ? '?page=3' : page + 1) : null }, { headers });
});
const app = Fastify();
registerWorkbook(app, workbook, (request, reply) => {
  const owner = request.headers['x-fixture-owner'];
  if (owner === 'alice' || owner === 'bob') return owner;
  void reply.code(401).send({ error: '请登录' });
});
try {
  const connection = (method, owner, payload) => app.inject({ method, url: '/api/workbook/connection',
    headers: owner ? { 'x-fixture-owner': owner } : {}, payload });
  assert.equal((await connection('GET')).statusCode, 401);
  assert.equal((await connection('POST', 'alice', { token: first })).json().state, 'bound');
  assert.equal((await connection('POST', 'bob', { token: second })).json().state, 'bound');
  for (const filename of await readdir(folder)) assert.ok(!(await readFile(path.join(folder, filename), 'utf8')).includes('fixture-token'));
  const range = { from: '2025-12-15', to: '2026-01-15', project: '安全培训', q: '夜班' };
  const prior = await workbook.execute('alice', 'thread', 'search_work_records', range);
  assert.equal(prior.count, 3);
  assert.equal(prior.complete, false);
  assert.equal(prior.next, 4);
  assert.deepEqual(prior.query, range);
  assert.equal(prior.rows[0].occurred, range.from);
  assert.equal(prior.rows[1].occurred, range.to);
  assert.ok(!JSON.stringify(prior).includes(first));
  const after = await workbook.execute('alice', 'thread', 'search_work_records', { ...range, page: prior.next });
  assert.equal(after.count, 1);
  assert.equal(after.complete, true);
  assert.deepEqual(Object.fromEntries(allRequests[3][1]), { ...range, page: '2' });
  const oct = await workbook.execute('alice', 'thread', 'search_work_records', { year: 2026, month: 10, project: '安全培训' });
  assert.equal(oct.rows[0].occurred, '2026-10-20');
  assert.equal((await workbook.execute('alice', 'thread', 'search_work_records', { q: '无内容' })).count, 0);
  await assert.rejects(workbook.execute('alice', 'thread', 'search_work_records', { year: 2026, from: range.from }), (err) => workbookError(err).status === 400);
  const details = await workbook.execute('alice', 'thread', 'get_work_record_evidence', { id: 'a-1', q: '夜班' });
  assert.equal(details.evidence[0].section, 3);
  assert.equal(details.evidence[1].time, '01:14');
  assert.equal(details.record.link, 'https://wiseliang.cloud/palm-work/#/records/a-1');
  await workbook.execute('bob', 'thread', 'search_work_records', range);
  await assert.rejects(workbook.execute('bob', 'thread', 'get_work_record_evidence', { id: 'a-1' }), (err) => workbookError(err).status === 404);
  await assert.rejects(workbook.execute('alice', 'unrelated-thread', 'get_work_record_evidence', { id: 'a-1' }), (err) => workbookError(err).status === 404);
  incorrectAccount = true;
  await assert.rejects(workbook.execute('alice', 'thread', 'search_work_records', range), (err) => workbookError(err).status === 403);
  incorrectAccount = false;
  active.delete(first);
  await assert.rejects(workbook.execute('alice', 'thread', 'get_work_record_evidence', { id: 'a-1' }), (err) => workbookError(err).status === 401 && !err.message.includes(first));
  assert.equal((await connection('GET', 'alice')).json().state, 'expired');
  assert.equal((await connection('GET', 'bob')).json().state, 'bound');
  assert.equal((await connection('POST', 'alice', { token: second })).json().state, 'bound');
  await assert.rejects(workbook.execute('alice', 'thread', 'get_work_record_evidence', { id: 'a-1' }), (err) => workbookError(err).status === 404);
  assert.equal((await connection('DELETE', 'alice')).json().state, 'unbound');
  assert.equal((await connection('GET', 'bob')).json().state, 'bound');
  console.log('Workbook fixtures passed: binding, four pages, date bounds, comparison filters, evidence location, owner and thread isolation, token revocation, replacement and unlink.');
} finally {
  await app.close();
  await rm(folder, { recursive: true, force: true });
}
