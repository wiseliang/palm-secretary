import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import { WebSocket } from 'ws';
import { createSession } from '../dist-server/auth.js';

const temporary = await mkdtemp(path.join(tmpdir(), 'palm-workbook-dialog-'));
const preload = path.join(temporary, 'transport.mjs');
const mock = path.join(temporary, 'codex.mjs');
const trace = path.join(temporary, 'trace.ndjson');
const marker = 'workbook-fixture-test-token';
const secret = 'palm-workbook-dialog-test-session';
const origin = 'http://127.0.0.1:4596';

await writeFile(preload, String.raw`
const upstream = globalThis.fetch;
globalThis.fetch = async function(url, options) {
  if (new URL(url).origin !== 'https://wiseliang.cloud') return upstream(url, options);
  if (options.method !== 'GET' || options.headers.Authorization !== 'Bearer workbook-fixture-test-token') throw Error('Invalid fixture authorization');
  const headers = {'X-Palm-User':'fixture-account'};
  const value = new URL(url);
  const entry = {id:'record-1',title:'夜班安全培训',link:'/palm-work/#/records/record-1',outcome:'新增夜班培训'};
  if (value.pathname.endsWith('record-1')) return Response.json({record:entry,next:null,evidence:[
    {name:'培训材料.pdf',origin:'ocr',section:3,excerpt:'新增夜班培训。'},
    {name:'复盘录音.mp3',origin:'speech',start:74250,excerpt:'复核时间。'}]}, {headers});
  const month=value.searchParams.get('month');
  return Response.json({rows:month?[{...entry,occurred:'2026-'+month+'-20'}]:[],next:null}, {headers});
};
`);

await writeFile(mock, String.raw`
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
if (process.env.SESSION_SECRET || process.env.WORKBOOK_STORAGE_SECRET) throw Error('Stored secret present in agent environment');
let turn=0;
const write = (value) => process.stdout.write(JSON.stringify(value)+'\n');
for await (const line of createInterface({input:process.stdin})) {
  const request=JSON.parse(line);
  appendFileSync(process.env.MOCK_WORKBOOK_TRACE,line+'\n');
  if (!request.id) continue;
  if (request.method === 'initialize') write({id:request.id,result:{}});
  else if (request.method === 'model/list') write({id:request.id,result:{data:[]}});
  else if (request.method === 'thread/start') {
    if (!request.params.dynamicTools?.some(tool=>tool.name==='search_work_records')) throw Error('Workbook tool not registered');
    write({id:request.id,result:{thread:{id:'fixture-thread'}}});
  } else if (request.method === 'thread/read') write({id:request.id,result:{thread:{id:'fixture-thread',turns:[]}}});
  else if (request.method === 'turn/start') {
    turn++;
    const turnId='t'+turn;
    const args=turn===3?{id:'record-1'}:{year:2026,month:turn===1?11:10,project:'安全培训'};
    write({id:request.id,result:{turn:{id:turnId,status:'inProgress'}}});
    write({id:5000+turn,method:'item/tool/call',params:{threadId:'fixture-thread',turnId,namespace:null,callId:'tool-'+turn,
      tool:turn===3?'get_work_record_evidence':'search_work_records',arguments:args}});
  } else if (request.id>=5001 && request.result) {
    const output=JSON.parse(request.result.contentItems[0].text);
    if (!request.result.success) throw Error('Workbook call failed: '+JSON.stringify(output));
    const turnId='t'+turn;
    let delta;
    if (turn === 3) {
      if (output.evidence[0].section!==3 || output.evidence[1].time!=='01:14') throw Error('Evidence location invalid');
      delta='依据是['+output.record.title+']('+output.record.link+') · 《培训材料.pdf》第 3 页 · 录音 01:14。';
    } else {
      const month=turn===1?'11':'10';
      if (output.query.month!==Number(month) || !output.rows[0].occurred.includes('-'+month+'-')) throw Error('Month not changed');
      delta='查阅 2026 年 '+month+' 月安全培训。['+output.rows[0].title+']('+output.rows[0].link+')。';
    }
    write({method:'item/agentMessage/delta',params:{threadId:'fixture-thread',turnId,delta}});
    write({method:'turn/completed',params:{threadId:'fixture-thread',turn:{id:turnId,status:'completed'}}});
  } else write({id:request.id,result:{}});
}
`);

const child = spawn(process.execPath, ['--import', preload, 'dist-server/index.js'], {
  env: { ...process.env, APP_ORIGIN: origin, APP_PORT: '4596', WORKSPACE_ROOT: temporary, CODEX_BIN: process.execPath,
    CODEX_ARGS_PREFIX_JSON: JSON.stringify([mock]), SESSION_SECRET: secret, WORKBOOK_STORAGE_SECRET: 'fixture-at-rest-key',
    MOCK_WORKBOOK_TRACE: trace, TASK_STOP_FREE_BYTES: '1', CODEX_VERSION_CHECK_ENABLED: '0', LOG_LEVEL: 'silent' },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (chunk) => { stderr += chunk; });
let socket;
try {
  const wait = async (predicate) => {
    for (let n = 0; n < 150; n++) {
      if (await predicate()) return;
      await sleep(30);
    }
    throw new Error('Fixture wait timed out');
  };
  await wait(async () => (await fetch(origin + '/api/health').catch(() => null))?.ok);
  const cookie = 'palm_session=' + createSession(secret, 1);
  const headers = { Cookie: cookie, Origin: origin };
  const bound = await fetch(origin + '/api/workbook/connection', { method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: marker }) });
  assert.equal(bound.status, 200);
  socket = new WebSocket(origin.replace('http:', 'ws:') + '/api/ws', { headers });
  const messages = [];
  socket.on('message', (data) => messages.push(JSON.parse(data)));
  await once(socket, 'open');
  const questions = ['回顾 2026 年 11 月安全培训', '和 10 月比呢', '第二条依据是什么'];
  const answers = [];
  for (let index = 0; index < questions.length; index++) {
    socket.send(JSON.stringify({ type:'turn.start', projectId:'default', text:questions[index],
      ...(index ? { threadId:'fixture-thread' } : {}), clientRequestId:randomUUID() }));
    const turnId = 't' + (index + 1);
    await wait(() => messages.some((event) => event.type === 'task.finished' && event.payload.turnId === turnId));
    const delta = messages.find((event) => event.payload?.method === 'item/agentMessage/delta' && event.payload.params.turnId === turnId);
    assert.ok(delta);
    answers.push(delta.payload.params.delta);
  }
  assert.match(answers[0], /11 月/);
  assert.match(answers[1], /10 月/);
  assert.match(answers[2], /第 3 页 · 录音 01:14/);
  for (const text of [JSON.stringify(messages), await readFile(trace, 'utf8'), stderr]) assert.ok(!text.includes(marker));
  console.log(answers.join('\n'));
  console.log('Workbook dialog passed: real Palm HTTP and WebSocket, three mock Codex turns, scoped dynamic tools and no token in RPC.');
} finally {
  socket?.terminate();
  const exited = child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : once(child, 'exit');
  child.kill('SIGTERM');
  const timeout = setTimeout(() => { child.kill('SIGKILL'); }, 2000);
  await exited;
  clearTimeout(timeout);
  await rm(temporary, { force: true, recursive: true });
}
