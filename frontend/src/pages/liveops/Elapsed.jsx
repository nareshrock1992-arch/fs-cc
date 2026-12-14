import { useNow } from './clock.js';
import { fmtDur, secsSince } from './format.js';

/**
 * A running duration (m:ss / h:mm:ss) from a timestamp, ticking once a second on the shared clock.
 * It is the only part of a table row that repaints every second. `since` missing/invalid → "—".
 */
export default function Elapsed({ since, suffix = '' }) {
  const now = useNow();
  return <>{fmtDur(secsSince(since, now))}{suffix}</>;
}
