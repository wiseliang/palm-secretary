'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, ArrowsLeftRight, FileText, X } from '@phosphor-icons/react';

export type HandoffEngine = 'palm' | 'antigravity';
export type HandoffTab = 'send' | 'inbox' | 'history';
export type ReviewSource = { id: string; title: string; outputs?: string[] };
type ReviewTask = ReviewSource & { outputs: string[]; verification?: { status: string; passed: number; failed: number } };
type ReportOutcome = 'passed' | 'findings' | 'blocked';
type Report = { outcome: ReportOutcome; text: string; submitted: number };
type ProjectRef = { engine: HandoffEngine; id: string; name: string };
export type HandoffRecord = {
  id: string; state: 'draft' | 'pending' | 'applying' | 'accepted' | 'cancelled' | 'restored'; created: number;
  source: ProjectRef; target: ProjectRef; existing: boolean; notes: string; recent: string[];
  size: number; git: string | null; omitted: string[]; chat?: string; recovery?: boolean; selectable?: boolean;
  task?: ReviewTask; report?: Report; version?: string;
  fileCount?: number; bundleSize?: number; excluded?: string[];
};
type Change = { path: string; operation: 'add' | 'update' | 'delete' | 'conflict'; size?: number };
type Review = { changes: Change[]; gitChange: boolean; gitConflict: boolean; targetVersion: string | null };
type Detail = { record: HandoffRecord; review?: Review | null; reviewError?: string; versionStatus?: 'same' | 'changed' | 'unknown' };
type Inventory = {
  files: { path: string; size: number; locked: boolean }[];
  edits: { path: string; size: number | null; operation: 'add' | 'update' | 'delete' }[];
  omitted: { path: string; reason: string }[];
  git: string | null; gitDirty: boolean; bundleSize: number; maxBytes: number; maxFiles: number;
};

const fileSections = { inbox: '附件', outbox: '成果', work: '工作区文件' };

function fileSize(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KiB';
  return (bytes / 1024 ** 2).toFixed(2) + ' MiB';
}

function inventoryTotal(inventory: Inventory, excluded: string[], edits: string[]) {
  const files = new Map(inventory.files.filter(({ path }) => !excluded.includes(path)).map(({ path, size }) => [path, size]));
  for (const edit of inventory.edits) if (edits.includes(edit.path)) {
    if (edit.size === null) files.delete(edit.path);
    else files.set(edit.path, edit.size);
  }
  return { count: files.size, bytes: inventory.bundleSize + [...files.values()].reduce((sum, size) => sum + size, 0) };
}

function selectedPaths(value: Detail) {
  return value.record.existing && value.review && !value.review.gitChange && value.review.changes.length
    ? value.review.changes.filter((change) => change.operation !== 'conflict').map((change) => change.path) : undefined;
}

const names = { palm: '掌心助理', antigravity: 'Antigravity' };
const phases = { draft: '待确认', pending: '待接手', applying: '结果待确认', accepted: '已接手', cancelled: '已撤回', restored: '已恢复' };
const changes = { add: '新增', update: '修改', delete: '删除', conflict: '冲突' };
const tabs: Record<HandoffTab, string> = { send: '转交当前项目', inbox: '待接手', history: '接替记录' };
const outcomes: Record<ReportOutcome, string> = { passed: '通过', findings: '发现问题', blocked: '无法完成' };
const versions = { same: '原项目与送审快照一致', changed: '原项目已变化，报告对应送审时的版本', unknown: '当前原项目版本暂无法核对' };

function recordStatus(record: HandoffRecord) {
  if (record.task) {
    if (record.report) return '已提交报告';
    if (record.state === 'pending') return '待复核';
    if (record.state === 'accepted') return '待提交报告';
  }
  return phases[record.state];
}

async function request<T>(path = '', body?: object): Promise<T> {
  const headers = body ? { 'Content-Type': 'application/json' } : undefined;
  const result = await fetch('/api/handoffs' + path,
    { credentials: 'same-origin', cache: 'no-store', method: body ? 'POST' : 'GET',
      headers, body: body ? JSON.stringify(body) : undefined });
  const value: unknown = await result.json().catch(() => null);
  if (!result.ok || !value) {
    const message = value && typeof value === 'object' && 'error' in value && typeof value.error === 'string' ? value.error : '';
    throw new Error(message || '接替服务暂时不可用，请稍后重试。');
  }
  return value as T;
}

