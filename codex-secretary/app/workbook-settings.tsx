'use client';

import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { X } from '@phosphor-icons/react';

type State = 'bound' | 'unbound' | 'expired';
export default function WorkbookSettings({ onClose }: { onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const password = useId();
  const [state, setState] = useState<State>();
  const [replace, setReplace] = useState(false);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    const element = dialog.current;
    const trigger = document.activeElement;
    element?.showModal();
    return () => {
      element?.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  async function request(method: 'GET' | 'POST' | 'DELETE', signal?: AbortSignal) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await fetch('/api/workbook/connection', {
        method, signal, cache: 'no-store',
        ...(method === 'POST' ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) } : {}),
      });
      const body = await result.json().catch(() => null);
      if (!result.ok) throw new Error(body?.error || '工作簿连接暂时不可用。');
      if (!['bound', 'unbound', 'expired'].includes(body?.state)) throw new Error('工作簿连接状态暂不可用。');
      setState(body.state);
      setReplace(false);
      setNotice(body.message ?? (method === 'POST' ? '绑定成功。请在新对话中查询工作簿。' : ''));
    } catch (problem) {
      if (!signal?.aborted) setError(problem instanceof TypeError ? '网络连接中断，请重试。' : (problem as Error).message);
    } finally {
      if (!signal?.aborted) {
        setBusy(false);
        if (method === 'POST') setToken('');
      }
    }
  }

  const load = useRef<() => void>(() => {});
  useEffect(() => {
    const controller = new AbortController();
    load.current = () => void request('GET', controller.signal);
    load.current();
    return () => controller.abort();
    // Load connection status once when the dialog opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function bind(event: FormEvent) {
    event.preventDefault();
    if (token.trim() && !busy) void request('POST');
  }

  return <dialog ref={dialog} className="handoff-dialog" aria-labelledby={title} onCancel={(event) => {
    event.preventDefault();
    if (!busy) onClose();
  }} onClick={(event) => { if (!busy && event.target === event.currentTarget) onClose(); }}>
    <div className="handoff-shell handoff">
      <header><h2 id={title}>工作簿联动</h2><button type="button" aria-label="关闭" disabled={busy} onClick={onClose}><X size={20} /></button></header>
      <p role="status">{state === 'bound' ? '已绑定 · 总结只读' : state === 'expired' ? '授权已失效，请重新绑定。' : state === 'unbound' ? '未绑定' : busy ? '正在读取连接状态…' : '连接状态暂不可用'}</p>
      {state === 'bound' && !replace && <p className="handoff-muted">在新对话中可按时间、项目或关键词查询工作资料，并追问出处。</p>}
      {state && (state !== 'bound' || replace) && <form className="handoff-compose" onSubmit={bind}>
        <p className="handoff-muted">在工作簿打开「设置 → 掌心助理联动 → 总结只读」，生成联动令牌后粘贴到这里。</p>
        <label htmlFor={password}>总结只读令牌</label>
        <input id={password} className="ag-input" type="password" autoComplete="off" autoCapitalize="none" spellCheck={false}
          style={{ width: '100%', border: '1px solid var(--line)', borderRadius: 'var(--radius-control)', minHeight: 44, padding: '6px 10px', fontSize: 16 }}
          maxLength={4096} value={token} onChange={(event) => setToken(event.currentTarget.value)} disabled={busy} required />
        <button type="submit" className="handoff-action handoff-primary" disabled={busy || !token.trim()}>{busy ? '正在验证…' : replace ? '确认更换令牌' : '绑定工作簿'}</button>
      </form>}
      {state && state !== 'unbound' && <div className="handoff-actions">
        {state === 'bound' && <button type="button" className="handoff-action" disabled={busy} onClick={() => { setReplace(!replace); setToken(''); }}>
          {replace ? '取消更换' : '更换令牌'}
        </button>}
        <button type="button" className="handoff-action" disabled={busy} onClick={() => void request('DELETE')}>解除绑定</button>
      </div>}
      {error && <p role="alert" className="handoff-error">{error}</p>}
      {!state && error && <button type="button" className="handoff-action" onClick={() => load.current()}>重试</button>}
      {notice && <p role="status" className="handoff-muted">{notice}</p>}
    </div>
  </dialog>;
}
