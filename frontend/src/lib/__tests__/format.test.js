/**
 * UI Phase 0 PR-A, row A10 — times are shown in the BUSINESS time zone (BUSINESS_TIMEZONE, e.g.
 * Asia/Riyadh) read once from GET /stats/business-date, not in the zone of the computer that opens
 * the portal. Browser simulated as India (UTC+5:30); business zone Riyadh (UTC+3).
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ businessDate: null }));
vi.mock('../../api/client.js', () => ({ Stats: { businessDate: (...a) => h.businessDate(...a) } }));

// "The browser" is India: stub the zone Intl reports for this computer. Never rely on the machine's
// own zone (process.env.TZ is ignored under vmThreads on Linux), so this runs the same everywhere.
const BROWSER = 'Asia/Kolkata';
const realResolved = Intl.DateTimeFormat.prototype.resolvedOptions;
const stubBrowserZone = () => vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
  .mockImplementation(function resolvedOptions() { return { ...realResolved.call(this), timeZone: BROWSER }; });

const {
  formatTime, formatDateTime, formatDate, dayKey, hourIn, csvDateTime,
  loadBusinessZone, resetBusinessZone, browserZone, zoneNote,
} = await import('../format.js');
const { formatWhen, statusOf } = await import('../../pages/Callbacks.jsx');
const { buildCdrCsv, CDR_COLS } = await import('../cdrCsv.js');

const HM = { hour: '2-digit', minute: '2-digit', hour12: false };
const AT = '2026-12-18T07:00:00.000Z';   // 10:00 in Riyadh, 12:30 in India

afterAll(() => { resetBusinessZone(); });
afterEach(() => { vi.restoreAllMocks(); });
beforeEach(() => { stubBrowserZone(); resetBusinessZone(); h.businessDate = vi.fn(async () => ({ business_timezone: 'Asia/Riyadh', business_date: '2026-12-18' })); });

describe('A10 business time zone formatter', () => {
  it('the simulated browser is in India', () => {
    expect(browserZone()).toBe('Asia/Kolkata');
    expect(formatTime(AT, browserZone(), HM)).toBe('12:30');       // what an India browser showed before
  });

  it('Asia/Riyadh from a UTC+5:30 browser gives Riyadh time', async () => {
    const tz = await loadBusinessZone();
    expect(tz).toBe('Asia/Riyadh');
    // Not the browser's time (12:30 in India) and not the machine's (07:00 on a UTC machine).
    expect(formatTime(AT, tz, HM)).toBe('10:00');
    expect(formatTime(AT, tz, HM)).not.toBe(formatTime(AT, browserZone(), HM));
    expect(formatDateTime('2026-12-18T22:30:00Z', tz, { day: '2-digit', month: 'short', ...HM })).toMatch(/19 Dec.*01:30|Dec 19.*01:30/);
    expect(formatDate('2026-12-18T22:30:00Z', tz, { day: 'numeric', month: 'short' })).toMatch(/19 Dec|Dec 19/);
    expect(dayKey('2026-12-18T22:30:00Z', tz)).toBe('2026-12-19');
    expect(hourIn(AT, tz)).toBe(10);
    expect(csvDateTime(AT, tz)).toBe('2026-12-18 10:00:00');
  });

  it('reads the zone once and shares it', async () => {
    await Promise.all([loadBusinessZone(), loadBusinessZone()]);
    await loadBusinessZone();
    expect(h.businessDate).toHaveBeenCalledTimes(1);
  });

  it('falls back to the browser zone, and says so, when the zone cannot be loaded', async () => {
    h.businessDate = vi.fn(async () => { throw new Error('offline'); });
    expect(await loadBusinessZone()).toBeNull();
    expect(zoneNote({ zone: browserZone(), business: false, failed: true })).toMatch(/^Times in Asia\/Kolkata \(this computer's time zone/);
    expect(zoneNote({ zone: 'Asia/Riyadh', business: true, failed: false })).toBe('Times in Asia/Riyadh');
  });

  it('missing or invalid values show "—"', () => {
    expect(formatDateTime(null, 'Asia/Riyadh')).toBe('—');
    expect(formatTime('not a date', 'Asia/Riyadh')).toBe('—');
    expect(csvDateTime(null, 'Asia/Riyadh')).toBe('');
  });
});

describe('A10 Callbacks times in the business zone (existing behaviour kept)', () => {
  it('Today / Yesterday / date follow the business day, not the browser day', () => {
    const now = new Date('2026-12-18T20:00:00Z');          // 23:00 Riyadh, 01:30 next day in India
    expect(formatWhen('2026-12-18T19:00:00Z', now, 'Asia/Riyadh')).toBe('Today 22:00');
    expect(formatWhen('2026-12-17T19:00:00Z', now, 'Asia/Riyadh')).toBe('Yesterday 22:00');
    expect(formatWhen('2026-12-10T07:00:00Z', now, 'Asia/Riyadh')).toMatch(/^(10 Dec|Dec 10) 10:00$/);
    expect(formatWhen(null, now, 'Asia/Riyadh')).toBe('—');
  });
  it('without a zone it still works as before (browser zone)', () => {
    const now = new Date();
    expect(formatWhen(now.toISOString(), now)).toMatch(/^Today \d{2}:\d{2}$/);
    expect(statusOf({ status: 'pending', next_attempt_at: new Date(Date.now() + 60_000).toISOString() }).label).toBe('Waiting');
  });
});

describe('A10 CDR CSV times', () => {
  // Header row exactly as on base 67143008 (owner: keep the old column names; the page states the zone).
  const BASE_HEAD = 'call_uuid,ani,dnis,queue_name,agent,queue_wait_seconds,ring_seconds,talk_seconds,abandoned_seconds,'
    + 'disposition,outcome_code,outcome_name,outcome_notes,start_time,end_time';
  it('with the business zone: same header as before, times in Riyadh time', () => {
    const csv = buildCdrCsv([{ call_uuid: 'a', start_time: AT, end_time: '2026-12-18T07:05:30.000Z' }], [], { tz: 'Asia/Riyadh' });
    const [head, line] = csv.split('\n');
    expect(head).toBe(BASE_HEAD);
    expect(line.endsWith(',2026-12-18 10:00:00,2026-12-18 10:05:30')).toBe(true);
  });
  it('with a zone and call-reason columns the header is still the base one plus the reasons', () => {
    const csv = buildCdrCsv([], [{ key: 'reason', name: 'Reason' }], { tz: 'Asia/Riyadh' });
    expect(csv.split('\n')[0]).toBe(`${BASE_HEAD},Reason`);
  });
  it('without a zone the file is unchanged', () => {
    const [head, line] = buildCdrCsv([{ start_time: AT }]).split('\n');
    expect(head).toBe(BASE_HEAD);
    expect(head).toBe(CDR_COLS.join(','));
    expect(line).toContain(AT);                                    // raw value kept
  });
});
