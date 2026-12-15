// Virtual rows (LO-4): with many rows, only the visible ones (+ overscan) are in the page.
// Fixed row height (from density) keeps it simple and exact. Below `threshold` rows everything renders.
// No dependency; one scroll listener on the list's own scroll box.
import { useEffect, useState } from 'react';

export const VIRTUAL_THRESHOLD = 60;
const FALLBACK_VIEWPORT = 640; // px, when the box has no measured height yet (first paint, jsdom)

export function useVirtualRows({ count, rowHeight, boxRef, overscan = 8, threshold = VIRTUAL_THRESHOLD }) {
  const [scrollTop, setScrollTop] = useState(0);
  const [height, setHeight] = useState(0);
  const on = count > threshold;

  useEffect(() => {
    const el = boxRef.current;
    if (!on || !el) return undefined;
    const measure = () => setHeight(el.clientHeight);
    const onScroll = () => setScrollTop(el.scrollTop);
    measure();
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    return () => { el.removeEventListener('scroll', onScroll); ro?.disconnect(); };
  }, [on, boxRef]);

  if (!on) return { on, start: 0, end: count, padTop: 0, padBottom: 0 };
  const view = height || FALLBACK_VIEWPORT;
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const end = Math.min(count, Math.ceil((scrollTop + view) / rowHeight) + overscan);
  return { on, start, end, padTop: start * rowHeight, padBottom: (count - end) * rowHeight };
}
