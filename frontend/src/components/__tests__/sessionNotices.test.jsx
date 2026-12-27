/**
 * FS-CC 0d PR 1 — the session notes under the top bar and Sign out:
 * "Can't check your sign-in — retrying" while the server cannot check sign-ins; 10 minutes
 * before the time limit "Your session ends at HH:MM — sign in again to continue" with an
 * in-place sign-in (username filled in, password typed, new token stored, no page reload);
 * Sign out calls the server first and clears the token even when that call fails.
 * Fake API only, "zz-test" user.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, Route, Routes } from 'react-router-dom';

const h = vi.hoisted(() => ({ token: 'tok-old', order: [] }));

vi.mock('../../hooks/useAuth.js', () => ({
  getToken: () => h.token,
  setToken: vi.fn((t) => { h.token = t; h.order.push('setToken'); }),
  clearToken: vi.fn(() => { h.token = null; h.order.push('clearToken'); }),
  useAuth: () => ({ token: h.token, user: h.token ? { id: 3, username: 'zz-test-admin', role: 'admin', permissions: [] } : null, isAuth: Boolean(h.token) }),
}));
vi.mock('../../api/client.js', () => ({
  Auth: { login: vi.fn(), logout: vi.fn() },
  renewSession: vi.fn(),
  Stats: { businessDate: () => Promise.reject(new Error('offline')) },
}));
vi.mock('../../api/socket.js', () => ({ socket: { connected: false, emit: () => {} }, useSocketEvent: () => {} }));

const { Auth, renewSession } = await import('../../api/client.js');
const { setToken, clearToken } = await import('../../hooks/useAuth.js');
const { default: SessionNotices } = await import('../layout/SessionNotices.jsx');
const { default: Topbar } = await import('../layout/Topbar.jsx');
const health = await import('../../lib/authHealth.js');
const expiry = await import('../../lib/sessionExpiry.js');
const session = await import('../../lib/session.js');

let host; let root;
const MIN = 60_000;
const banner = () => document.querySelector('[data-testid="session-expiry-banner"]');
const note = () => document.querySelector('[data-testid="auth-trouble-note"]');
const dlg = () => document.querySelector('[data-testid="signin-again-dialog"]');
const byText = (t) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === t);
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });

async function render(el) {
  await act(async () => root.render(el));
}
function typeInto(input, value) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
  set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  h.token = 'tok-old'; h.order = [];
  Auth.login.mockReset(); Auth.logout.mockReset(); renewSession.mockReset(); setToken.mockClear(); clearToken.mockClear();
  health._resetAuthHealthForTests(); expiry.clearSessionExpiry();
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.useRealTimers(); });

describe('time-limit banner', () => {
  it('nothing while the limit is unknown or more than 10 minutes away', async () => {
    await render(createElement(SessionNotices));
    expect(banner()).toBeNull();
    await act(async () => { expiry.setSessionExpiry(Date.now() + 30 * MIN); });
    expect(banner()).toBeNull();
  });
  it('appears 10 minutes before the limit, with the time', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-12-26T09:00:00'));
    const end = new Date('2026-12-26T09:15:00').getTime();
    await render(createElement(SessionNotices));
    await act(async () => { expiry.setSessionExpiry(end); });
    expect(banner()).toBeNull();
    await act(async () => { vi.advanceTimersByTime(5 * MIN + 100); });
    expect(banner()).not.toBeNull();
    const hhmm = new Date(end).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    expect(banner().textContent).toContain(`Your session ends at ${hhmm} — sign in again to continue`);
    await act(async () => { vi.advanceTimersByTime(10 * MIN + 100); });   // past the limit: the server signs out
    expect(banner()).toBeNull();
  });
  it('not shown when signed out', async () => {
    h.token = null;
    await render(createElement(SessionNotices));
    await act(async () => { expiry.setSessionExpiry(Date.now() + 5 * MIN); });
    expect(banner()).toBeNull();
  });
});

describe('sign in again, in place', () => {
  async function openDialog() {
    await render(createElement(SessionNotices));
    await act(async () => { expiry.setSessionExpiry(Date.now() + 5 * MIN); });
    await act(async () => { byText('Sign in again').click(); });
    return dlg();
  }

  it('username filled in and fixed, password empty and focused', async () => {
    const d = await openDialog();
    expect(d.getAttribute('role')).toBe('dialog');
    const [user, pw] = d.querySelectorAll('input');
    expect(user.value).toBe('zz-test-admin');
    expect(user.readOnly).toBe(true);
    expect(pw.type).toBe('password');
    expect(pw.value).toBe('');
    expect(document.activeElement).toBe(pw);
  });
  it('wrong password: the server\'s words, token unchanged, dialog stays', async () => {
    renewSession.mockRejectedValue(Object.assign(new Error('x'), { response: { status: 401, data: { error: 'Invalid credentials' } } }));
    const d = await openDialog();
    await act(async () => { typeInto(d.querySelectorAll('input')[1], 'not-it'); });
    await act(async () => { d.requestSubmit(); });
    await flush();
    expect(dlg().textContent).toContain('Invalid credentials');
    expect(setToken).not.toHaveBeenCalled();
    expect(h.token).toBe('tok-old');
  });
  it('right password: new token stored, new limit taken, banner and dialog gone, no page reload', async () => {
    const go = vi.fn(); session.sessionNav.go = go;
    const later = new Date(Date.now() + 8 * 60 * MIN).toISOString();
    renewSession.mockImplementation(async () => { setToken('tok-new'); expiry.setSessionExpiry(later); return { token: 'tok-new' }; });
    const d = await openDialog();
    await act(async () => { typeInto(d.querySelectorAll('input')[1], 'zz-secret'); });
    await act(async () => { d.requestSubmit(); });
    await flush();
    expect(renewSession).toHaveBeenCalledWith('zz-test-admin', 'zz-secret');
    expect(setToken).toHaveBeenCalledWith('tok-new');
    expect(expiry.getSessionExpiry()).toBe(Date.parse(later));
    expect(dlg()).toBeNull();
    expect(banner()).toBeNull();
    expect(go).not.toHaveBeenCalled();
  });
  it('Esc and Cancel close it without signing in', async () => {
    await openDialog();
    await act(async () => { document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
    expect(dlg()).toBeNull();
    await act(async () => { byText('Sign in again').click(); });
    await act(async () => { byText('Cancel').click(); });
    expect(dlg()).toBeNull();
    expect(renewSession).not.toHaveBeenCalled();
  });
  it('Tab and Shift+Tab stay inside the dialog', async () => {
    const d = await openDialog();
    const tab = (shift = false) => act(async () => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: shift, bubbles: true, cancelable: true }));
    });
    const [user] = d.querySelectorAll('input');
    const signIn = [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Sign in');
    signIn.focus();
    await tab();
    expect(document.activeElement).toBe(user);              // last → first
    await tab(true);
    expect(document.activeElement).toBe(signIn);            // first → last
    document.body.focus();
    await tab();
    expect(d.contains(document.activeElement)).toBe(true);  // focus outside → back in
  });
  it('focus is not pulled back to the password when the page re-renders', async () => {
    const d = await openDialog();
    const cancel = [...d.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Cancel');
    cancel.focus();
    await act(async () => { health.noteServerTrouble({ response: { status: 503, data: { code: 'auth_unavailable' } } }); });
    await act(async () => { health.noteServerOk(); });
    await act(async () => { root.render(createElement(SessionNotices)); });
    expect(document.activeElement).toBe(cancel);
  });
});

describe('"Can\'t check your sign-in" note', () => {
  it('shows while the server cannot check, goes with the next good answer', async () => {
    await render(createElement(SessionNotices));
    expect(note()).toBeNull();
    await act(async () => { health.noteServerTrouble({ response: { status: 503, data: { code: 'auth_unavailable' } } }); });
    expect(note().textContent).toContain('Can’t check your sign-in — retrying');
    await act(async () => { health.noteServerOk(); });
    expect(note()).toBeNull();
  });
});

describe('Sign out (account menu)', () => {
  async function signOut() {
    await render(createElement(MemoryRouter, { initialEntries: ['/'] },
      createElement(Routes, null,
        createElement(Route, { path: '/', element: createElement(Topbar, { isDark: false, toggleTheme: () => {} }) }),
        createElement(Route, { path: '/login', element: createElement('p', { id: 'login-page' }, 'login') }))));
    await act(async () => { document.querySelector('[aria-haspopup="menu"]').click(); });
    await act(async () => { byText('Sign out').click(); });
    await flush();
  }
  it('ends the session on the server first, then clears the token and goes to sign-in', async () => {
    Auth.logout.mockImplementation(async () => { h.order.push('logout'); return true; });
    await signOut();
    expect(h.order).toEqual(['logout', 'clearToken']);
    expect(document.getElementById('login-page')).not.toBeNull();
  });
  it('the server call failed: the token is still cleared here', async () => {
    Auth.logout.mockImplementation(async () => { h.order.push('logout'); return false; });
    await signOut();
    expect(clearToken).toHaveBeenCalledTimes(1);
    expect(document.getElementById('login-page')).not.toBeNull();
  });
});
