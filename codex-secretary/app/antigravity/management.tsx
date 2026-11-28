'use client';

import { ArrowClockwise, ArrowRight, DownloadSimple, MagnifyingGlass } from '@phosphor-icons/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import {
  canPreview, downloadHref, get, post, previewHref, WorkspaceError, type Catalog, type Match, type QuotaWindow, type Task, type TurnStatus, type Usage,
} from './api';
import { TaskResultsCard } from '../task-results';

export const statusText: Record<TurnStatus, string> = {
  queued: '排队中', running: '执行中', waiting: '等待审批', cancelling: '正在停止',
  completed: '已完成', failed: '执行失败', cancelled: '已停止', interrupted: '已中断', stopped: '已结束',
};

function localTime(seconds: number | null) {
  return seconds ? new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit',
  }).format(new Date(seconds * 1000)) : '';
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : '暂时无法读取，请重试。';
}

function Message({ error }: { error: string }) {
  return error && <p className="ag-notice" data-error="true" role="alert">{error}</p>;
}

type TaskPage = { tasks: Task[]; next: number | null };

export function TasksPanel({ projectId, focus, readOnly, onOpen, onRefresh, onCrossReview }: {
  projectId: string; focus?: string; readOnly?: boolean; onOpen: (chatId: string, turnId: string) => void; onRefresh: () => void;
  onCrossReview: (task: Task, tab: 'send' | 'history') => void;
}) {
  const [page, setPage] = useState<TaskPage>({ tasks: [], next: null });
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [review, setReview] = useState<{ id: string; files: string[] | null } | null>(null);
  const requestNumber = useRef(0);

  async function refresh(before?: number) {
    const ticket = ++requestNumber.current;
    setBusy(true);
    setError('');
    try {
      const result = await get<TaskPage>('tasks', {
        project: projectId, ...(focus ? { task: focus } : {}), ...(before ? { before: String(before) } : {}),
      });
      if (ticket === requestNumber.current) {
        setPage((current) => before ? { ...result, tasks: [...current.tasks, ...result.tasks] } : result);
      }
    } catch (problem) {
      if (ticket === requestNumber.current) setError(errorText(problem));
    } finally {
      if (ticket === requestNumber.current) setBusy(false);
    }
  }

  useEffect(() => {
    let disposed = false;
    const ticket = ++requestNumber.current;
    get<TaskPage>('tasks', { project: projectId, ...(focus ? { task: focus } : {}) }).then((result) => {
      if (!disposed && ticket === requestNumber.current) setPage(result);
    }).catch((problem) => {
      if (!disposed && ticket === requestNumber.current) setError(errorText(problem));
    }).finally(() => {
      if (!disposed && ticket === requestNumber.current) setBusy(false);
    });
    return () => { disposed = true; };
  }, [projectId, focus]);

  async function inspect(id: string, confirmed = false) {
    setBusy(true);
    setError('');
    try {
      const result = await post<{ results: string[] | null }>('tasks/review', { id, confirmed });
      setReview(confirmed ? null : { id, files: result.results });
      if (confirmed) {
        onRefresh();
        await refresh();
      }
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ag-management">
      <div className="ag-panel-actions">
        <button type="button" className="ag-button" disabled={busy} onClick={() => void refresh()}><ArrowClockwise size={17} />刷新任务</button>
        {busy && <span className="ag-muted" role="status">正在读取…</span>}
      </div>
      <Message error={error} />
      {!busy && !page.tasks.length && !error && <p className="ag-muted">{focus ? '这条任务已不存在。' : '这个项目还没有任务。'}</p>}
      <ul className="ag-management-list">
        {page.tasks.map((task) => (
          <li key={task.id}>
            <div className="ag-task-line">
              <strong>{task.title}</strong>
              <span data-status={task.status}>{task.needs_review ? '待核对' : statusText[task.status]}</span>
            </div>
            <p className="ag-muted">{[task.chat_title, localTime(task.started ?? task.created), task.model].filter(Boolean).join(' · ')}</p>
            {task.details && <p className="ag-muted">{task.details}</p>}
            {(task.status !== 'completed' || !!task.needs_review) && task.results.length > 0 && (
              <ul className="ag-result-links" aria-label="任务期间的成果">
                {task.results.map((name) => <li key={name}><a href={downloadHref(projectId, name)} download={name}>{name}</a></li>)}
              </ul>
            )}
            <div className="ag-panel-actions">
              <button type="button" className="ag-link-button" onClick={() => onOpen(task.chat_id, task.id)}>查看对话 <ArrowRight size={14} /></button>
              {!!task.needs_review && <button type="button" className="ag-button" disabled={busy} onClick={() => void inspect(task.id)}>核对成果</button>}
            </div>
            {task.status === 'completed' && !task.needs_review && <TaskResultsCard
              files={task.results.map((name) => ({
                path: 'outbox/' + name, name, download: downloadHref(projectId, name),
                preview: canPreview(name) ? previewHref(projectId, 'outbox', name) : undefined,
              }))}
              reviewLabel="请掌心助理复核" readOnly={readOnly} onReview={(tab) => onCrossReview(task, tab)} />}
            {review?.id === task.id && (
              <div className="ag-review">
                <p>{review.files === null ? '没有可比较的任务基线。请到成果里确认文件。' :
                  review.files.length ? '任务期间新增或变更的文件：' : '没有检测到新增或变更的成果。'}</p>
                {!!review.files?.length && <ul className="ag-result-links">
                  {review.files.map((name) => <li key={name}><a href={downloadHref(projectId, name)} download={name}>{name}</a></li>)}
                </ul>}
                <p className="ag-muted">确认后保留中断记录，并恢复项目的排队任务。</p>
                <button type="button" className="ag-button ag-primary" disabled={busy} onClick={() => void inspect(task.id, true)}>已核对，恢复队列</button>
              </div>
            )}
          </li>
        ))}
      </ul>
      {!!page.next && <button type="button" className="ag-button" disabled={busy} onClick={() => void refresh(page.next ?? undefined)}>加载更早的任务</button>}
    </div>
  );
}

export function SearchPanel({ projectId, onOpen }: {
  projectId: string; onOpen: (chatId: string, turnId: string | null) => void;
}) {
  const [matches, setMatches] = useState<Match[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const activeSearch = useRef<AbortController | null>(null);
  useEffect(() => () => activeSearch.current?.abort(), []);

  async function search() {
    const value = query.trim();
    if (!value || busy) return;
    activeSearch.current?.abort();
    const controller = new AbortController();
    activeSearch.current = controller;
    setMatches(null);
    setBusy(true);
    setError('');
    try {
      const result = await get<{ results: Match[] }>('search', { project: projectId, q: value }, controller.signal);
      if (!Array.isArray(result?.results)) throw new Error('搜索响应无效');
      if (!controller.signal.aborted) setMatches(result.results);
    } catch (problem) {
      if (!controller.signal.aborted) {
        setError(problem instanceof WorkspaceError ? problem.message : '搜索暂时不可用，请重试。');
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return (
    <div className="ag-management">
      <form className="ag-search-form" onSubmit={(event) => { event.preventDefault(); void search(); }}>
        <input className="ag-input" type="search" name="query" aria-label="搜索本项目" placeholder="搜索标题或消息内容" maxLength={100} required
          value={query} onChange={(event) => {
            if (event.currentTarget.value.trim() !== query.trim()) {
              activeSearch.current?.abort();
              setMatches(null);
              setError('');
              setBusy(false);
            }
            setQuery(event.currentTarget.value);
          }} />
        <button type="submit" className="ag-button ag-primary" disabled={busy || !query.trim()}><MagnifyingGlass size={18} />{busy ? '正在搜索…' : '搜索'}</button>
      </form>
      <Message error={error} />
      {error && <button type="button" className="ag-button" onClick={() => void search()}>重试搜索</button>}
      {matches?.length === 0 && <p className="ag-muted">没找到匹配内容。试试其他关键词。</p>}
      <ul className="ag-management-list" aria-busy={busy}>
        {matches?.map((item) => (
          <li key={item.turn_id ?? item.chat_id}>
            <button type="button" className="ag-search-result" onClick={() => onOpen(item.chat_id, item.turn_id)}>
              <strong>{item.title}</strong>
              {(item.excerpt || item.prompt) && <span>{item.excerpt || item.prompt}</span>}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

const effortLabels: Record<string, string> = {
  minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最大',
};

export function ModelsPanel({ projectId, selected, onChange }: {
  projectId: string; selected?: string | null; onChange: () => void;
}) {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [choice, setChoice] = useState(selected ?? '');
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let alive = true;
    get<Catalog>('models').then((response) => {
      if (alive) {
        setCatalog(response);
        setChoice((current) => current || response.default || '');
      }
    }).catch((problem) => {
      if (alive) setError(errorText(problem));
    }).finally(() => {
      if (alive) setBusy(false);
    });
    return () => { alive = false; };
  }, []);

  const groups = useMemo(() => {
    const result: Record<string, string> = {};
    for (const model of catalog?.models ?? []) result[model.group] = model.groupName;
    return result;
  }, [catalog]);
  const model = catalog?.models.find((item) => item.id === choice);
  const variants = (catalog?.models ?? []).filter((item) => item.group === model?.group);

  async function refresh() {
    setBusy(true);
    setError('');
    try {
      const result = await get<Catalog>('models', { refresh: '1' });
      setCatalog(result);
      if (!result.models.some((item) => item.id === choice)) setChoice(result.default ?? '');
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  }

  async function save(next: string | null) {
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      const result = await post<{ model: string }>('models/select', { project: projectId, model: next });
      setChoice(result.model);
      setSaved(true);
      onChange();
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ag-management">
      <p className="ag-muted">模型按项目保存。切换适用于之后提交的任务。</p>
      {busy && <p className="ag-muted" role="status">正在读取或保存模型…</p>}
      <Message error={error} />
      {catalog && (
        <div className="ag-form">
          <label htmlFor="ag-model">模型</label>
          <select id="ag-model" className="ag-input" value={model?.group ?? ''} disabled={busy} onChange={(event) => {
            const first = catalog.models.find((item) => item.group === event.currentTarget.value);
            if (first) { setChoice(first.id); setSaved(false); }
          }}>
            {!model && <option value="">选择模型</option>}
            {Object.entries(groups).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </select>
          {variants.some((item) => item.effort) && (
            <>
              <label htmlFor="ag-effort">推理强度</label>
              <select id="ag-effort" className="ag-input" value={choice} disabled={busy} onChange={(event) => { setChoice(event.currentTarget.value); setSaved(false); }}>
                {variants.map((item) => <option key={item.id} value={item.id}>{effortLabels[item.effort ?? ''] ?? item.name}</option>)}
              </select>
            </>
          )}
          <div className="ag-panel-actions">
            <button type="button" className="ag-button ag-primary" disabled={busy || !model} onClick={() => void save(choice)}>应用到项目</button>
            <button type="button" className="ag-button" disabled={busy || !catalog.default} onClick={() => void save(null)}>使用默认模型</button>
          </div>
        </div>
      )}
      <button type="button" className="ag-button" disabled={busy} onClick={() => void refresh()}><ArrowClockwise size={17} />刷新模型</button>
      {saved && <p className="ag-notice" role="status">项目设置已保存。</p>}
    </div>
  );
}

function Quota({ title, value }: { title: string; value: QuotaWindow | null }) {
  if (!value) return null;
  const reset = value.reset?.replace(/d/g, '天').replace(/h/g, '小时').replace(/m/g, '分钟').replace(/s/g, '秒');
  return <div className="ag-quota-row">
    <div><span>{title}</span><b>{value.remaining.toFixed(2)}%</b></div>
    <progress value={value.remaining} max={100} aria-label={title} />
    {reset && <small className="ag-muted">约 {reset}后重置</small>}
  </div>;
}

export function UsagePanel() {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState('');
  useEffect(() => {
    let alive = true;
    get<Usage>('usage').then((result) => { if (alive) setUsage(result); })
      .catch((problem) => { if (alive) setError(errorText(problem)); })
      .finally(() => { if (alive) setBusy(false); });
    return () => { alive = false; };
  }, []);

  async function refresh() {
    setBusy(true);
    setError('');
    try {
      setUsage(await get<Usage>('usage', { refresh: '1' }));
    } catch (problem) {
      setError(errorText(problem));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="ag-management">
      <section className="ag-credit">
        <h3>AI 积分余额</h3>
        <strong>{usage?.credits ?? '—'}</strong>
        {!!usage?.creditMessage && <p className="ag-muted">{usage.creditMessage}</p>}
        {!!usage?.checkedAt && <p className="ag-muted">{usage.stale ? '上次成功查询' : '更新于'} {localTime(usage.checkedAt)}</p>}
      </section>
      <section className="ag-credit">
        <h3>模型配额</h3>
        {usage?.quota.length ? <div className="ag-quota-groups">{usage.quota.map((group) => (
          <div key={group.name}>
            <h4>{group.name === 'GEMINI MODELS' ? 'Gemini 模型' : group.name === 'CLAUDE AND GPT MODELS' ? 'Claude 和 GPT 模型' : group.name}</h4>
            <Quota title="本周剩余" value={group.weekly} />
            <Quota title="5 小时剩余" value={group.fiveHour} />
          </div>
        ))}</div> :
          <p className="ag-muted">{busy ? '正在读取…' : '暂时没有可显示的模型配额。'}</p>}
      </section>
      <Message error={error || usage?.unavailable || ''} />
      <button type="button" className="ag-button" disabled={busy} onClick={() => void refresh()}><ArrowClockwise size={17} />{busy ? '正在查询…' : '刷新余额与配额'}</button>
    </div>
  );
}

export function ExportLink({ href }: { href: string }) {
  return <a className="ag-button" href={href} download><DownloadSimple size={17} />导出对话</a>;
}
