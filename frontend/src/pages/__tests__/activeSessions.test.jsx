/**
 * 0d PR 2b — Security → Active sessions: rows, own row has no End button, "On a call" warning,
 * end one / end all, the ended tab text, load error; Activity Log sentences for the session events.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
vi.mock('../../api/client.js', () => ({ Sessions: {} }));
const authUser = vi.hoisted(() => ({ user: { id: 1, username: 'admin', role: 'admin' } }));
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => authUser }));
import ActiveSessions, { ago, endedText, deviceText } from '../ActiveSessions.jsx';
import { describeActivity } from '../../lib/activityText.js';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
const NOW = new Date().toISOString();
const row = (over) => ({
  sid: 's1', kind: 'staff', app: 'portal', person: { kind: 'staff', id: 1, name: 'admin', role: 'admin' },
  device: { browser: 'Chrome', os: 'Windows' }, ip: '192.168.1.20', signedInAt: NOW, lastActiveAt: NOW,
  status: 'open', endedAt: null, onCall: false, current: false, ...over,
});
const OPEN = [
  row({ current: true }),
  row({ sid: 's2', kind: 'agent', app: 'desk', person: { kind: 'agent', id: 'wednesday@default', name: 'Wednesday', role: 'agent' }, onCall: true }),
  row({ sid: 's3', kind: 'agent', app: 'desk', person: { kind: 'agent', id: 'wednesday@default', name: 'Wednesday', role: 'agent' }, device: { browser: 'Edge', os: 'Windows' } }),
];

let root, el;
async function render(api) {
  el = document.createElement('div'); document.body.appendChild(el);
  await act(async () => { root = createRoot(el); root.render(createElement(ActiveSessions, { api })); });
  await act(async () => {});
  return el;
}
const click = async (node) => act(async () => { node.dispatchEvent(new MouseEvent('click', { bubbles: true })); });
const btn = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === text);
afterEach(() => { act(() => root?.unmount()); el?.remove(); });

describe('Active sessions page', () => {
  it('lists sessions; own row says "Use Sign out"; agent on a call has the badge', async () => {
    const api = { list: vi.fn(async () => ({ sessions: OPEN })) };
    const t = (await render(api)).textContent;
    expect(api.list).toHaveBeenCalledWith({ status: 'open', kind: undefined, person: undefined });
    expect(t).toContain('This session');
    expect(t).toContain('Use Sign out');
    expect(t).toContain('On a call');
    expect(t).toContain('Chrome on Windows');
    expect(t).toContain('Agent · wednesday@default');
    expect([...el.querySelectorAll('button')].filter((b) => b.textContent === 'End session')).toHaveLength(2);
  });

  it('End session on an agent on a call: warning text, reason sent, list reloaded', async () => {
    const api = { list: vi.fn(async () => ({ sessions: OPEN })), end: vi.fn(async () => ({ ok: true, ended: 1 })) };
    await render(api);
    await click(el.querySelector('button[aria-label^="End Wednesday"]'));
    expect(document.body.textContent).toContain("End Wednesday's desk session?");
    expect(document.body.textContent).toContain('Wednesday is on a call. A connected call continues');
    expect(document.body.textContent).toContain("End all of Wednesday's sessions (2)");
    const input = document.getElementById('sess-reason');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'lost laptop');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const confirm = [...document.querySelectorAll('button')].filter((b) => b.textContent === 'End session').pop();
    await click(confirm);
    expect(api.end).toHaveBeenCalledWith('s2', 'lost laptop');
    expect(api.list).toHaveBeenCalledTimes(2);
    expect(el.textContent).toContain('Wednesday: 1 session ended.');
  });

  it('End all: ticking the box calls end-all for the person', async () => {
    const api = { list: vi.fn(async () => ({ sessions: OPEN })), endPerson: vi.fn(async () => ({ ok: true, ended: 2 })), end: vi.fn() };
    await render(api);
    await click(el.querySelector('button[aria-label^="End Wednesday"]'));
    await click(document.querySelector('input[type="checkbox"]'));
    await click(btn('End all sessions'));
    expect(api.endPerson).toHaveBeenCalledWith('agent', 'wednesday@default', undefined);
    expect(api.end).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Wednesday: 2 sessions ended.');
  });

  it('Recently ended tab shows how it ended; a load error is shown', async () => {
    const ended = [row({ sid: 's9', endedAt: NOW, endKind: 'ended', endedBy: 'admin', endReason: 'lost laptop', status: 'ended' })];
    const api = { list: vi.fn(async (p) => (p.status === 'ended' ? { sessions: ended } : { sessions: OPEN })) };
    await render(api);
    await click(btn('Recently ended'));
    await act(async () => {});
    expect(el.textContent).toContain('Ended by admin — lost laptop');
    const bad = { list: vi.fn(async () => { throw new Error('x'); }) };
    act(() => root.unmount()); el.remove();
    expect((await render(bad)).textContent).toContain('Could not load the sessions');
  });

  it('helpers', () => {
    expect(ago(new Date(Date.now() - 5 * 60_000).toISOString())).toBe('5 min ago');
    expect(deviceText({})).toBe('Unknown device');
    expect(endedText({ endKind: 'ended', endedBy: 'me', endReason: 'other_device' })).toBe('Ended by me (from another device)');
    expect(endedText({ endKind: 'expired' })).toBe('Time limit reached');
  });
});

describe('Activity Log sentences for sign-in sessions', () => {
  const d = (action, entity_type, entity_id, new_value) => describeActivity({ action, entity_type, entity_id, new_value });
  it('reads as plain sentences', () => {
    expect(d('SESSION_ENDED', 'agent', 'wednesday@default', { app: 'desk', on_call: true, logged_out: true, reason: 'lost laptop', ip: '10.0.0.1' }))
      .toBe('Agent wednesday@default: desk session ended (on a call — the call continued), set to Logged Out — lost laptop from 10.0.0.1');
    expect(d('SESSION_ENDED', 'user', 'sup1', { end_kind: 'revoked', count: 2, reason: 'password_reset' })).toBe('User sup1: signed out everywhere (password changed)');
    expect(d('SESSION_ENDED', 'agent', 'tuesday', { end_kind: 'revoked', reason: 'deactivated' })).toBe('Agent tuesday: signed out everywhere (switched off)');
    expect(d('AGENT_LOGGED_OUT', 'agent', 'tuesday', { result: 'failed' })).toBe('Agent tuesday set to Logged Out (last desk session ended) — could not log out in the phone system');
    expect(d('SESSIONS_ENDED_ALL', 'user', 'sup1', { count: 2, self: true })).toBe('User sup1 signed out 2 other devices');
    expect(d('SESSIONS_ENDED_ALL', 'agent', 'tuesday', { count: 3, logged_out: true })).toBe('Agent tuesday: all sessions ended (3), set to Logged Out');
    expect(d('AGENT_SIGN_OUT', 'agent', 'tuesday', { logged_out: true })).toBe('Agent tuesday signed out of the agent desk (set to Logged Out)');
    expect(d('SESSION_EXPIRED', 'user', 'sup1', { reason: 'idle' })).toBe('User sup1: signed out — idle too long');
  });
})
describe('Active sessions page — review fixes', () => {
  const SUP_ROWS = [
    row({ sid: 'a', person: { kind: 'staff', id: 7, name: 'sup1', role: 'supervisor' }, current: true }),
    row({ sid: 'b', person: { kind: 'staff', id: 7, name: 'sup1', role: 'supervisor' } }),
    row({ sid: 'c', person: { kind: 'staff', id: 7, name: 'sup1', role: 'supervisor' } }),
  ];
  it('a supervisor gets no "End all" for staff rows; Esc closes the dialog and focus returns', async () => {
    authUser.user = { id: 7, username: 'sup1', role: 'supervisor' };
    try {
      await render({ list: vi.fn(async () => ({ sessions: SUP_ROWS })) });
      const opener = el.querySelector('button[aria-label^="End sup1"]');
      opener.focus();
      await click(opener);
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      expect(document.querySelector('input[type="checkbox"]')).toBeNull();
      expect(document.activeElement?.id).toBe('sess-reason');
      await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
      expect(document.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(opener);
    } finally { authUser.user = { id: 1, username: 'admin', role: 'admin' }; }
  });
  it('an admin ending one of their own other devices: "End all my other sessions" counts without this one', async () => {
    authUser.user = { id: 7, username: 'sup1', role: 'admin' };
    try {
      await render({ list: vi.fn(async () => ({ sessions: SUP_ROWS })) });
      await click(el.querySelector('button[aria-label^="End sup1"]'));
      expect(document.body.textContent).toContain('End all my other sessions (2)');
    } finally { authUser.user = { id: 1, username: 'admin', role: 'admin' }; }
  });
  it('ended tab shows server reasons in words, never the raw code', () => {
    expect(endedText({ endKind: 'revoked', endReason: 'pin_reset' })).toBe('Access changed (PIN changed)');
    expect(endedText({ endKind: 'renewed', endReason: 'renewed' })).toBe('Signed in again');
    expect(endedText({ endKind: 'revoked', endReason: 'some_new_code' })).toBe('Access changed');
  });
});
