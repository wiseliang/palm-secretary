'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, ArrowsLeftRight, FileText, X } from '@phosphor-icons/react';

export type HandoffEngine = 'palm' | 'antigravity';
export type HandoffTab = 'send' | 'inbox' | 'history';
type ProjectRef = { engine: HandoffEngine; id: string; name: string };
export type HandoffRecord = {
  id: string; state: 'draft' | 'pending' | 'applying' | 'accepted' | 'cancelled'; created: number;
  source: ProjectRef; target: ProjectRef; existing: boolean; notes: string; recent: string[];
  size: number; git: string | null; omitted: string[]; chat?: string;
};
type Change = { path: string; operation: 'add' | 'update' | 'delete' | 'conflict'; size?: number };
type Review = { changes: Change[]; gitChange: boolean; gitConflict: boolean; targetVersion: string | null };
type Detail = { record: HandoffRecord; review?: Review | null; reviewError?: string };

const names = { palm: '掌心助理', antigravity: 'Antigravity' };
const phases = { draft: '待确认', pending: '待接手', applying: '结果待确认', accepted: '已接手', cancelled: '已撤回' };
const changes = { add: '新增', update: '修改', delete: '删除', conflict: '冲突' };
const tabs: Record<HandoffTab, string> = { send: '转交当前项目', inbox: '待接手', history: '接替记录' };

async function request<T>(path = '', body?: object): Promise<T> {
  const headers = body ? { 'Content-Type': 'application/json' } : undefined;
  const result = await fetch('/api/handoffs' + path,
    { credentials: 'same-origin', cache: 'no-store', method: body ? 'POST' : 'GET',
      headers, body: body ? JSON.stringify(body) : undefined });
  const value = await result.json().catch(() => null);
  if (!result.ok || !value) throw new Error(value?.error || '接替服务暂时不可用，请稍后重试。');
  return value as T;
}

function makePrompt(record: HandoffRecord) {
  const recent = record.recent.length ? '\n\n来源侧最近任务\n' + record.recent.map((item) => '- ' + item).join('\n') : '';
  return `请接手来自${names[record.source.engine]}的项目「${record.source.name}」。\n\n交接说明\n${record.notes}${recent}`;
}

export type HandoffProps = {
  engine: HandoffEngine; project?: string | null; initial: HandoffTab;
  onUse: (record: HandoffRecord, prompt: string) => void | Promise<void>;
};

