/**
 * UI Phase 1A — one formatter. Every helper that moved into lib/format.js must give byte-identical
 * output to the page copy it replaced. The OLD functions below are verbatim copies of those page
 * helpers as they were on main 32c7a9d6 (do not "fix" them — they are the reference).
 */
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../api/client.js', () => ({ Stats: {} }));
const { fmtDur, fmtDurPadded, fmtDurShort, fmtPct1 } = await import('../format.js');
const liveOpsFormat = await import('../../pages/liveops/format.js');

// pages/liveops/format.js (Live Ops, Queue Stats, Dashboard via liveops/Panels.jsx)
function oldLiveOpsFmtDur(sec) {
  if (sec == null || sec < 0) return '—';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}
// pages/reports/BreakHistoryReport.jsx and pages/reports/CallHistoryReport.jsx (identical copies)
function oldReportFmtDur(s) {
  if (s == null) return '—';
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  const p = n => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
}
// pages/LiveAgents.jsx
function oldLiveAgentsFmtDur(sec) {
  if (sec == null || sec < 0) return '—';
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}
// pages/Wallboard.jsx `pct` and pages/AgentPerformanceDashboard.jsx `fmtPct` (identical copies)
const oldWallboardPct = (v) => (v == null ? '—' : `${Number(v).toFixed(1)}%`);
const oldPerformanceFmtPct = v => (v == null ? '—' : `${Number(v).toFixed(1)}%`);

const DURATIONS = [
  null, undefined, 0, -0, -1, -5, -59, -60, -3600, 1, 9, 10, 59, 60, 61, 599, 600, 3599, 3600, 3601, 3661,
  7199, 36000, 86399, 86400, 90061, 360000, 0.4, 0.5, 14.4, 59.5, 59.999, 60.5, 3599.5, 3600.25, -0.5,
  NaN, Infinity, '', '45', '3600', 'abc', true,
];
const PERCENTS = [
  null, undefined, 0, -0, -1, -12.34, 0.04, 0.05, 0.25, 1, 12.25, 33.333, 50, 66.666, 81.44, 81.45, 99.95,
  99.99, 100, 100.04, 250, 1e21, NaN, Infinity, '', '81.4', 'abc', true,
];
const label = (v) => (typeof v === 'string' ? JSON.stringify(v) : String(v));

describe('lib/format duration helpers = the page copies they replaced', () => {
  it.each(DURATIONS.map((v) => [label(v), v]))('fmtDur(%s) = Live Ops copy', (_, v) => {
    expect(fmtDur(v)).toBe(oldLiveOpsFmtDur(v));
  });
  it.each(DURATIONS.map((v) => [label(v), v]))('fmtDurPadded(%s) = Call/Break History copy', (_, v) => {
    expect(fmtDurPadded(v)).toBe(oldReportFmtDur(v));
  });
  it.each(DURATIONS.map((v) => [label(v), v]))('fmtDurShort(%s) = Live Agents copy', (_, v) => {
    expect(fmtDurShort(v)).toBe(oldLiveAgentsFmtDur(v));
  });

  it('pages/liveops/format.js still exports the same fmtDur', () => {
    expect(liveOpsFormat.fmtDur).toBe(fmtDur);
  });

  // Readable anchors, so a reviewer sees the three styles without running the old copies.
  it.each([
    [null, '—', '—', '—'], [undefined, '—', '—', '—'], [-5, '—', '-1:-5', '—'], [0, '0:00', '00:00', '0s'],
    [59, '0:59', '00:59', '59s'], [60, '1:00', '01:00', '1m 00s'], [3599, '59:59', '59:59', '59m 59s'],
    [3600, '1:00:00', '1:00:00', '1:00:00'], [86400, '24:00:00', '24:00:00', '24:00:00'],
  ])('%s s → %s | %s | %s', (v, live, padded, short) => {
    expect([fmtDur(v), fmtDurPadded(v), fmtDurShort(v)]).toEqual([live, padded, short]);
  });
});

describe('lib/format fmtPct1 = Wallboard pct and Agent Performance fmtPct', () => {
  it.each(PERCENTS.map((v) => [label(v), v]))('fmtPct1(%s)', (_, v) => {
    expect(fmtPct1(v)).toBe(oldWallboardPct(v));
    expect(fmtPct1(v)).toBe(oldPerformanceFmtPct(v));
  });
  it.each([[null, '—'], [undefined, '—'], [0, '0.0%'], [81.44, '81.4%'], [100, '100.0%']])('%s → %s', (v, out) => {
    expect(fmtPct1(v)).toBe(out);
  });
});