function makePrompt(record: HandoffRecord) {
  if (record.task) {
    const task = record.task;
    const outputs = task.outputs.length ? '\n关联成果：\n' + task.outputs.map((name) => '- ' + name).join('\n') : '';
    const verification = task.verification ? `\n来源侧已记录的验证：${task.verification.passed} 项通过，${task.verification.failed} 项失败。` : '';
    return `请复核来自${names[record.source.engine]}的任务「${task.title}」。送审版本 ${record.version?.slice(0, 12) ?? ''}。` +
      `\n\n复核范围\n${record.notes}${outputs}${verification}\n\n请在当前副本中检查，保持文件内容原样。说明发现的问题、文件和行号、建议修改以及无法验证的内容。请把报告直接写在回复中，我会手动提交。`;
  }
  const recent = record.recent.length ? '\n\n来源侧最近任务\n' + record.recent.map((item) => '- ' + item).join('\n') : '';
  return `请接手来自${names[record.source.engine]}的项目「${record.source.name}」。\n\n交接说明\n${record.notes}${recent}`;
}

export type HandoffProps = {
  engine: HandoffEngine; project?: string | null; initial: HandoffTab;
  initialRecord?: string;
  reviewTask?: ReviewSource;
  readOnly?: boolean;
  onUse: (record: HandoffRecord, prompt: string) => void | Promise<void>;
};

