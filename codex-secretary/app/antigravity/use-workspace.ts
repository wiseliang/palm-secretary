'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { getSnapshotConditional, post, WorkspaceError, type FileItem, type Scope, type Snapshot, type Turn } from './api';

const switchTimeoutMs = 15_000;

function sameFileList(a: FileItem[], b: FileItem[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].name !== b[i].name || a[i].size !== b[i].size) return false;
  }
  return true;
}

function sameTurn(a: Turn, b: Turn): boolean {
  if (a.id !== b.id || a.status !== b.status || a.reply !== b.reply || a.prompt !== b.prompt ||
      a.details !== b.details || a.needs_review !== b.needs_review || a.failure_code !== b.failure_code ||
      a.model !== b.model || a.created !== b.created) return false;
  const aa = a.attachments ?? [];
  const ba = b.attachments ?? [];
  if (aa.length !== ba.length) return false;
  for (let i = 0; i < aa.length; i++) {
    if (aa[i] !== ba[i]) return false;
  }
  return true;
}

function stabilizeSnapshot(previous: Snapshot | null, next: Snapshot): Snapshot {
  if (!previous) return next;
  const prevById = new Map(previous.turns.map((turn) => [turn.id, turn]));
  let turnsChanged = previous.turns.length !== next.turns.length;
  const turns = next.turns.map((turn, index) => {
    const existing = prevById.get(turn.id);
    if (existing && sameTurn(existing, turn)) {
      if (previous.turns[index] !== existing) turnsChanged = true;
      return existing;
    }
    turnsChanged = true;
    return turn;
  });
  const outbox = sameFileList(previous.outbox, next.outbox) ? previous.outbox : next.outbox;
  const inbox = sameFileList(previous.inbox, next.inbox) ? previous.inbox : next.inbox;
  return {
    ...next,
    turns: turnsChanged ? turns : previous.turns,
    outbox,
    inbox,
  };
}

export function useWorkspace() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [fault, setFault] = useState<WorkspaceError | null>(null);
  const [switching, setSwitching] = useState(false);
  const scope = useRef<Scope>({ projectId: null, chatId: null });
  const confirmed = useRef<Scope>({ projectId: null, chatId: null });
  const switchPending = useRef(false);
  const request = useRef<AbortController | null>(null);
  const etagRef = useRef<string | null>(null);
  const dataRef = useRef<Snapshot | null>(null);

  const refresh = useCallback(async (next?: Scope) => {
    if (next) {
      scope.current = next;
      switchPending.current = true;
      etagRef.current = null;
      setSwitching(true);
      setFault(null);
    } else if (switchPending.current && request.current) {
      // A background refresh must not cancel the requested project or conversation.
      return;
    }
    const isSwitch = switchPending.current;
    request.current?.abort();
    const current = new AbortController();
    request.current = current;
    let timedOut = false;
    const timeout = isSwitch ? window.setTimeout(() => {
      timedOut = true;
      current.abort();
    }, switchTimeoutMs) : undefined;
    try {
      const response = await getSnapshotConditional(scope.current, etagRef.current, current.signal);
      if (current.signal.aborted) return;
      etagRef.current = response.etag;
      if (response.notModified) {
        if (isSwitch) throw new WorkspaceError('未收到所选项目或对话，请重新选择。', 0);
        setFault(null);
        return dataRef.current ?? undefined;
      }
      const snapshot = response.snapshot!;
      const settledScope = {
        projectId: snapshot.projectId, chatId: snapshot.chatId,
        turnId: snapshot.focusedTurn ?? null,
      };
      scope.current = settledScope;
      confirmed.current = settledScope;
      switchPending.current = false;
      setData((previous) => {
        const stable = stabilizeSnapshot(previous, snapshot);
        dataRef.current = stable;
        return stable;
      });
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
      if (current.signal.aborted && !timedOut) return;
      etagRef.current = null;
      if (isSwitch) {
        scope.current = confirmed.current;
        switchPending.current = false;
        setSwitching(false);
      }
      setFault(timedOut ? new WorkspaceError('切换超时，已保留原项目和对话，请重试。', 0)
        : error instanceof WorkspaceError ? error : new WorkspaceError('连接中断，正在尝试恢复。', 0));
    } finally {
      window.clearTimeout(timeout);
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
    let timer: number | undefined;
    const clearTimer = () => {
      if (timer !== undefined) {
        window.clearTimeout(timer);
        timer = undefined;
      }
    };
    const schedule = () => {
      clearTimer();
      if (cancelled || document.hidden || navigator.onLine === false) return;
      timer = window.setTimeout(async () => {
        timer = undefined;
        if (!document.hidden && navigator.onLine !== false && !request.current) await refresh();
        if (!cancelled) schedule();
      }, active ? 1100 : 5000);
    };
    const wake = () => {
      if (document.hidden) {
        clearTimer();
        return;
      }
      if (navigator.onLine === false) {
        clearTimer();
        return;
      }
      clearTimer();
      void (request.current ? Promise.resolve() : refresh()).finally(() => {
        if (!cancelled) schedule();
      });
    };
    const pause = () => clearTimer();
    schedule();
    document.addEventListener('visibilitychange', wake);
    window.addEventListener('online', wake);
    window.addEventListener('offline', pause);
    window.addEventListener('focus', wake);
    return () => {
      cancelled = true;
      clearTimer();
      document.removeEventListener('visibilitychange', wake);
      window.removeEventListener('online', wake);
      window.removeEventListener('offline', pause);
      window.removeEventListener('focus', wake);
    };
  }, [active, loggedOut, refresh]);

  return { data, fault, refresh, switching, isCurrent };
}
