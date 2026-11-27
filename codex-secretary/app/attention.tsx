'use client';

import { ArrowClockwise, ArrowRight } from '@phosphor-icons/react';
import { useEffect, useState, type ReactNode } from 'react';
import type { AttentionItem } from '../server/handoff-routes';

type TaskScope = 'project' | 'attention';
type AttentionPage = { items: AttentionItem[]; more: boolean; unavailable: string[] };

const empty: AttentionPage = { items: [], more: false, unavailable: [] };
const groups = { handoff: '待接手', review: '待核对', failed: '执行失败' };
const sources: Record<string, string> = { palm: '掌心助理', antigravity: 'Antigravity', handoffs: '项目接替' };

export function TaskScopeTabs({ scope, onChange, children }: {
  scope: TaskScope; onChange: (value: TaskScope) => void; children?: ReactNode;
}) {
  return <div className="task-scope">
    <div className="task-scope-tabs" role="group" aria-label="任务范围">
      <button type="button" aria-pressed={scope === 'project'} onClick={() => onChange('project')}>当前项目</button>
      <button type="button" aria-pressed={scope === 'attention'} onClick={() => onChange('attention')}>待我处理</button>
    </div>
    {children}
  </div>;
}

function itemLink(item: AttentionItem) {
  const path = item.engine === 'palm' ? '/' : '/antigravity';
  const params = item.handoffTab ? new URLSearchParams({ handoff: item.id, handoffTab: item.handoffTab }) :
    new URLSearchParams({ project: item.projectId, attentionTask: item.id });
  return path + '?' + params;
}

export function setTaskLocation(scope?: TaskScope) {
  const url = new URL(window.location.href);
  for (const key of ['attentionTask', 'handoff', 'handoffTab']) url.searchParams.delete(key);
  if (scope === 'attention') url.searchParams.set('tasks', scope);
  else url.searchParams.delete('tasks');
  if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
}

async function fetchAttention<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch('/api/attention' + path, { cache: 'no-store', ...init });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result) throw new Error(result?.error || '待处理事项暂时无法读取，请刷新重试。');
  return result as T;
}

export function AttentionList() {
  const [page, setPage] = useState(empty);
  const [limit, setLimit] = useState(60);
  const [revision, setRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [actionError, setActionError] = useState('');
  const [dismissing, setDismissing] = useState('');
  const refresh = () => { setLoading(true); setRevision((value) => value + 1); };

  useEffect(() => {
    let active = true;
    let controller: AbortController | undefined;
    function load() {
      controller?.abort();
      const request = new AbortController();
      controller = request;
      void fetchAttention<AttentionPage>('?limit=' + limit, { signal: request.signal })
        .then((result) => {
          if (active && !request.signal.aborted) { setPage(result); setError(''); }
        })
        .catch((problem: Error) => {
          if (active && !request.signal.aborted) setError(problem.message);
        })
        .finally(() => {
          if (active && !request.signal.aborted) setLoading(false);
        });
    }
    const whenVisible = () => { if (!document.hidden) load(); };
    load();
    const timer = window.setInterval(whenVisible, 8000);
    document.addEventListener('visibilitychange', whenVisible);
    return () => {
      active = false;
      controller?.abort();
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', whenVisible);
    };
  }, [limit, revision]);

  async function dismiss(item: AttentionItem, key: string) {
    setDismissing(key);
    setActionError('');
    try {
      await fetchAttention('/dismiss', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ engine: item.engine, project: item.projectId, task: item.id }) });
      setPage((current) => ({ ...current, items: current.items.filter((entry) => entry.engine !== item.engine || entry.id !== item.id || entry.kind !== 'failed') }));
      refresh();
    } catch (problem) {
      setActionError(problem instanceof Error ? problem.message : '无法更新任务状态，请重试。');
    } finally { setDismissing(''); }
  }

  return <section className="attention-list" aria-label="两侧待处理事项" aria-busy={loading}>
    <div className="attention-toolbar">
      <span>掌心助理和 Antigravity</span>
      <button type="button" className="attention-button" disabled={loading} onClick={refresh}><ArrowClockwise size={16} aria-hidden />刷新</button>
    </div>
    {loading && !page.items.length && <p role="status">正在读取待处理事项…</p>}
    {error && <p className="attention-error" role="alert">{error}</p>}
    {!!page.unavailable.length && <p className="attention-error" role="status">{page.unavailable.map((engine) => sources[engine]).join('、')}暂时无法读取。</p>}
    {actionError && <p className="attention-error" role="alert">{actionError}</p>}
    {!loading && !error && !page.items.length && <p>{page.unavailable.length ? '已连接的服务暂无待处理事项。' : '暂无待处理事项。'}</p>}
    {(Object.keys(groups) as AttentionItem['kind'][]).map((kind) => {
      const items = page.items.filter((item) => item.kind === kind);
      return !!items.length && <section className="attention-group" key={kind} aria-label={groups[kind]}>
        <h3>{groups[kind]}</h3>
        <ul>{items.map((item) => {
          const key = [item.engine, item.handoffTab ? 'handoff' : 'task', item.id].join(':');
          return <li key={key}>
            <div className="attention-copy">
              <p className="attention-source">{sources[item.engine]} · {item.projectName}</p>
              <a className="attention-open" href={itemLink(item)}><strong>{item.title}</strong><ArrowRight size={17} aria-hidden /></a>
              {item.details && <p>{item.details}</p>}
            </div>
            {kind === 'failed' && <button type="button" className="attention-button"
              disabled={!!dismissing} aria-label={`标为已处理 ${item.title}`}
              onClick={() => void dismiss(item, key)}>{dismissing === key ? '正在处理…' : '标为已处理'}</button>}
          </li>;
        })}</ul>
      </section>;
    })}
    {page.more && limit < 1000 && <button type="button" className="attention-button" disabled={loading}
      onClick={() => { setLoading(true); setLimit((value) => Math.min(1000, value + 60)); }}>加载更多</button>}
  </section>;
}
