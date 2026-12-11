/**
 * Queues page — "Apply to FreeSWITCH" (admin only): calls POST /queues/export-xml and
 * shows the result in plain words, with the note that the file is rewritten from the portal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const m = vi.hoisted(() => ({ role: 'admin', queues: vi.fn(), drift: vi.fn(), exportXml: vi.fn() }));
vi.mock('../../api/client.js', () => ({
  Queues: {
    list: m.queues, drift: m.drift, exportXml: m.exportXml, update: vi.fn(), create: vi.fn(), get: vi.fn(), remove: vi.fn(),
    addTier: vi.fn(), setTier: vi.fn(), removeTier: vi.fn(), callbackSettings: vi.fn(), saveCallbackSettings: vi.fn(),
    hours: vi.fn(), saveHours: vi.fn(),
  },
  Schedules: { list: vi.fn(async () => []) },
  Agents: { list: vi.fn(async () => []) },
}));
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: { role: m.role, username: m.role } }) }));

const { default: Queues } = await import('../Queues.jsx');
const { summarizeExport } = await import('../../components/queues/ApplyQueuesToFreeswitch.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 4; i++) await Promise.resolve(); });
const buttonByText = (t) => [...document.querySelectorAll('button')].find((b) => b.textContent.includes(t));
const result = () => document.querySelector('[aria-label="Apply to FreeSWITCH result"]');

async function render(role) {
  m.role = role;
  await act(async () => root.render(createElement(Queues)));
  await flush();
}
async function apply() {
  await act(async () => { buttonByText('Apply to FreeSWITCH').click(); });
  await flush();
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  m.queues.mockReset().mockResolvedValue([]); m.drift.mockReset().mockResolvedValue({ drift: [] }); m.exportXml.mockReset();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); document.body.innerHTML = ''; vi.restoreAllMocks(); });

describe('Apply to FreeSWITCH button', () => {
  it('is not shown to a supervisor', async () => {
    await render('supervisor');
    expect(buttonByText('Apply to FreeSWITCH')).toBeUndefined();
  });

  it('admin: calls export-xml once, shows what started, the note, and refreshes the page', async () => {
    m.exportXml.mockResolvedValue({ written: true, file: 'callcenter.conf.xml', backupFile: 'callcenter.conf.xml.bak-1',
      kept: { queues: ['support@default'], agents: [] }, reloaded: true, reloadError: null,
      live: [{ name: 'sales@default', action: 'load', ok: true, message: null }] });
    await render('admin');
    const listCalls = m.queues.mock.calls.length;
    await apply();
    expect(m.exportXml).toHaveBeenCalledTimes(1);
    expect(result().textContent).toContain('Queues applied to FreeSWITCH');
    expect(result().textContent).toContain('Started: sales@default');
    expect(result().textContent).toContain('Kept 1 queue set up outside the portal');
    expect(result().textContent).toContain('from the queue list in this portal');
    expect(m.queues.mock.calls.length).toBeGreaterThan(listCalls);
  });

  it('admin: permission problem is shown in plain words', async () => {
    m.exportXml.mockResolvedValue({ written: false,
      reason: 'Permission denied writing callcenter.conf.xml. The portal needs write access to the FreeSWITCH config folder.' });
    await render('admin');
    await apply();
    expect(result().getAttribute('role')).toBe('alert');
    expect(result().textContent).toContain('Queues were not applied');
    expect(result().textContent).toContain('Permission denied writing callcenter.conf.xml');
  });

  it('cancelling the confirmation sends nothing', async () => {
    window.confirm.mockReturnValue(false);
    await render('admin');
    await apply();
    expect(m.exportXml).not.toHaveBeenCalled();
    expect(result()).toBeNull();
  });

  it('a server error shows its message', async () => {
    m.exportXml.mockRejectedValue({ response: { status: 500, data: { error: 'Internal server error' } } });
    await render('admin');
    await apply();
    expect(result().textContent).toContain('Internal server error');
  });
});

describe('summarizeExport', () => {
  it('FreeSWITCH offline: file saved, not updated', () => {
    const s = summarizeExport({ written: true, reloaded: false, reloadError: 'File saved, but FreeSWITCH is not connected (x).', live: [] });
    expect(s.tone).toBe('warn');
    expect(s.title).toBe('File saved, but FreeSWITCH was not updated');
  });
  it('busy queue is "not changed yet", a refused load is a failure', () => {
    const s = summarizeExport({ written: true, reloaded: true, live: [
      { name: 'a@d', action: 'reload-skipped', ok: false, message: '2 caller(s) in the queue; export again when it is empty.' },
      { name: 'b@d', action: 'load', ok: false, message: '-ERR Invalid Queue not found!' },
      { name: 'c@d', action: 'unchanged', ok: true },
    ] });
    expect(s.tone).toBe('error');
    expect(s.lines).toEqual([
      '1 queue already running, unchanged',
      'Not changed yet: a@d — 2 caller(s) in the queue; export again when it is empty.',
      'Failed: b@d — -ERR Invalid Queue not found!',
    ]);
  });
  it('only busy queues → warn; nothing to do → ok', () => {
    expect(summarizeExport({ written: true, reloaded: true, live: [{ name: 'a', action: 'unload-skipped', ok: false }] }).tone).toBe('warn');
    expect(summarizeExport({ written: true, reloaded: true, live: [] })).toMatchObject({ tone: 'ok', lines: ['Nothing to change.'] });
  });
});
