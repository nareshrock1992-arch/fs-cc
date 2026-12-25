/**
 * M5 call recording (admin portal): play button in Call History, ticket per open, one player,
 * download for admins only, "Has recording" filter, settings validation, supervisor queues,
 * and the queue form's Recording section.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router-dom';

const m = vi.hoisted(() => ({
  role: 'admin', permissions: [],
  callHistory: vi.fn(), agents: vi.fn(), ticket: vi.fn(), hold: vi.fn(),
  settingsGet: vi.fn(), settingsSave: vi.fn(),
  users: vi.fn(), userQueues: vi.fn(), setUserQueues: vi.fn(), userUpdate: vi.fn(), queues: vi.fn(),
}));
vi.mock('../../api/client.js', () => ({
  Reports: { callHistory: m.callHistory },
  Agents: { list: m.agents },
  Recordings: { ticket: m.ticket, setHold: m.hold },
  RecordingSettings: { get: m.settingsGet, save: m.settingsSave },
  Users: { list: m.users, queues: m.userQueues, setQueues: m.setUserQueues, update: m.userUpdate,
    setMonitorExtension: vi.fn(), create: vi.fn(), remove: vi.fn(), resetPassword: vi.fn(), updatePermissions: vi.fn() },
  Queues: { list: m.queues },
}));
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: { id: 1, role: m.role, username: m.role, permissions: m.permissions } }) }));

const { default: CallHistoryReport } = await import('../reports/CallHistoryReport.jsx');
const { default: CallRecording, cleanupText, NOTICE_ON_MOVE_LABEL, storageText } = await import('../CallRecording.jsx');
const { default: UserManagement } = await import('../UserManagement.jsx');
const { browser, stopAudio } = await import('../../components/reports/RecordingPlayer.jsx');
const { default: QueueRecordingFields, recordingFromQueue, recordingPayload, recordingError, RECORDING_DEFAULTS } =
  await import('../../components/queues/QueueRecordingFields.jsx');
const { apiPathToUrl, keepDaysError, sizeText, clock } = await import('../../lib/recording.js');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const click = async (el) => { await act(async () => { el.click(); }); await flush(); };
const byLabel = (l) => document.querySelector(`[aria-label="${l}"]`);
const byLabelStart = (l) => [...document.querySelectorAll('[aria-label]')].filter((e) => e.getAttribute('aria-label').startsWith(l));
const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
const setValue = (el, v) => act(async () => {
  const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, v);
  el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
});
async function render(Comp, props = {}) {
  // MemoryRouter: Call History links to the quality pages (QM1).
  await act(async () => root.render(createElement(MemoryRouter, null, createElement(Comp, props))));
  await flush();
}

const ROWS = [
  { call_uuid: 'u-1', direction: 'inbound', ani: '1001', queue_name: 'support@default', agent_id: '1000', start_time: '2026-12-12T10:41:00Z', talk_seconds: 252,
    recording: { id: 1, durationSec: 252, sizeBytes: 2_000_000, legalHold: false, deleted: false } },
  { call_uuid: 'u-2', direction: 'inbound', ani: '1002', queue_name: 'support@default', agent_id: '1000', start_time: '2026-12-12T10:33:00Z', talk_seconds: 125,
    recording: { id: 2, durationSec: 125, sizeBytes: 1_000_000, legalHold: true, deleted: false } },
  { call_uuid: 'u-3', direction: 'inbound', ani: '1003', queue_name: 'sales@default', start_time: '2026-12-12T10:20:00Z',
    recording: { id: 3, durationSec: 100, sizeBytes: 1, legalHold: false, deleted: true } },
  { call_uuid: 'u-4', direction: 'inbound', ani: '1004', queue_name: 'sales@default', start_time: '2026-12-12T10:12:00Z', recording: null },
];

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  for (const [k, f] of Object.entries(m)) if (typeof f === 'function') f.mockReset?.();
  m.role = 'admin'; m.permissions = [];
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
  m.agents.mockResolvedValue([]);
  m.callHistory.mockResolvedValue({ data: ROWS, total: ROWS.length });
  m.ticket.mockImplementation(async (uuid, dl) => ({ url: `/api/recordings/${uuid}/${dl ? 'download' : 'stream'}?t=tk${m.ticket.mock.calls.length}` }));
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(() => Promise.resolve());
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; vi.restoreAllMocks(); });

describe('Call History — recordings', () => {
  it('shows a play button only for a recording that exists; "—" with a reason otherwise', async () => {
    await render(CallHistoryReport);
    const plays = byLabelStart('Play recording');
    expect(plays.map((b) => b.dataset.play)).toEqual(['u-1', 'u-2']);
    expect(document.body.textContent).toContain('Deleted: older than the keep period.');
    expect(document.body.textContent).toContain('No recording: the queue does not record');
  });

  it('fetches a fresh ticket on each open, one player at a time', async () => {
    await render(CallHistoryReport);
    await click(byLabelStart('Play recording')[0]);
    expect(m.ticket).toHaveBeenCalledWith('u-1');
    expect(document.querySelectorAll('[aria-label="Recording player"]').length).toBe(1);
    expect(document.querySelector('audio').getAttribute('src')).toBe('/api/recordings/u-1/stream?t=tk1');
    expect(document.body.textContent).toContain('Your listening is recorded in the Activity Log.');
    // Open another row: the first closes.
    await click(byLabelStart('Play recording')[0]);   // u-2 (u-1 now shows "Close recording")
    expect(m.ticket).toHaveBeenLastCalledWith('u-2');
    expect(document.querySelectorAll('[aria-label="Recording player"]').length).toBe(1);
    // Close and open u-2 again → a new ticket.
    await click(byLabelStart('Close recording')[0]);
    expect(document.querySelector('[aria-label="Recording player"]')).toBeNull();
    await click(byLabelStart('Play recording')[1]);
    expect(m.ticket).toHaveBeenCalledTimes(3);
  });

  it('speed buttons and the seek bar are labelled', async () => {
    await render(CallHistoryReport);
    await click(byLabelStart('Play recording')[0]);
    expect(byLabel('Position in the recording')).not.toBeNull();
    await click(button('1.5×'));
    expect(button('1.5×').getAttribute('aria-pressed')).toBe('true');
    expect(document.querySelector('audio').playbackRate).toBe(1.5);
  });

  it('download: admins only, via a download ticket', async () => {
    const go = vi.spyOn(browser, 'download').mockImplementation(() => {});
    await render(CallHistoryReport);
    await click(byLabelStart('Play recording')[0]);
    await click(button('Download'));
    expect(m.ticket).toHaveBeenLastCalledWith('u-1', true);
    expect(go).toHaveBeenCalledWith('/api/recordings/u-1/download?t=tk2');
    // Legal hold switch for admins
    m.hold.mockResolvedValue({});
    await click(document.querySelector('[role="switch"][aria-label="Legal hold"]'));
    expect(m.hold).toHaveBeenCalledWith('u-1', true);
    expect(document.querySelector('[role="switch"][aria-label="Legal hold"]').getAttribute('aria-checked')).toBe('true');
  });

  it('download uses a temporary <a download> link, the page does not navigate', () => {
    const clicks = [];
    const spy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function c() {
      clicks.push({ href: this.getAttribute('href'), download: this.hasAttribute('download'), attached: document.body.contains(this) });
    });
    browser.download('/api/recordings/u-1/download?t=tk9');
    expect(clicks).toEqual([{ href: '/api/recordings/u-1/download?t=tk9', download: true, attached: true }]);
    expect(document.querySelector('a[download]')).toBeNull();               // removed again
    spy.mockRestore();
  });

  it('closing the player stops the audio fully (pause, src removed, load)', async () => {
    await render(CallHistoryReport);
    await click(byLabelStart('Play recording')[0]);
    const a = document.querySelector('audio');
    expect(a.getAttribute('src')).toContain('/stream?t=');
    const load = vi.spyOn(a, 'load').mockImplementation(() => {});
    const pause = HTMLMediaElement.prototype.pause;
    pause.mockClear?.();
    await click(byLabel('Close player'));
    expect(document.querySelector('audio')).toBeNull();
    expect(pause).toHaveBeenCalled();
    expect(a.hasAttribute('src')).toBe(false);
    expect(load).toHaveBeenCalledTimes(1);
    const b = { pause: vi.fn(), removeAttribute: vi.fn(), load: vi.fn() };
    stopAudio(b); stopAudio(null);
    expect(b.removeAttribute).toHaveBeenCalledWith('src');
  });

  it('supervisor: no Download, no legal hold', async () => {
    m.role = 'supervisor';
    await render(CallHistoryReport);
    await click(byLabelStart('Play recording')[0]);
    expect(button('Download')).toBeUndefined();
    expect(document.querySelector('[aria-label="Legal hold"]')).toBeNull();
    expect(document.body.textContent).toContain('Download is for admins only.');
  });

  it('404 on the ticket → "This recording is no longer available."', async () => {
    m.ticket.mockRejectedValue({ response: { status: 404 } });
    await render(CallHistoryReport);
    await click(byLabelStart('Play recording')[0]);
    expect(document.body.textContent).toContain('This recording is no longer available.');
    expect(document.querySelector('audio')).toBeNull();
  });

  it('"Has recording" filter sends hasRecording=1', async () => {
    await render(CallHistoryReport);
    expect(m.callHistory.mock.calls[0][0].hasRecording).toBeUndefined();
    await click(button('Has recording'));
    expect(m.callHistory).toHaveBeenLastCalledWith(expect.objectContaining({ hasRecording: 1, page: 1 }));
  });
});

describe('Call recording settings page', () => {
  const DATA = { keepDays: 90, keepForever: false, queuesRecording: ['Support', 'Billing'], count: 1284, bytes: 6.2 * 1024 ** 3,
    lastCleanup: { at: '2026-12-12T02:00:00Z', deleted: 37, bytes: 40 * 1024 ** 2 }, folderReadable: true };

  it('shows the facts', async () => {
    m.settingsGet.mockResolvedValue(DATA);
    await render(CallRecording);
    const t = document.body.textContent;
    expect(t).toContain('Support'); expect(t).toContain('Billing');
    expect(t).toContain('1,284 calls · 6.2 GB');
    expect(t).toContain('37 recordings deleted');
    expect(t).not.toContain('cannot read the recordings folder');
  });

  it('checks 1–3650 days before saving, then saves', async () => {
    m.settingsGet.mockResolvedValue(DATA);
    m.settingsSave.mockResolvedValue({ keepDays: 30, keepForever: false });
    await render(CallRecording);
    const days = document.querySelector('input[type="number"]');
    for (const bad of ['0', '3651', '']) {
      await setValue(days, bad);
      await click(button('Save'));
      expect(document.body.textContent).toContain('Keep recordings for 1 to 3650 days');
    }
    expect(m.settingsSave).not.toHaveBeenCalled();
    await setValue(days, '30');
    await click(button('Save'));
    expect(m.settingsSave).toHaveBeenCalledWith({ keepDays: 30, keepForever: false, noticeOnMove: true });
    expect(document.body.textContent).toContain('Saved.');
  });

  it('keep forever skips the day check; unreadable folder warns', async () => {
    m.settingsGet.mockResolvedValue({ ...DATA, keepDays: 5000, folderReadable: false, lastCleanup: null, queuesRecording: [] });
    m.settingsSave.mockResolvedValue({});
    await render(CallRecording);
    expect(document.body.textContent).toContain('The portal cannot read the recordings folder');
    expect(document.body.textContent).toContain('— not run yet');
    await click(document.querySelector('[role="switch"][aria-label="Keep forever"]'));
    await click(button('Save'));
    expect(m.settingsSave).toHaveBeenCalledWith({ keepDays: 5000, keepForever: true, noticeOnMove: true });
  });

  it('notice for moved callers: on by default, saved with the other settings; server time zone shown', async () => {
    m.settingsGet.mockResolvedValue({ ...DATA, noticeOnMove: true, serverTimeZone: 'UTC' });
    m.settingsSave.mockResolvedValue({ noticeOnMove: false });
    await render(CallRecording);
    expect(document.body.textContent).toContain('02:00 server time (UTC)');
    const sw = document.querySelector(`[role="switch"][aria-label="${NOTICE_ON_MOVE_LABEL}"]`);
    expect(NOTICE_ON_MOVE_LABEL).toBe('Also play the notice when a caller is moved here from another queue (closed hours or nobody answered)');
    expect(sw.getAttribute('aria-checked')).toBe('true');
    await click(sw);
    expect(sw.getAttribute('aria-checked')).toBe('false');
    await click(button('Save'));
    expect(m.settingsSave).toHaveBeenCalledWith({ keepDays: 90, keepForever: false, noticeOnMove: false });
    expect(document.body.textContent).toContain('Saved.');
  });

  it('notice for moved callers: an older server without the field counts as on; off is shown off', async () => {
    m.settingsGet.mockResolvedValue(DATA);
    await render(CallRecording);
    expect(document.querySelector(`[role="switch"][aria-label="${NOTICE_ON_MOVE_LABEL}"]`).getAttribute('aria-checked')).toBe('true');
    act(() => root.unmount()); root = createRoot(host);
    m.settingsGet.mockResolvedValue({ ...DATA, noticeOnMove: false });
    await render(CallRecording);
    expect(document.querySelector(`[role="switch"][aria-label="${NOTICE_ON_MOVE_LABEL}"]`).getAttribute('aria-checked')).toBe('false');
  });

  const storedOn = () => [...document.querySelectorAll('dt')].find((e) => e.textContent === 'Stored on')?.nextElementSibling?.textContent ?? null;

  it('CN-8: shows "Stored on: this server\'s disk (local)"; hidden for an older server without the field', async () => {
    m.settingsGet.mockResolvedValue({ ...DATA, storage: { name: 'local', configured: true, location: "this server's disk" } });
    await render(CallRecording);
    expect(storedOn()).toBe("this server's disk (local)");
    expect(document.body.textContent).not.toContain('Recording storage is not set up');
    act(() => root.unmount()); root = createRoot(host);
    m.settingsGet.mockResolvedValue(DATA);
    await render(CallRecording);
    expect(storedOn()).toBeNull();
  });

  it('CN-8: unknown storage shows one plain warning instead of the folder warning', async () => {
    m.settingsGet.mockResolvedValue({ ...DATA, folderReadable: false,
      storage: { name: 'ftp', configured: false, location: 'not set up ("ftp" is not a known storage)' } });
    await render(CallRecording);
    const t = document.body.textContent;
    expect(t).toContain('Recording storage is not set up');
    expect(t).toContain('Calls are not affected');
    expect(t).not.toContain('The portal cannot read the recordings folder');
    expect(storedOn()).toBe('not set up ("ftp" is not a known storage)');
  });

  it('CN-8: storageText words', () => {
    expect(storageText(null)).toBeNull();
    expect(storageText({ name: 'local', configured: true, location: "this server's disk" })).toBe("this server's disk (local)");
    expect(storageText({ name: 'local', configured: false, location: "this server's disk" })).toBe("this server's disk (local)");
    expect(storageText({ name: 's3', configured: false, location: 's3 (planned, not available yet)' })).toBe('s3 (planned, not available yet)');
  });

  it('load error is shown plainly', async () => {
    m.settingsGet.mockRejectedValue(new Error('x'));
    await render(CallRecording);
    expect(document.body.textContent).toContain('The recording settings could not be loaded.');
  });
});

describe('User Management — queues this supervisor manages', () => {
  it('loads, adds a queue and saves the list', async () => {
    m.users.mockResolvedValue([{ id: 7, username: 'priya', role: 'supervisor', created_at: '2026-01-01T00:00:00Z' }]);
    m.userQueues.mockResolvedValue({ queueIds: [1] });
    m.queues.mockResolvedValue([{ id: 1, name: 'support@default', display_name: 'Support' }, { id: 2, name: 'billing@default', display_name: 'Billing' }]);
    m.setUserQueues.mockResolvedValue({ queueIds: [1, 2] });
    await render(UserManagement);
    await click(document.querySelector('button[title="Edit"]'));
    expect(m.userQueues).toHaveBeenCalledWith(7);
    expect(document.body.textContent).toContain('Queues this supervisor manages');
    expect(document.body.textContent).toContain('They can listen to recordings of these queues only.');
    expect(byLabel('Remove Support')).not.toBeNull();
    await setValue(byLabel('Add queue'), '2');
    expect(byLabel('Remove Billing')).not.toBeNull();
    await click(button('Save Changes'));
    expect(m.setUserQueues).toHaveBeenCalledWith(7, [1, 2]);
    expect(m.userUpdate).not.toHaveBeenCalled();
  });

  it('unchanged list is not sent; admins get no queue block', async () => {
    m.users.mockResolvedValue([{ id: 7, username: 'priya', role: 'supervisor', created_at: '2026-01-01T00:00:00Z' },
      { id: 8, username: 'boss', role: 'admin', created_at: '2026-01-01T00:00:00Z' }]);
    m.userQueues.mockResolvedValue({ queueIds: [] });
    m.queues.mockResolvedValue([]);
    await render(UserManagement);
    await click(document.querySelectorAll('button[title="Edit"]')[0]);
    await click(button('Save Changes'));
    expect(m.setUserQueues).not.toHaveBeenCalled();
    await click(document.querySelectorAll('button[title="Edit"]')[1]);
    expect(document.body.textContent).not.toContain('Queues this supervisor manages');
    expect(m.userQueues).toHaveBeenCalledTimes(1);
  });
});

describe('Queue form — Recording section', () => {
  function Harness({ initial, tts = true }) {
    const [v, setV] = useState(initial);
    globalThis.__last = v;
    return createElement(QueueRecordingFields, { value: v, onChange: (p) => setV((f) => ({ ...f, ...p })), ttsAvailable: tts, selfName: 'support@default' });
  }

  it('switch on with a manual "Record calls to" shows that the switch replaces it', async () => {
    await render(Harness, { initial: { ...RECORDING_DEFAULTS, recordTemplate: '/rec/${uuid}.wav' } });
    expect(byLabel('Replaces Record calls to')).toBeNull();
    await click(document.querySelector('[role="switch"]'));
    expect(globalThis.__last.recordingEnabled).toBe(true);
    expect(byLabel('Replaces Record calls to').textContent).toContain('the switch replaces it');
    expect(document.body.textContent).toContain('You are responsible for following local law.');
  });

  it('notice options stay hidden until recording is on; dialplan line uses the typed queue name', async () => {
    function Named({ name }) {
      const [v, setV] = useState({ ...RECORDING_DEFAULTS, recordingEnabled: true, recordingNoticeFile: 'n.wav', name });
      return createElement(QueueRecordingFields, { value: v, onChange: (p) => setV((f) => ({ ...f, ...p })), ttsAvailable: true });
    }
    await render(Named, { name: 'billing@default' });
    expect(document.body.textContent).toContain('cc_consent.lua billing@default');
    act(() => root.unmount()); root = createRoot(host);
    await render(Named, { name: '  ' });
    expect(document.body.textContent).toContain('cc_consent.lua your-queue@default');
    act(() => root.unmount()); root = createRoot(host);
    await render(Harness, { initial: { ...RECORDING_DEFAULTS } });
    expect(document.body.textContent).not.toContain('Tell callers before they wait');
    expect(document.querySelectorAll('[aria-pressed]').length).toBe(0);
    await click(document.querySelector('[role="switch"]'));
    expect(document.body.textContent).toContain('Tell callers before they wait');
    expect(document.querySelectorAll('[role="radio"]').length).toBe(0);
  });

  it('message picker: typed text, sound file, none; Piper missing disables typed text', async () => {
    await render(Harness, { initial: { ...RECORDING_DEFAULTS, recordingEnabled: true } });
    const radio = (l) => [...document.querySelectorAll('button[aria-pressed]')].find((b) => b.textContent === l);
    expect(radio('No message').getAttribute('aria-pressed')).toBe('true');
    await click(radio('Typed text'));
    await setValue(byLabel('Message callers hear before they wait'), 'This call may be recorded.');
    expect(globalThis.__last.recordingNoticeText).toBe('This call may be recorded.');
    expect(document.body.textContent).toContain('cc_consent.lua support@default');
    await click(radio('Sound file'));
    expect(globalThis.__last).toMatchObject({ recordingNoticeText: null, recordingNoticeFile: '' });
    act(() => root.unmount()); root = createRoot(host);
    await render(Harness, { initial: { ...RECORDING_DEFAULTS, recordingEnabled: true }, tts: false });
    expect(radio('Typed text').disabled).toBe(true);
    expect(document.body.textContent).toContain('Typed text needs the Piper service');
  });

  it('helpers: from the API row, payload and checks', () => {
    expect(recordingFromQueue({})).toEqual(RECORDING_DEFAULTS);
    expect(recordingFromQueue({ recording_enabled: true, recording_notice_text: 'Hi', recording_notice_file: 'a.wav' }))
      .toEqual({ recordingEnabled: true, recordingNoticeText: 'Hi', recordingNoticeFile: null });
    expect(recordingPayload({ recordingEnabled: true, recordingNoticeText: '  ', recordingNoticeFile: ' n.wav ' }))
      .toEqual({ recordingEnabled: true, recordingNoticeText: null, recordingNoticeFile: 'n.wav' });
    expect(recordingError({ ...RECORDING_DEFAULTS })).toBeNull();
    expect(recordingError({ ...RECORDING_DEFAULTS, recordingEnabled: true, recordingNoticeText: '' })).toMatch(/type the message/);
    expect(recordingError({ ...RECORDING_DEFAULTS, recordingNoticeText: '' })).toBeNull();          // recording off: hidden, may stay empty
    expect(recordingError({ ...RECORDING_DEFAULTS, recordingEnabled: true, recordingNoticeFile: '' })).toMatch(/sound file name/);
    expect(recordingError({ ...RECORDING_DEFAULTS, recordingNoticeFile: 'bad name.mp3' })).toMatch(/\.wav file name/);
    expect(recordingError({ ...RECORDING_DEFAULTS, recordingNoticeText: 'x'.repeat(301) })).toMatch(/300/);
  });
});

describe('recording helpers', () => {
  it('ticket URLs follow the portal API prefix', () => {
    expect(apiPathToUrl('/api/recordings/u/stream?t=1', '/api')).toBe('/api/recordings/u/stream?t=1');
    expect(apiPathToUrl('/api/recordings/u/stream?t=1', '/cc/api')).toBe('/cc/api/recordings/u/stream?t=1');
    expect(apiPathToUrl('/cc/api/recordings/u/stream?t=1', '/cc/api')).toBe('/cc/api/recordings/u/stream?t=1');
    expect(apiPathToUrl('recordings/u/stream', '/cc/api')).toBe('/cc/api/recordings/u/stream');
    expect(apiPathToUrl('https://x.example/r', '/cc/api')).toBe('https://x.example/r');
  });
  it('keep days, sizes and clock', () => {
    expect(keepDaysError({ keepDays: 1, keepForever: false })).toBeNull();
    expect(keepDaysError({ keepDays: 3650, keepForever: false })).toBeNull();
    expect(keepDaysError({ keepDays: 3651, keepForever: false })).toMatch(/1 to 3650/);
    expect(keepDaysError({ keepDays: 1.5, keepForever: false })).toMatch(/1 to 3650/);
    expect(keepDaysError({ keepDays: '', keepForever: true })).toBeNull();
    expect(sizeText(6.2 * 1024 ** 3)).toBe('6.2 GB');
    expect(clock(252)).toBe('4:12');
    expect(cleanupText({ at: '2026-12-12T02:00:00Z', deleted: 0 })).toContain('nothing to delete');
  });
});

describe('F-1b D1 — Call History search wording follows view_caller_id', () => {
  it('admin and view_caller_id: number search; without it: dialled number or call ID', async () => {
    const box = () => document.querySelector('input[aria-label^="Search"]');
    await render(CallHistoryReport);
    expect(box().getAttribute('placeholder')).toBe('Search number…');
    act(() => root.unmount()); host.remove();
    m.role = 'supervisor'; m.permissions = ['view_reports'];
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
    await render(CallHistoryReport);
    expect(box().getAttribute('placeholder')).toBe('Number or call ID…');
    act(() => root.unmount()); host.remove();
    m.permissions = ['view_reports', 'view_caller_id'];
    host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host);
    await render(CallHistoryReport);
    expect(box().getAttribute('placeholder')).toBe('Search number…');
    m.role = 'admin'; m.permissions = [];
  });
});
