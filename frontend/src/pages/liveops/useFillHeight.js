// One scroll area (LO-6a): on screens that are wide AND tall enough (Tailwind `tall`), the Live Operations page is
// sized to the window so it never scrolls itself; the open tab's list fills the rest and scrolls inside.
// Smaller or zoomed windows keep the normal page scroll (height left to the content).
import { useLayoutEffect, useState } from 'react';

export const FILL_QUERY = '(min-width: 64rem) and (min-height: 44rem)'; // same as `tall` in tailwind.config.js

// `active`: false while the page shows its loading skeleton (the element is not on screen yet).
export function useFillHeight(ref, active = true) {
  const [height, setHeight] = useState(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const mq = typeof window.matchMedia === 'function' ? window.matchMedia(FILL_QUERY) : null;
    if (!active || !el || !mq) return undefined;
    const measure = () => {
      if (!mq.matches) { setHeight(null); return; }
      // Space below the page inside the scrolling <main> (its container's bottom padding).
      const pad = parseFloat(getComputedStyle(el.parentElement || el).paddingBottom) || 0;
      const top = el.getBoundingClientRect().top + (el.closest('main')?.scrollTop || 0);
      setHeight(Math.max(320, Math.floor(window.innerHeight - top - pad)));
    };
    measure();
    window.addEventListener('resize', measure);
    mq.addEventListener?.('change', measure);
    // The top bar above <main> can change height after load (wrapping, banners): re-measure when <main> resizes.
    const main = el.closest('main');
    const ro = main && typeof ResizeObserver === 'function' ? new ResizeObserver(measure) : null;
    ro?.observe(main);
    return () => { window.removeEventListener('resize', measure); mq.removeEventListener?.('change', measure); ro?.disconnect(); };
  }, [ref, active]);
  return height;
}
