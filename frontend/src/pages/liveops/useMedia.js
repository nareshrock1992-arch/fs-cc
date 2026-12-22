// Small layout hooks for the Live Operations workspace (LO-6b/6c).
import { useEffect, useState } from 'react';

/** True while the media query matches. No matchMedia (old browsers, tests) → false. */
export function useMediaQuery(query) {
  const get = () => (typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia(query).matches : false);
  const [on, setOn] = useState(get);
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return undefined;
    const mq = window.matchMedia(query);
    const onChange = () => setOn(mq.matches);
    onChange();
    mq.addEventListener?.('change', onChange);
    return () => mq.removeEventListener?.('change', onChange);
  }, [query]);
  return on;
}

/**
 * Width of an element in px (0 until measured; stays 0 without ResizeObserver).
 * Takes a ref or the element itself; pass the element (callback ref kept in state) when it mounts later
 * than the component, so measuring starts once it exists.
 */
export function useElementWidth(target) {
  const [w, setW] = useState(0);
  const el = target && typeof target === 'object' && 'current' in target ? target.current : target;
  useEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, [el]);
  return w;
}

/** Side panel beside the list: from 1280 px wide windows (design LO-6 §2.3). Smaller: overlay drawer. */
export const SPLIT_QUERY = '(min-width: 1280px)';
