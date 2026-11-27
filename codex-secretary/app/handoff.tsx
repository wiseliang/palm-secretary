'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { ArrowRight, ArrowsLeftRight, FileText, X } from '@phosphor-icons/react';

export type HandoffEngine = 'palm' | 'antigravity';
export type HandoffTab = 'send' | 'inbox' | 'history';
type ProjectRef = { engine: HandoffEngine; id: string; name: string };
export type HandoffRecord = {
  id: string; state: 'draft' | 'pending' | 'applying' | 'accepted' | 'cancelled' | 'restored'; created: number;
  source: ProjectRef; target: ProjectRef; existing: boolean; notes: string; recent: string[];
  size: number; git: string | null; omitted: string[]; chat?: string; recovery?: boolean; selectable?: boolean;
};
type Change = { path: string; operation: 'add' | 'update' | 'delete' | 'conflict'; size?: number };
type Review = { changes: Change[]; gitChange: boolean; gitConflict: boolean; targetVersion: string | null };
type Detail = { record: HandoffRecord; review?: Review | null; reviewError?: string };

const names = { palm: '掌心助理', antigravity: 'Antigravity' };
const phases = { draft: '待确认', pending: '待接手', applying: '结果待确认', accepted: '已接手', cancelled: '已撤回', restored: '已恢复' };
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
  const [preview, setPreview] = useState<{ path: string; text: string | null; target?: string | null }>();
  const [choices, setChoices] = useState<Change[]>();
  const [sourcePaths, setSourcePaths] = useState<string[]>([]);
  const [targetPaths, setTargetPaths] = useState<string[]>();
  const [confirmRestore, setConfirmRestore] = useState(false);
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
    setConfirmRestore(false);
    setError('');
    if (next !== 'send') void work(refresh);
  }

  function draft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!project || !notes.trim()) return;
    void work(async () => {
      setPreview(undefined);
      setDetail(await request<Detail>('/preview', { engine, project, notes, selection: choices ? sourcePaths : undefined }));
    });
  }

  function view(record: HandoffRecord) {
    void work(async () => {
      setPreview(undefined);
      setConfirmRestore(false);
      const value = await request<Detail>('/' + record.id);
      setDetail(value);
      setTargetPaths(value.record.existing && value.review && !value.review.gitChange && value.review.changes.length
        ? value.review.changes.filter((change) => change.operation !== 'conflict').map((change) => change.path) : undefined);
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
          <button className="handoff-action handoff-primary" type="button" disabled={busy || cannotAccept}
            onClick={() => act('accept')}>{detail.record.state === 'applying' ? '核对接手结果' : detail.record.existing ? '确认合入' : '接手项目'}</button>
        </>}
        {detail.record.state === 'accepted' && detail.record.target.engine === engine && <button
          className="handoff-action handoff-primary" type="button" disabled={busy}
          onClick={() => void work(async () => onUse(detail.record, makePrompt(detail.record)))}>打开接替对话</button>}
        {detail.record.state === 'accepted' && detail.record.target.engine === engine && detail.record.recovery &&
          <button className="handoff-action" type="button" disabled={busy}
            onClick={() => confirmRestore ? act('restore') : setConfirmRestore(true)}>{confirmRestore ? '确认恢复' : '恢复到合入前'}</button>}
      </div>
    </> : tab === 'send' ? project ?
      <form className="handoff-compose" onSubmit={draft}>
        <label htmlFor={notesId}>交接说明</label>
        <textarea id={notesId} rows={4} required maxLength={3000} value={notes}
          placeholder="例如：提纲已完成。请补充两个课堂案例，最后保存正式讲义。"
          onChange={(event) => setNotes(event.target.value)} />
        <button type="button" className="handoff-action" disabled={busy} onClick={() => void work(async () => {
          const result = await request<{ files: Change[]; git: string | null }>('/choices', { engine, project });
          setChoices(result.git ? result.files : undefined);
          setSourcePaths([]);
          if (!result.git) setError('当前项目是普通文件项目，可直接预览转交。');
        })}>选择未提交改动</button>
        {choices && <fieldset className="handoff-choices"><legend>要转交的 Git 工作区文件</legend>
          {choices.length === 0 && <p className="handoff-muted">没有可选的未提交文件。</p>}
          {choices.map((change) => <label key={change.path}><input type="checkbox" checked={sourcePaths.includes(change.path)}
            onChange={(event) => setSourcePaths(choose(sourcePaths, change.path, event.target.checked))} />
            <span>{changes[change.operation]} · {change.path.replace(/^work\//, '')}</span></label>)}
        </fieldset>}
        <p className="handoff-muted">每次最多 500 个文件，共 32 MiB。已暂存文件按工作区内容传递。</p>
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
