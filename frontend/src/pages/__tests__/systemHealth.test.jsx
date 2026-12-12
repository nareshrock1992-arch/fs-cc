/**
 * OPS-10 — System health page: banner wording, server card, grouped rows with the
 * fix text, the "not connected" state, and the load error.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const apiGet = vi.hoisted(() => vi.fn());
vi.mock('../../api/client.js', () => ({ SystemHealthApi: { get: apiGet } }));
import SystemHealth, { bannerText, uptimeText } from '../SystemHealth.jsx';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const GB = 1024 ** 3;
const DATA = {
  checkedAt: '2026-12-12T10:42:00.000Z',
  server: { hostname: 'ubuntu-fs', uptimeSec: 6 * 86400, cores: 8, cpuPercent: 23, load: [1.1, 0.9, 0.8],
    memory: { total: 16 * GB, used: 9.8 * GB },
    disks: [{ label: 'System', path: '/', total: 100 * GB, free: 64 * GB }, { label: 'Recordings', path: '/rec', sameAs: 'System' }],
    network: { inMbps: 1.2, outMbps: 1.4 } },
  freeswitch: { connected: true, version: '1.10.12', uptimeSec: 6 * 86400, calls: 14, peak: 31, maxCalls: 1000, callsPerSec: 0, idleCpu: 97 },
  checks: [
    { id: 'fs-running', group: 'calls', title: 'Phone system (FreeSWITCH)', status: 'ok', text: 'FreeSWITCH 1.10.12, up 6 days.' },
    { id: 'agent-phones', group: 'calls', title: 'Agent browser phones', status: 'warn', badge: '2 signed in · 1 phones ready', text: 'Ravi K: signed in, but the browser phone is not connected, so calls cannot ring.', fix: 'Ask them to refresh the agent desktop.' },
    { id: 'svc-cc', group: 'services', title: 'Contact center server', status: 'ok', text: 'Running.' },
    { id: 'svc-enrs', group: 'services', title: 'Emergency notification server', status: 'off', text: 'Not checked from here (no address set).' },
    { id: 'db', group: 'data', title: 'Database', status: 'ok', text: '43 database updates applied.' },
    { id: 'defaults', group: 'setup', title: 'Passwords are not factory defaults', status: 'ok', text: 'Set.' },
  ],
  summary: { ok: 4, warn: 1, bad: 0, off: 1 },
};

let root, el;
async function render(load) {
  el = document.createElement('div'); document.body.appendChild(el);
  await act(async () => { root = createRoot(el); root.render(createElement(SystemHealth, { load })); });
  await act(async () => {});
  return el.textContent;
}
afterEach(() => { act(() => root?.unmount()); el?.remove(); });

describe('System health page', () => {
  it('shows the banner, the server card, grouped rows and fix text', async () => {
    const t = await render(async () => DATA);
    expect(t).toContain('1 thing needs attention');
    expect(t).toContain('Calls are working. Nothing is down.');
    expect(t).toContain('Processor (8 cores)');
    expect(t).toContain('9.8 GB of 16 GB');
    expect(t).toContain('same disk as System');
    expect(t).toContain('In 1.2 · Out 1.4 Mbit/s');
    expect(t).toContain('14 calls');
    expect(t).toContain('Limit 1000 · peak 31');
    expect(t).toContain('1 of 1 running');            // "off" services are not counted
    for (const g of ['Calls and phones', 'Services', 'Data and storage', 'Setup checks']) expect(t).toContain(g);
    expect(t).toContain('2 signed in · 1 phones ready');
    expect(t).toContain('Ask them to refresh the agent desktop.');
    expect(t).toContain('read-only, changes nothing');
  });
  it('FreeSWITCH not connected shows red "Not connected"', async () => {
    const t = await render(async () => ({ ...DATA, freeswitch: { connected: false } }));
    expect(t).toContain('Not connected');
  });
  it('a load error is shown in plain words, not a blank page', async () => {
    const t = await render(async () => { throw new Error('Network Error'); });
    expect(t).toContain('Could not load system health: Network Error');
  });
  it('"Check again" asks for a fresh run', async () => {
    const load = vi.fn(async () => DATA);
    await render(load);
    const btn = [...el.querySelectorAll('button')].find((b) => b.textContent.includes('Check again'));
    await act(async () => { btn.click(); });
    expect(load).toHaveBeenLastCalledWith(true);
  });
});

describe('default loader', () => {
  it('asks the server once on open, not in a loop', async () => {
    apiGet.mockReset(); apiGet.mockResolvedValue(DATA);
    el = document.createElement('div'); document.body.appendChild(el);
    await act(async () => { root = createRoot(el); root.render(createElement(SystemHealth)); });
    for (let i = 0; i < 5; i++) await act(async () => {});
    expect(apiGet).toHaveBeenCalledTimes(1);
    expect(el.textContent).toContain('1 thing needs attention');
  });
});

describe('wording helpers', () => {
  it('banner', () => {
    expect(bannerText({ bad: 0, warn: 0 }).title).toBe('Everything looks fine');
    expect(bannerText({ bad: 0, warn: 2 }).title).toBe('2 things need attention');
    const b = bannerText({ bad: 1, warn: 1 }, [{ id: 'fs-running', status: 'bad' }]);
    expect(b).toMatchObject({ tone: 'bad', title: '1 problem and 1 warning' });
    expect(b.sub).toMatch(/Calls may not be working/);
  });
  it('uptime', () => {
    expect(uptimeText(6 * 86400 + 7200)).toBe('6 days 2 h');
    expect(uptimeText(3700)).toBe('1 h 1 min');
  });
});
