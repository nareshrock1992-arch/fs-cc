import { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../api/client.js';

// QM1 rail badge: number of new evaluations (submitted, not yet acknowledged or disputed).
//
// Never polls. It asks the server only:
//   - when the desk loads,
//   - when the agent becomes idle again after a call (at most once per MIN_GAP_MS),
//   - when the browser tab becomes visible again while idle (same gap).
// While a call is ringing, connected or on hold nothing is requested and the state is not
// touched, so the desk is never re-rendered by this during a call; an answer that arrives
// during a call is kept and shown once the agent is idle.

export const MIN_GAP_MS = 60_000;

// Shared across mounts: the desk is rendered once before the browser phone loads and again
// inside it, which must not cost a second request.
const cache = { count: null, at: 0, inFlight: null, setAt: 0 };
export function _resetNewEvaluationCountCache() { cache.count = null; cache.at = 0; cache.inFlight = null; cache.setAt = 0; }

export function useNewEvaluationCount({ busy = false, minGapMs = MIN_GAP_MS } = {}) {
  const [count, setCount] = useState(cache.count);
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const pending = useRef(null);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const apply = useCallback((n) => {
    cache.count = n;
    if (!mounted.current) return;
    if (busyRef.current) { pending.current = n; return; }
    pending.current = null;
    setCount(n);
  }, []);

  const refresh = useCallback(async () => {
    if (busyRef.current) return;
    if (cache.inFlight) return;
    if (cache.at && Date.now() - cache.at < minGapMs) {
      if (cache.count !== null) apply(cache.count);
      return;
    }
    cache.at = Date.now();
    const startedSeq = cache.setAt;
    cache.inFlight = (async () => {
      try {
        const r = await api.newEvaluationCount();
        const n = Number(r?.count);
        // The Quality page reported an exact number meanwhile: that one wins.
        if (cache.setAt === startedSeq) apply(Number.isFinite(n) && n >= 0 ? n : 0);
      } catch { /* no badge when the server cannot answer; the Quality page shows why */ }
      finally { cache.inFlight = null; }
    })();
  }, [apply, minGapMs]);

  // Desk load, and every time the agent becomes idle again.
  useEffect(() => {
    if (busy) return;
    if (pending.current !== null) { const n = pending.current; pending.current = null; setCount(n); }
    refresh();
  }, [busy, refresh]);

  useEffect(() => {
    const onVisible = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refresh]);

  // The Quality page reports the exact number after loading the list or after an
  // acknowledge / dispute (an agent action, so updating at once is expected).
  const set = useCallback((n) => {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return;
    cache.count = v; cache.at = Date.now(); cache.setAt += 1;
    pending.current = null;
    if (mounted.current) setCount(v);
  }, []);

  return { count, set, refresh };
}
