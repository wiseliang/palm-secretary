'use client';

import { ArrowDown } from '@phosphor-icons/react';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';

const followDistance = 80;

function selectionIn(content: HTMLElement) {
  const selection = window.getSelection();
  return selection && !selection.isCollapsed &&
    (content.contains(selection.anchorNode) || content.contains(selection.focusNode)) ? selection : null;
}

export function useReplyFollow(scope: string, { nested = false, hold = false } = {}) {
  const [content, contentRef] = useState<HTMLElement | null>(null);
  const [showJump, setShowJump] = useState(false);
  const following = useRef(true);
  const jump = useRef<(focus?: boolean) => void>(() => {});

  useLayoutEffect(() => {
    following.current = true;
  }, [content, scope]);

  useLayoutEffect(() => {
    const viewport = nested ? content?.parentElement : document.scrollingElement;
    if (!content || !viewport) return;
    const scrollTarget = nested ? viewport : window;
    const mobile = window.matchMedia('(max-width: 759px)');
    const visual = window.visualViewport;
    const layout = document.documentElement;
    let restingHeight = layout.clientHeight;
    let layoutWidth = layout.clientWidth;
    let lastTop = viewport.scrollTop;
    let touchY: number | undefined;
    const distance = () => viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop;
    const bottom = () => {
      if (distance() > 1) viewport.scrollTo({ top: viewport.scrollHeight, behavior: 'instant' });
      lastTop = viewport.scrollTop;
    };
    const updateButton = () => setShowJump(distance() > followDistance);
    if (hold) following.current = false;

    const onScroll = () => {
      const top = viewport.scrollTop;
      if (hold || top < lastTop || selectionIn(content)) following.current = false;
      else if (top > lastTop && distance() <= 2) following.current = true;
      lastTop = top;
      updateButton();
    };
    const onWheel = (event: WheelEvent) => {
      if (event.deltaY < 0) following.current = false;
    };
    const onTouchStart = (event: TouchEvent) => {
      touchY = event.touches.length === 1 ? event.touches[0].clientY : undefined;
    };
    const onTouchMove = (event: TouchEvent) => {
      const nextY = event.touches.length === 1 ? event.touches[0].clientY : undefined;
      if (nextY !== undefined && touchY !== undefined && nextY > touchY) following.current = false;
      touchY = nextY;
    };
    const onSelection = () => {
      if (selectionIn(content)) following.current = false;
      updateButton();
    };
    const keyboardVisible = () => {
      if (!mobile.matches) return false;
      const height = layout.clientHeight;
      const active = document.activeElement;
      const editing = active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement ||
        (active instanceof HTMLElement && active.isContentEditable);
      if (!editing || layoutWidth !== layout.clientWidth) restingHeight = height;
      layoutWidth = layout.clientWidth;
      return Boolean((visual?.scale === 1 && height - visual.height > 80) || (editing && restingHeight - height > 80));
    };
    const sync = () => {
      if (!content.isConnected) return;
      if (!hold && following.current && !selectionIn(content) && !keyboardVisible()) bottom();
      updateButton();
    };

    jump.current = (focus) => {
      selectionIn(content)?.removeAllRanges();
      following.current = true;
      bottom();
      if (focus) content.focus({ preventScroll: true });
      setShowJump(false);
    };

    const firstFrame = requestAnimationFrame(sync);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(sync);
    const mutations = observer ? null : new MutationObserver(sync);
    observer?.observe(content);
    observer?.observe(viewport);
    mutations?.observe(content, { childList: true, characterData: true, subtree: true });
    scrollTarget.addEventListener('scroll', onScroll, { passive: true });
    content.addEventListener('wheel', onWheel, { passive: true });
    content.addEventListener('touchstart', onTouchStart, { passive: true });
    content.addEventListener('touchmove', onTouchMove, { passive: true });
    document.addEventListener('selectionchange', onSelection);
    window.addEventListener('resize', sync);
    visual?.addEventListener('resize', sync);
    return () => {
      cancelAnimationFrame(firstFrame);
      observer?.disconnect();
      mutations?.disconnect();
      scrollTarget.removeEventListener('scroll', onScroll);
      content.removeEventListener('wheel', onWheel);
      content.removeEventListener('touchstart', onTouchStart);
      content.removeEventListener('touchmove', onTouchMove);
      document.removeEventListener('selectionchange', onSelection);
      window.removeEventListener('resize', sync);
      visual?.removeEventListener('resize', sync);
      jump.current = () => {};
    };
  }, [content, scope, hold, nested]);

  const pauseFollow = useCallback(() => { following.current = false; }, []);
  const jumpToLatest = useCallback((focus = false) => jump.current(focus), []);
  return { contentRef, showJump: Boolean(content && showJump), jumpToLatest, pauseFollow };
}

export function ReplyJump({ onJump, className }: { onJump: (focus: boolean) => void; className?: string }) {
  return <button type="button" className={`reply-jump ${className ?? ''}`} onClick={event => onJump(event.detail === 0)}>
    <ArrowDown size={17} aria-hidden />回到最新回复
  </button>;
}
