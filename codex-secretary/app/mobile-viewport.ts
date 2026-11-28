'use client';

import { useEffect, type RefObject } from 'react';

function observeViewport(element: HTMLElement, viewport: VisualViewport) {
  const mobile = window.matchMedia('(max-width: 759px)');
  let frame = 0;

  const reset = () => {
    element.style.removeProperty('--mobile-visible-height');
    element.style.removeProperty('--mobile-visible-top');
    element.style.removeProperty('--mobile-bottom-inset');
    delete element.dataset.viewportInset;
    delete element.dataset.compact;
  };
  const update = () => {
    if (!mobile.matches || viewport.scale !== 1 || viewport.height <= 0) {
      reset();
      return;
    }
    const layoutHeight = document.documentElement.clientHeight || window.innerHeight;
    const top = Math.max(0, viewport.offsetTop);
    const bottom = Math.max(0, layoutHeight - (top + viewport.height));
    element.style.setProperty('--mobile-visible-height', `${viewport.height}px`);
    element.style.setProperty('--mobile-visible-top', `${top}px`);
    element.style.setProperty('--mobile-bottom-inset', `${bottom}px`);
    element.toggleAttribute('data-viewport-inset', layoutHeight - viewport.height > 1 || top > 1);
    element.dataset.compact = String(viewport.height < 500);
  };
  const schedule = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(update);
  };

  update();
  viewport.addEventListener('resize', schedule);
  viewport.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  mobile.addEventListener('change', schedule);
  return () => {
    cancelAnimationFrame(frame);
    viewport.removeEventListener('resize', schedule);
    viewport.removeEventListener('scroll', schedule);
    window.removeEventListener('resize', schedule);
    mobile.removeEventListener('change', schedule);
    reset();
  };
}

export function useMobileViewport(enabled: boolean, ref?: RefObject<HTMLElement | null>) {
  useEffect(() => {
    if (!enabled) return;
    const viewport = window.visualViewport;
    const element = ref ? ref.current : document.documentElement;
    if (viewport && element) return observeViewport(element, viewport);
  }, [enabled, ref]);
}
