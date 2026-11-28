'use client';

import { useEffect, useRef, useState } from 'react';

type ComposerDraft = { text: string; files: string[]; requestId?: string };
const prefix = 'palm:antigravity:draft:';
const keyPattern = /^[a-f0-9]{32}:(?:[a-f0-9]{32})?$/;
const requestPattern = /^[a-f0-9]{32}$/;
export const emptyDraft: ComposerDraft = { text: '', files: [] };

function decode(raw: string | null): ComposerDraft | undefined {
  if (!raw) return undefined;
  try {
    const draft = JSON.parse(raw) as Partial<ComposerDraft> | null;
    if (!draft || typeof draft.text !== 'string' || draft.text.length > 50_000 || !Array.isArray(draft.files) ||
      draft.files.some((name) => typeof name !== 'string')) return undefined;
    return {
      text: draft.text, files: [...new Set(draft.files)],
      requestId: typeof draft.requestId === 'string' && requestPattern.test(draft.requestId) ? draft.requestId : undefined,
    };
  } catch {
    return undefined;
  }
}

function readDrafts(): Record<string, ComposerDraft> {
  const drafts: Record<string, ComposerDraft> = {};
  if (typeof window === 'undefined') return drafts;
  try {
    for (let index = 0; index < window.localStorage.length; index++) {
      const key = window.localStorage.key(index);
      if (!key?.startsWith(prefix) || !keyPattern.test(key.slice(prefix.length))) continue;
      const draft = decode(window.localStorage.getItem(key));
      if (draft) drafts[key.slice(prefix.length)] = draft;
    }
  } catch { /* Private browsing can disable storage. */ }
  return drafts;
}

export function composerKey(project: string, chat: string | null) {
  return project + ':' + (chat ?? '');
}

export function useComposerDrafts() {
  const [drafts, setDrafts] = useState(readDrafts);
  const current = useRef(drafts);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      const key = event.key?.startsWith(prefix) ? event.key.slice(prefix.length) : '';
      if (!keyPattern.test(key)) return;
      const next = { ...current.current };
      const draft = decode(event.newValue);
      if (draft) next[key] = draft;
      else delete next[key];
      current.current = next;
      setDrafts(next);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);

  function updateDraft(key: string, update: (previous: ComposerDraft) => ComposerDraft) {
    const previous = current.current[key] ?? emptyDraft;
    const draft = update(previous);
    if (draft === previous) return;
    const next = { ...current.current };
    const keep = Boolean(draft.text || draft.files.length || draft.requestId);
    if (keep) next[key] = draft;
    else delete next[key];
    current.current = next;
    setDrafts(next);
    try {
      if (keep) window.localStorage.setItem(prefix + key, JSON.stringify(draft));
      else window.localStorage.removeItem(prefix + key);
    } catch { /* Keep editing in the current page when storage is unavailable. */ }
  }

  return { drafts, updateDraft };
}
