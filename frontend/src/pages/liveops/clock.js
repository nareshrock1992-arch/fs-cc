// Live Operations — ONE shared 1 s clock.
//
// Before LO-1 the page held the clock in its own state, so every second the whole page (every table row)
// re-rendered. Now the page and the small <Elapsed> cells subscribe here; table rows are memoized and only
// the cells that show a running duration repaint. The interval runs only while something is subscribed
// (one interval no matter how many cells), and stops when the page unmounts.
//
// Server skew: the page sets it from /stats/live-agents `server_time`, so durations follow the server clock
// exactly as before (nowMs = local time + skew).
import { useSyncExternalStore } from 'react';

let skewMs = 0;
let current = Date.now();
let timer = null;
const subscribers = new Set();

function tick() {
  current = Date.now();
  for (const fn of subscribers) fn();
}

function subscribe(fn) {
  subscribers.add(fn);
  if (!timer) {
    current = Date.now(); // fresh value; React re-reads the snapshot right after subscribing
    timer = setInterval(tick, 1000);
  }
  return () => {
    subscribers.delete(fn);
    if (subscribers.size === 0 && timer) { clearInterval(timer); timer = null; }
  };
}

const snapshot = () => current;

/** Current time in ms on the server clock; re-renders the caller once a second. */
export function useNow() {
  return useSyncExternalStore(subscribe, snapshot, snapshot) + skewMs;
}

/** server_time − local time, in ms (from the live-agents response). */
export function setClockSkew(ms) {
  skewMs = Number.isFinite(ms) ? ms : 0;
}

/** For tests: how many components listen, and whether the interval runs. */
export function clockStats() {
  return { subscribers: subscribers.size, running: timer != null };
}