export function HandoffPanel({ engine, project, initial, initialRecord, reviewTask, readOnly, onUse }: HandoffProps) {
  const [tab, setTab] = useState(initial);
  const [records, setRecords] = useState<HandoffRecord[]>([]);
  const [detail, setDetail] = useState<Detail>();
  const [preview, setPreview] = useState<{ path: string; text: string | null; target?: string | null }>();
  const [scanned, setScanned] = useState<{ project: string; inventory: Inventory }>();
  const [excluded, setExcluded] = useState<string[]>([]);
  const [sourcePaths, setSourcePaths] = useState<string[]>([]);
  const [targetPaths, setTargetPaths] = useState<string[]>();
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [reportOutcome, setReportOutcome] = useState<ReportOutcome>('findings');
  const [reportText, setReportText] = useState('');
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(Boolean(initialRecord));
  const [error, setError] = useState('');
  const notesId = useId();
  const reportId = useId();
  const destination = engine === 'palm' ? 'antigravity' : 'palm';
  const inventory = scanned && scanned.project === project ? scanned.inventory : undefined;
  const taskOutputs = new Set(reviewTask?.outputs);
  const unavailableOutputs = inventory ? [...taskOutputs].filter((path) => !inventory.files.some((file) => file.path === path)) : [];
  const total = inventory && inventoryTotal(inventory, excluded, sourcePaths);
  const overSize = Boolean(total && inventory && total.bytes > inventory.maxBytes);
  const overCount = Boolean(total && inventory && total.count > inventory.maxFiles);
  const query = '?' + new URLSearchParams({ engine, ...(reviewTask && project ? { task: reviewTask.id, project } : {}) });

  useEffect(() => {
    let active = true;
    request<{ items: HandoffRecord[] }>(query)
      .then(({ items }) => { if (active) setRecords(items); })
      .catch((problem: Error) => { if (active) setError(problem.message); });
    return () => { active = false; };
  }, [query]);

  useEffect(() => {
    if (!initialRecord) return;
    let active = true;
    void request<Detail>('/' + encodeURIComponent(initialRecord) + '?engine=' + engine)
      .then((value) => {
        if (!active) return;
        setDetail(value);
        setTargetPaths(selectedPaths(value));
      })
      .catch((problem: Error) => { if (active) setError(problem.message); })
      .finally(() => { if (active) setBusy(false); });
    return () => { active = false; };
  }, [engine, initialRecord]);

  async function work(callback: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await callback(); }
    catch (problem) { setError(problem instanceof Error ? problem.message : '接替操作暂时不可用。'); }
    finally { setBusy(false); }
  }

  async function refresh() {
    setRecords((await request<{ items: HandoffRecord[] }>(query)).items);
  }

  function switchTo(next: HandoffTab) {
    setTab(next);
    setDetail(undefined);
    setPreview(undefined);
    setConfirmRestore(false);
    setError('');
    if (next !== 'send') void work(refresh);
  }

  function draft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!project || readOnly || !notes.trim()) return;
    void work(async () => {
      setPreview(undefined);
      if (!inventory) {
        const result = await request<Inventory>('/inventory', { engine, project });
        setScanned({ project, inventory: result });
        setExcluded([]);
        setSourcePaths([]);
        return;
      }
      if (overSize || overCount) return;
      setDetail(await request<Detail>('/preview', {
        engine, project, notes, task: reviewTask?.id, excluded, selection: inventory.gitDirty ? sourcePaths : undefined,
      }));
    });
  }

  function view(record: HandoffRecord) {
    void work(async () => {
      setPreview(undefined);
      setConfirmRestore(false);
      setReportText('');
      const value = await request<Detail>('/' + record.id + '?engine=' + engine);
      setDetail(value);
      setTargetPaths(selectedPaths(value));
    });
  }

  function submitReport(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!detail || !reportText.trim()) return;
    const id = detail.record.id;
    void work(async () => {
      setDetail(await request<Detail>(`/${id}/report`, { engine, outcome: reportOutcome, text: reportText }));
      setReportText('');
      await refresh();
    });
  }

  function act(action: 'send' | 'accept' | 'cancel' | 'restore') {
    if (!detail) return;
    const { record, review } = detail;
    void work(async () => {
      const result = await request<Detail>(`/${record.id}/${action}`,
        action === 'accept' ? { engine, targetVersion: review?.targetVersion ?? null, paths: record.state === 'pending' ? targetPaths : undefined } : { engine });
      setDetail({ record: result.record });
      setPreview(undefined);
      setConfirmRestore(false);
      setTab('history');
      await refresh();
    });
  }

  const list = tab === 'inbox' ? records.filter((record) => record.target.engine === engine &&
    (record.state === 'pending' || record.state === 'applying')) : records;
  const plan = detail?.review;
  const hasConflicts = Boolean(plan?.changes.some((change) => change.operation === 'conflict'));
  const selecting = detail?.record.state === 'pending' && detail.record.target.engine === engine && targetPaths !== undefined;
  const cannotAccept = Boolean(plan?.gitConflict || (selecting ? !targetPaths.length : hasConflicts));

  function choose(chosen: string[], file: string, checked: boolean) {
    return checked ? [...chosen, file] : chosen.filter((item) => item !== file);
  }

  return <section className="handoff">
    <div className="handoff-tabs" aria-label="接替操作">
      {(reviewTask ? ['send', 'history'] as const : Object.keys(tabs) as HandoffTab[]).map((name) => <button key={name} type="button"
        disabled={busy || (name === 'send' && readOnly)} aria-pressed={tab === name} onClick={() => switchTo(name)}>{reviewTask ? name === 'send' ? '发起复核' : '复核记录' : tabs[name]}</button>)}
    </div>
    {error && <p className="handoff-error" role="alert">{error}</p>}
    {detail?.reviewError && <p className="handoff-error" role="status">{detail.reviewError}</p>}
    {detail ? <>
      <div className="handoff-summary">
        <div>
          <h3>{detail.record.task?.title ?? detail.record.source.name}</h3>
          <span>{names[detail.record.source.engine]} <ArrowRight size={14} aria-hidden /> {names[detail.record.target.engine]}</span>
        </div>
        <strong>{recordStatus(detail.record)}</strong>
      </div>
      <dl className="handoff-notes">
        <dt>{detail.record.task ? '复核范围' : '交接说明'}</dt><dd>{detail.record.notes}</dd>
        {detail.record.task && <><dt>送审版本</dt><dd><code title={detail.record.version}>{detail.record.version?.slice(0, 12)}</code></dd>
          {!!detail.record.task.outputs.length && <><dt>任务成果</dt><dd><ul>{detail.record.task.outputs.map((name) => <li key={name}>{name}</li>)}</ul></dd></>}
          {detail.record.task.verification && <><dt>来源侧验证</dt><dd>{detail.record.task.verification.passed} 项通过，{detail.record.task.verification.failed} 项失败</dd></>}
        </>}
        {!!detail.record.recent.length && <><dt>来源侧最近任务</dt><dd><ul>
          {detail.record.recent.map((item, index) => <li key={index}>{item}</li>)}
        </ul></dd></>}
        {detail.record.git && <><dt>Git 提交</dt><dd><code>{detail.record.git.slice(0, 12)}</code><span> 包含该提交可达的历史</span></dd></>}
      </dl>
      {detail.record.excluded && <p className="handoff-muted">
        {detail.record.fileCount} 个文件 · {fileSize(detail.record.size)}
        {detail.record.bundleSize ? `（含 Git 版本包 ${fileSize(detail.record.bundleSize)}）` : ''}
      </p>}
      {plan && <div className="handoff-diff">
        <h3>{detail.record.existing ? '相对接收项目的差异' : '将带过去的文件'}</h3>
        {(plan.gitConflict || hasConflicts) && <p className="handoff-error" role="status">
          {plan.gitConflict ? '双方的 Git 版本不同，请先核对提交。' : '冲突文件会保留双方版本。你可以单独合入其他文件。'}
        </p>}
        {!plan.changes.length ? <p className="handoff-muted">没有文件变化。</p> :
          <ul>{plan.changes.map((change) => <li key={change.path}>
            <span data-operation={change.operation}>{changes[change.operation]}</span>
            <label className="handoff-path">
              {selecting && <input type="checkbox" checked={targetPaths.includes(change.path)} disabled={busy || change.operation === 'conflict'}
                onChange={(event) => setTargetPaths(choose(targetPaths, change.path, event.target.checked))} />}
              {change.path.replace(/^work\//, '')}
            </label>
            {detail.record.state === 'pending' && (change.size !== undefined || detail.record.existing) && <button className="handoff-action"
              type="button" disabled={busy} aria-label={`预览 ${change.path}`} onClick={() => void work(async () => {
                const result = await request<{ text: string | null; target?: string | null }>(`/${detail.record.id}/file?` + new URLSearchParams({ path: change.path }));
                setPreview({ path: change.path, ...result });
              })}><FileText size={17} aria-hidden />预览</button>}
          </li>)}</ul>}
      </div>}
      {preview && <div className="handoff-preview">
        <header><h3>{preview.path}</h3><button type="button" className="handoff-action" onClick={() => setPreview(undefined)}>关闭预览</button></header>
        <div className="handoff-versions">
          {preview.target !== undefined && <section><h4>接收侧当前内容</h4>{preview.target === null ? <p className="handoff-muted">没有可预览的文本</p> : <pre>{preview.target}</pre>}</section>}
          <section><h4>转交内容</h4>{preview.text === null ? <p className="handoff-muted">没有可预览的文本</p> : <pre>{preview.text}</pre>}</section>
        </div>
      </div>}
      {confirmRestore && <p className="handoff-error">恢复会撤销本次合入。若合入后项目又有改动，系统会保留现状并提示你。</p>}
      {detail.record.report ? <section className="handoff-notes">
        <h3>复核报告 · {outcomes[detail.record.report.outcome]}</h3>
        <p className="handoff-muted"><time>{new Date(detail.record.report.submitted).toLocaleString('zh-CN')}</time>
          {detail.versionStatus && ` · ${versions[detail.versionStatus]}`}</p>
        <p className="handoff-report-text">{detail.record.report.text}</p>
      </section> : detail.record.task && detail.record.state === 'accepted' && detail.record.target.engine === engine &&
        <form className="handoff-compose" onSubmit={submitReport}>
          <label htmlFor={reportId + '-status'}>复核结论</label>
          <select id={reportId + '-status'} value={reportOutcome} onChange={(event) => setReportOutcome(event.target.value as ReportOutcome)}>
            {Object.entries(outcomes).map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
          <label htmlFor={reportId}>复核报告</label>
          <textarea id={reportId} rows={5} required value={reportText} maxLength={12000} disabled={busy}
            placeholder="粘贴并检查复核结果，包含问题位置、建议和验证情况。" onChange={(event) => setReportText(event.target.value)} />
          <button type="submit" className="handoff-action handoff-primary" disabled={busy || !reportText.trim()}>提交复核报告</button>
        </form>}
      {!!detail.record.omitted.length && <details className="handoff-omitted"><summary>未纳入快照的路径</summary>
        <ul>{detail.record.omitted.map((name) => <li key={name}>{name}</li>)}</ul>
      </details>}
      {!!detail.record.excluded?.length && <details className="handoff-omitted"><summary>手动排除 {detail.record.excluded.length} 项</summary>
        <ul>{detail.record.excluded.map((name) => <li key={name}>{name}</li>)}</ul>
      </details>}
      <div className="handoff-actions">
        <button className="handoff-action" disabled={busy} type="button" onClick={() => { setDetail(undefined); setPreview(undefined); setError(''); }}>返回</button>
        {detail.record.state === 'draft' && <button className="handoff-action handoff-primary" type="button" disabled={busy}
          onClick={() => act('send')}>{detail.record.task ? '确认送审' : '确认转交'}</button>}
        {detail.record.state === 'pending' && detail.record.source.engine === engine && <button className="handoff-action"
          type="button" disabled={busy} onClick={() => act('cancel')}>撤回交接</button>}
        {detail.record.state === 'pending' && !plan && <button type="button" className="handoff-action"
          disabled={busy} onClick={() => view(detail.record)}>查看差异</button>}
        {detail.record.target.engine === engine && (detail.record.state === 'pending' || detail.record.state === 'applying') && plan && <>
          {detail.record.state === 'pending' && <button className="handoff-action" type="button" disabled={busy} onClick={() => view(detail.record)}>刷新差异</button>}
          <button className="handoff-action handoff-primary" type="button" disabled={busy || cannotAccept}
            onClick={() => act('accept')}>{detail.record.state === 'applying' ? '核对接手结果' : detail.record.task ? '接收复核副本' : detail.record.existing ? '确认合入' : '接手项目'}</button>
        </>}
        {detail.record.state === 'accepted' && detail.record.target.engine === engine && <button
          className="handoff-action handoff-primary" type="button" disabled={busy}
          onClick={() => void work(async () => onUse(detail.record, makePrompt(detail.record)))}>{detail.record.task ? '打开复核对话' : '打开接替对话'}</button>}
        {detail.record.state === 'accepted' && detail.record.target.engine === engine && detail.record.recovery &&
          <button className="handoff-action" type="button" disabled={busy}
            onClick={() => confirmRestore ? act('restore') : setConfirmRestore(true)}>{confirmRestore ? '确认恢复' : '恢复到合入前'}</button>}
      </div>
    </> : tab === 'send' ? project && !readOnly ?
      <form className="handoff-compose" onSubmit={draft}>
        {reviewTask && <h3>{reviewTask.title}</h3>}
        {reviewTask && <p className="handoff-muted">送审使用当前项目的快照。接收后由你发送复核任务和提交报告。</p>}
        <label htmlFor={notesId}>{reviewTask ? '复核范围' : '交接说明'}</label>
        <textarea id={notesId} rows={4} required maxLength={3000} value={notes}
          placeholder={reviewTask ? '例如：请检查边界条件，并核对测试覆盖。' : '例如：提纲已完成。请补充两个课堂案例，最后保存正式讲义。'}
          onChange={(event) => setNotes(event.target.value)} />
        {inventory && total && <section className="handoff-inventory" aria-label="接替文件预检">
          <header><h3>接替文件预检</h3>
            <p aria-live="polite">{total.count} / {inventory.maxFiles} 个文件 · {fileSize(total.bytes)} / {fileSize(inventory.maxBytes)}</p>
          </header>
          {inventory.git && <p className="handoff-muted">
            Git 版本包 {inventory.bundleSize > inventory.maxBytes ? `超过 ${fileSize(inventory.maxBytes)}` : fileSize(inventory.bundleSize)}，已提交文件随版本整体转交。
          </p>}
          {!!unavailableOutputs.length && <details className="handoff-omitted">
            <summary>{unavailableOutputs.length} 项任务成果不在当前清单</summary>
            <ul>{unavailableOutputs.map((path) => <li key={path}>{path}</li>)}</ul>
          </details>}
          {(overSize || overCount) && <p className="handoff-error" role="status">
            {inventory.bundleSize > inventory.maxBytes ? 'Git 版本包已经超限，请先精简仓库版本或历史。' :
              `本次${overSize && overCount ? '文件大小和数量' : overSize ? '合计大小' : '文件数量'}超限。请减少勾选的文件或 Git 改动。`}
          </p>}
          {!!(inventory.files.length || inventory.edits.length) && <div className="handoff-inventory-files">
            {(Object.entries(fileSections)).map(([section, title]) => {
              const files = inventory.files.filter(({ path }) => path.startsWith(section + '/'));
              if (!files.length) return null;
              return <fieldset className="handoff-choices" key={section}><legend>{title}</legend>
                {files.map((file) => <label className="handoff-inventory-row" key={file.path}>
                  <input type="checkbox" checked={!excluded.includes(file.path)} disabled={file.locked || busy}
                    onChange={(event) => setExcluded(choose(excluded, file.path, !event.target.checked))} />
                  <span>{file.path.slice(section.length + 1)}
                    {taskOutputs.has(file.path) && <small>本任务成果</small>}
                    {file.size > inventory.maxBytes && <small>单个文件超出快照上限</small>}
                  </span><small>{fileSize(file.size)}</small>
                </label>)}
              </fieldset>;
            })}
            {!!inventory.edits.length && <fieldset className="handoff-choices"><legend>附带未提交的 Git 改动</legend>
              {inventory.edits.map((change) => <label className="handoff-inventory-row" key={change.path}>
                <input type="checkbox" checked={sourcePaths.includes(change.path)} disabled={busy}
                  onChange={(event) => setSourcePaths(choose(sourcePaths, change.path, event.target.checked))} />
                <span>{changes[change.operation]} · {change.path.slice(5)}
                  {change.size !== null && change.size > inventory.maxBytes && <small>单个文件超出快照上限</small>}
                </span><small>{change.size === null ? '删除' : fileSize(change.size)}</small>
              </label>)}
            </fieldset>}
          </div>}
          {!inventory.files.length && !inventory.edits.length && <p className="handoff-muted">项目暂无可转交的文件。</p>}
          {!!inventory.omitted.length && <details className="handoff-omitted"><summary>按规则省略 {inventory.omitted.length} 项</summary>
            <ul>{inventory.omitted.map(({ path, reason }) => <li key={path}>{path} · {reason}</li>)}</ul>
          </details>}
        </section>}
        <div className="handoff-actions">
          {inventory && <button type="button" className="handoff-action" disabled={busy}
            onClick={() => void work(async () => {
              const result = await request<Inventory>('/inventory', { engine, project });
              setScanned({ project, inventory: result });
              setExcluded((paths) => paths.filter((path) => result.files.some((file) => file.path === path && !file.locked)));
              setSourcePaths((paths) => paths.filter((path) => result.edits.some((edit) => edit.path === path)));
            })}>重读文件清单</button>}
          <button type="submit" className="handoff-action handoff-primary" disabled={!notes.trim() || busy || overSize || overCount}>
            <ArrowsLeftRight size={17} aria-hidden />{busy ? '正在读取项目…' : !inventory ? '检查转交文件' :
              reviewTask ? '预览复核副本' : `预览转交给${names[destination]}`}
          </button>
        </div>
      </form> : <p className="handoff-muted">{readOnly ? '恢复归档项目后可发起转交。' : '先选择一个项目，再转交。'}</p> : <>
      {!list.length && <p className="handoff-muted">{busy ? '正在读取…' : tab === 'inbox' ? '暂无待接手项目。' : '暂无接替记录。'}</p>}
      <ul className="handoff-records">{list.map((record) => <li key={record.id}>
        <button type="button" disabled={busy} onClick={() => view(record)}>
          <span><strong>{record.task?.title ?? record.source.name}</strong><small>{names[record.source.engine]} → {names[record.target.engine]}</small></span>
          <span>{recordStatus(record)} <ArrowRight size={15} aria-hidden /></span>
        </button>
      </li>)}</ul>
    </>}
  </section>;
}

export function HandoffDialog({ onClose, ...options }: HandoffProps & { onClose: () => void }) {
  const ref = useRef<HTMLDialogElement>(null);
  const title = useId();
  useEffect(() => {
    const dialog = ref.current;
    const trigger = document.activeElement;
    dialog?.showModal();
    return () => {
      dialog?.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);
  return <dialog ref={ref} className="handoff-dialog" aria-labelledby={title}
    onCancel={(event) => { event.preventDefault(); onClose(); }}
    onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className="handoff-shell">
      <header><h2 id={title}>{options.reviewTask ? '任务复核' : '项目接替'}</h2><button type="button" aria-label="关闭" onClick={onClose}><X size={20} /></button></header>
      <HandoffPanel {...options} />
    </div>
  </dialog>;
}
