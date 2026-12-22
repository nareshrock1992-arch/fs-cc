// Virtual rows (LO-4): with many rows, only the visible ones (+ overscan) are in the page.
// Fixed row height (from density) keeps it simple and exact. Below `threshold` rows everything renders.
// No dependency; one scroll listener on the list's own scroll box.
import { useEffect, useState } from 'react';

export const VIRTUAL_THRESHOLD = 60;
const FALLBACK_VIEWPORT = 640; // px, when the box has no measured height yet (first paint, jsdom)

// sizes (LO-6c): optional fixed height per item (rows and group headers differ). Without it every item is rowHeight.
export function useVirtualRows({ count, rowHeight, sizes, boxRef, overscan = 8, threshold = VIRTUAL_THRESHOLD }) {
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
  if (sizes) {
    // Prefix sums; a linear walk is fine for a few thousand items and runs only on scroll / data change.
    let top = 0; let i = 0;
    while (i < count && top + sizes[i] <= scrollTop) { top += sizes[i]; i++; }
    const start = Math.max(0, i - overscan);
    let padTop = 0; for (let k = 0; k < start; k++) padTop += sizes[k];
    let y = top; let j = i;
    while (j < count && y < scrollTop + view) { y += sizes[j]; j++; }
    const end = Math.min(count, j + overscan);
    let padBottom = 0; for (let k = end; k < count; k++) padBottom += sizes[k];
    return { on, start, end, padTop, padBottom };
  }
  const start = Math.max(0, Math.floor(scrollTop / rowHeight) - overscan);
  const end = Math.min(count, Math.ceil((scrollTop + view) / rowHeight) + overscan);
  return { on, start, end, padTop: start * rowHeight, padBottom: (count - end) * rowHeight };
}