export function HandoffPanel({ engine, project, initial, onUse }: HandoffProps) {
  const [tab, setTab] = useState(initial);
  const [records, setRecords] = useState<HandoffRecord[]>([]);
  const [detail, setDetail] = useState<Detail>();
  const [preview, setPreview] = useState<{ path: string; text: string | null }>();
  const [notes, setNotes] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const notesId = useId();
  const destination = engine === 'palm' ? 'antigravity' : 'palm';

  useEffect(() => {
    let active = true;
    request<{ items: HandoffRecord[] }>('?engine=' + engine)
      .then(({ items }) => { if (active) setRecords(items); })
      .catch((problem: Error) => { if (active) setError(problem.message); });
    return () => { active = false; };
  }, [engine]);

  async function work(callback: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await callback(); }
    catch (problem) { setError(problem instanceof Error ? problem.message : '接替操作暂时不可用。'); }
    finally { setBusy(false); }
  }

  async function refresh() {
    setRecords((await request<{ items: HandoffRecord[] }>('?engine=' + engine)).items);
  }

  function switchTo(next: HandoffTab) {
    setTab(next);
    setDetail(undefined);
    setPreview(undefined);
    setError('');
    if (next !== 'send') void work(refresh);
  }

  function draft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!project || !notes.trim()) return;
    void work(async () => {
      setPreview(undefined);
      setDetail(await request<Detail>('/preview', { engine, project, notes }));
    });
  }

  function view(record: HandoffRecord) {
    void work(async () => {
      setPreview(undefined);
      setDetail(await request<Detail>('/' + record.id));
    });
  }

  function act(action: 'send' | 'accept' | 'cancel') {
    if (!detail) return;
    const { record, review } = detail;
    void work(async () => {
      const result = await request<Detail>(`/${record.id}/${action}`,
        action === 'accept' ? { engine, targetVersion: review?.targetVersion ?? null } : { engine });
      setDetail({ record: result.record });
      setPreview(undefined);
      setTab('history');
      await refresh();
    });
  }

  const list = tab === 'inbox' ? records.filter((record) => record.target.engine === engine &&
    (record.state === 'pending' || record.state === 'applying')) : records;
  const plan = detail?.review;
  const conflict = Boolean(plan?.gitConflict || plan?.changes.some((change) => change.operation === 'conflict'));

  return <section className="handoff">
    <div className="handoff-tabs" aria-label="接替操作">
      {(Object.keys(tabs) as HandoffTab[]).map((name) => <button key={name} type="button" disabled={busy}
        aria-pressed={tab === name} onClick={() => switchTo(name)}>{tabs[name]}</button>)}
    </div>
    {error && <p className="handoff-error" role="alert">{error}</p>}
    {detail?.reviewError && <p className="handoff-error" role="status">{detail.reviewError}</p>}
    {detail ? <>
      <div className="handoff-summary">
        <div>
          <h3>{detail.record.source.name}</h3>
          <span>{names[detail.record.source.engine]} <ArrowRight size={14} aria-hidden /> {names[detail.record.target.engine]}</span>
        </div>
        <strong>{phases[detail.record.state]}</strong>
      </div>
      <dl className="handoff-notes">
        <dt>交接说明</dt><dd>{detail.record.notes}</dd>
        {!!detail.record.recent.length && <><dt>来源侧最近任务</dt><dd><ul>
          {detail.record.recent.map((item, index) => <li key={index}>{item}</li>)}
        </ul></dd></>}
        {detail.record.git && <><dt>Git 提交</dt><dd><code>{detail.record.git.slice(0, 12)}</code><span> 包含该提交可达的历史</span></dd></>}
      </dl>
      {plan && <div className="handoff-diff">
        <h3>{detail.record.existing ? '相对接收项目的差异' : '将带过去的文件'}</h3>
        {conflict && <p className="handoff-error" role="status">
          {plan.gitConflict ? '双方的 Git 版本已分开，请先确认并统一提交。' : '双方修改了相同路径。请核对文件后刷新差异，冲突期间无法合入。'}
        </p>}
        {!plan.changes.length ? <p className="handoff-muted">没有文件变化。</p> :
          <ul>{plan.changes.map((change) => <li key={change.path}>
            <span data-operation={change.operation}>{changes[change.operation]}</span>
            <span className="handoff-path">{change.path.replace(/^work\//, '')}</span>
            {detail.record.state === 'pending' && change.size !== undefined && <button className="handoff-action"
              type="button" disabled={busy} aria-label={`预览 ${change.path}`} onClick={() => void work(async () => {
                const result = await request<{ text: string | null }>(`/${detail.record.id}/file?` + new URLSearchParams({ path: change.path }));
                setPreview({ path: change.path, text: result.text });
              })}><FileText size={17} aria-hidden />预览</button>}
          </li>)}</ul>}
      </div>}
      {preview && <div className="handoff-preview">
        <header><h3>{preview.path}</h3><button type="button" className="handoff-action" onClick={() => setPreview(undefined)}>关闭预览</button></header>
        {preview.text === null ? <p className="handoff-muted">此处可预览 64 KiB 以内的 UTF-8 文本。</p> : <pre>{preview.text}</pre>}
      </div>}
      {!!detail.record.omitted.length && <details className="handoff-omitted"><summary>未纳入快照的路径</summary>
        <ul>{detail.record.omitted.map((name) => <li key={name}>{name}</li>)}</ul>
      </details>}
      <div className="handoff-actions">
        <button className="handoff-action" disabled={busy} type="button" onClick={() => { setDetail(undefined); setPreview(undefined); setError(''); }}>返回</button>
        {detail.record.state === 'draft' && <button className="handoff-action handoff-primary" type="button" disabled={busy}
          onClick={() => act('send')}>确认转交</button>}
        {detail.record.state === 'pending' && detail.record.source.engine === engine && <button className="handoff-action"
          type="button" disabled={busy} onClick={() => act('cancel')}>撤回交接</button>}
        {detail.record.state === 'pending' && !plan && <button type="button" className="handoff-action"
          disabled={busy} onClick={() => view(detail.record)}>查看差异</button>}
        {detail.record.target.engine === engine && (detail.record.state === 'pending' || detail.record.state === 'applying') && plan && <>
          {detail.record.state === 'pending' && <button className="handoff-action" type="button" disabled={busy} onClick={() => view(detail.record)}>刷新差异</button>}
          <button className="handoff-action handoff-primary" type="button" disabled={busy || conflict}
            onClick={() => act('accept')}>{detail.record.state === 'applying' ? '核对接手结果' : detail.record.existing ? '确认合入' : '接手项目'}</button>
        </>}
        {detail.record.state === 'accepted' && detail.record.target.engine === engine && <button
          className="handoff-action handoff-primary" type="button" disabled={busy}
          onClick={() => void work(async () => onUse(detail.record, makePrompt(detail.record)))}>打开接替对话</button>}
      </div>
    </> : tab === 'send' ? project ?
      <form className="handoff-compose" onSubmit={draft}>
        <label htmlFor={notesId}>交接说明</label>
        <textarea id={notesId} rows={4} required maxLength={3000} value={notes}
          placeholder="例如：提纲已完成。请补充两个课堂案例，最后保存正式讲义。"
          onChange={(event) => setNotes(event.target.value)} />
        <p className="handoff-muted">可转交普通文件和已提交的 Git 版本。每次最多 500 个文件，共 32 MiB。</p>
        <button type="submit" className="handoff-action handoff-primary" disabled={!notes.trim() || busy}>
          <ArrowsLeftRight size={17} aria-hidden />{busy ? '正在读取项目…' : `预览转交给${names[destination]}`}
        </button>
      </form> : <p className="handoff-muted">先选择一个项目，再转交。</p> : <>
      {!list.length && <p className="handoff-muted">{busy ? '正在读取…' : tab === 'inbox' ? '暂无待接手项目。' : '暂无接替记录。'}</p>}
      <ul className="handoff-records">{list.map((record) => <li key={record.id}>
        <button type="button" disabled={busy} onClick={() => view(record)}>
          <span><strong>{record.source.name}</strong><small>{names[record.source.engine]} → {names[record.target.engine]}</small></span>
          <span>{phases[record.state]} <ArrowRight size={15} aria-hidden /></span>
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
      <header><h2 id={title}>项目接替</h2><button type="button" aria-label="关闭" onClick={onClose}><X size={20} /></button></header>
      <HandoffPanel {...options} />
    </div>
  </dialog>;
}
