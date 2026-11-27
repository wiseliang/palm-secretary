'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { getSnapshot, post, WorkspaceError, type Scope, type Snapshot } from './api';

export function useWorkspace() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [fault, setFault] = useState<WorkspaceError | null>(null);
  const [switching, setSwitching] = useState(false);
  const scope = useRef<Scope>({ projectId: null, chatId: null });
  const confirmed = useRef<Scope>({ projectId: null, chatId: null });
  const switchPending = useRef(false);
  const request = useRef<AbortController | null>(null);

  const refresh = useCallback(async (next?: Scope) => {
    if (next) {
      scope.current = next;
      switchPending.current = true;
      setSwitching(true);
      setFault(null);
    }
    request.current?.abort();
    const current = new AbortController();
    request.current = current;
    try {
      const snapshot = await getSnapshot(scope.current, current.signal);
      if (current.signal.aborted) return;
      const settledScope = {
        projectId: snapshot.projectId, chatId: snapshot.chatId,
        turnId: snapshot.focusedTurn ?? null,
      };
      scope.current = settledScope;
      confirmed.current = settledScope;
      switchPending.current = false;
      setData(snapshot);
      setSwitching(false);
      setFault(null);
      const url = new URL(window.location.href);
      for (const [key, value] of [['project', snapshot.projectId], ['chat', snapshot.chatId], ['turn', settledScope.turnId]] as const) {
        if (value) url.searchParams.set(key, value);
        else url.searchParams.delete(key);
      }
      if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url);
      return snapshot;
    } catch (error) {
      if (current.signal.aborted) return;
      setFault(error instanceof WorkspaceError ? error : new WorkspaceError('连接中断，正在尝试恢复。', 0));
    } finally {
      if (request.current === current) request.current = null;
    }
  }, []);

  const isCurrent = useCallback((projectId: string | null, chatId?: string | null) =>
    !switchPending.current && confirmed.current.projectId === projectId &&
    (chatId === undefined || confirmed.current.chatId === chatId), []);

  useEffect(() => {
    const query = new URLSearchParams(window.location.search);
    scope.current = { projectId: query.get('project'), chatId: query.get('chat'), turnId: query.get('turn') };
    let mounted = true;
    const start = window.setTimeout(() => {
      void refresh().then(async (snapshot) => {
        if (mounted && snapshot?.engine === 'unknown') {
          // A restarted service can still have a valid Google login on disk.
          await post('engine/check', {}).catch(() => undefined);
          if (mounted) await refresh();
        }
      });
    }, 0);
    return () => {
      mounted = false;
      window.clearTimeout(start);
      request.current?.abort();
    };
  }, [refresh]);

  const loggedOut = fault?.status === 401;
  const active = Boolean(data?.active);
  useEffect(() => {
    if (loggedOut) return;
    let cancelled = false;
    let timer: number;
    const schedule = () => {
      timer = window.setTimeout(async () => {
        if (!document.hidden && !request.current) await refresh();
        if (!cancelled) schedule();
      }, active ? 1100 : 5000);
    };
    const restore = () => {
      if (!document.hidden && !request.current) void refresh();
    };
    schedule();
    document.addEventListener('visibilitychange', restore);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      document.removeEventListener('visibilitychange', restore);
    };
  }, [active, loggedOut, refresh]);

  return { data, fault, refresh, switching, isCurrent };
}
