/**
 * F-1a "Access & audit" — portal screens: last admin (P4), password minimum, the server's
 * 400/409 messages in the form, and the login page after a session ended (P2).
 * Fake API only ("ZZ TEST" data); no backend.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const h = vi.hoisted(() => ({ users: [], user: null, navigate: null }));

vi.mock('../../api/client.js', () => ({
  Users: {
    list: vi.fn(async () => h.users), create: vi.fn(async () => ({})), update: vi.fn(async () => ({})),
    resetPassword: vi.fn(async () => ({})), updatePermissions: vi.fn(async () => ({})),
    setMonitorExtension: vi.fn(async () => ({})), setQueues: vi.fn(async () => ({})), queues: vi.fn(async () => ({ queueIds: [] })),
    remove: vi.fn(async () => ({})),
  },
  Queues: { list: vi.fn(async () => []) },
  Agents: { list: vi.fn(async () => []), create: vi.fn(), update: vi.fn(), remove: vi.fn(), setStatus: vi.fn(), setState: vi.fn(), setPin: vi.fn() },
  Telephony: { config: vi.fn(async () => ({})) },
  Auth: { login: vi.fn() },
}));
vi.mock('../../api/socket.js', () => ({ useSocketEvent: () => {} }));
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: h.user }), setToken: vi.fn(), clearToken: vi.fn() }));
vi.mock('../../components/PhoneStatus.jsx', () => ({ default: () => null }));
vi.mock('react-router-dom', () => ({ useNavigate: () => h.navigate }));

const { Users, Agents, Auth } = await import('../../api/client.js');
const { setToken } = await import('../../hooks/useAuth.js');
const { default: UserManagement } = await import('../UserManagement.jsx');
const { default: AgentsPage } = await import('../Agents.jsx');
const { default: Login } = await import('../Login.jsx');

let host; let root;
const flush = () => act(async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); });
const mount = async (C) => { root = createRoot(host); await act(async () => root.render(createElement(C))); await flush(); };
const click = (el) => act(async () => { el.click(); });
const byText = (t, r = document) => [...r.querySelectorAll('button')].find((b) => b.textContent.trim() === t);
const setInput = (el, v) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, v);
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
const submit = (form) => act(async () => { form.requestSubmit(); });
const rowOf = (name) => [...host.querySelectorAll('tbody tr')].find((tr) => tr.textContent.includes(name));
const httpErr = (status, error) => Object.assign(new Error(`Request failed with status code ${status}`), { response: { status, data: { error } } });

const ADMIN = { id: 1, username: 'zz-admin', role: 'admin', permissions: [], created_at: '2026-01-01T00:00:00Z' };
const SUP   = { id: 2, username: 'zz-sup', role: 'supervisor', permissions: [], created_at: '2026-01-01T00:00:00Z' };

beforeEach(() => {
  h.user = { id: 1, role: 'admin', permissions: [] };
  h.users = [ADMIN, SUP];
  h.navigate = vi.fn();
  sessionStorage.clear();
  host = document.createElement('div'); document.body.appendChild(host);
});
afterEach(() => { act(() => root.unmount()); host.remove(); vi.clearAllMocks(); });

describe('P4 — the only admin', () => {
  it('role cannot be changed and delete is disabled, with the visible reason', async () => {
    await mount(UserManagement);
    await click(rowOf('zz-admin').querySelector('button[title="Edit"]'));
    const role = [...document.querySelectorAll('select')].find((s) => s.value === 'admin');
    expect(role.disabled).toBe(true);
    expect(role.closest('label').textContent).toContain('This is the only admin');
    const del = rowOf('zz-admin').querySelector('button[aria-label^="Delete"]');
    expect(del.getAttribute('aria-disabled')).toBe('true');
    expect(del.disabled).toBe(false);                       // still reachable by keyboard
    expect(document.getElementById(del.getAttribute('aria-describedby')).textContent).toBe('This is the only admin');
    await click(del);                                       // does nothing: no delete dialog
    expect(document.body.textContent).not.toContain('Delete User');
    expect(del.getAttribute('aria-label')).toContain('This is the only admin');
    expect(del.parentElement.getAttribute('title')).toBe('This is the only admin');
  });
  it('with a second admin, the role can change and the other admin can be deleted', async () => {
    h.users = [ADMIN, { ...SUP, id: 3, username: 'zz-admin2', role: 'admin' }];
    await mount(UserManagement);
    await click(rowOf('zz-admin2').querySelector('button[title="Edit"]'));
    const role = [...document.querySelectorAll('select')].find((s) => s.value === 'admin');
    expect(role.disabled).toBe(false);
    expect(document.body.textContent).not.toContain('This is the only admin');
    expect(rowOf('zz-admin2').querySelector('button[aria-label="Delete"]').getAttribute('aria-disabled')).toBe(null);
  });
  it('the server refusal ("Cannot remove the last admin") is shown in the delete window', async () => {
    Users.remove.mockRejectedValueOnce(httpErr(400, 'Cannot remove the last admin'));
    await mount(UserManagement);
    await click(rowOf('zz-sup').querySelector('button[aria-label="Delete"]'));
    await click(byText('Delete User')); await flush();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe('Cannot remove the last admin');
    expect(byText('Delete User')).toBeTruthy();   // the window stays open
  });
});

describe('password minimum and server messages in the form', () => {
  it('create: hint "At least 10 characters"; 9 characters are refused before sending', async () => {
    await mount(UserManagement);
    await click(byText('Add User', host));
    const name = document.querySelector('input[placeholder="john.smith"]');
    const pw = document.querySelector('input[type="password"]');
    expect(pw.closest('label').textContent).toContain('At least 10 characters');
    await setInput(name, 'zz.test'); await setInput(pw, '123456789');
    await submit(name.form);
    expect(Users.create).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Password must be at least 10 characters');
    await setInput(pw, '1234567890');
    await submit(name.form); await flush();
    expect(Users.create).toHaveBeenCalledWith({ username: 'zz.test', password: '1234567890', role: 'supervisor' });
  });
  it('create: the 409 message for a taken username is shown in the form', async () => {
    Users.create.mockRejectedValueOnce(httpErr(409, 'A user with this username already exists'));
    await mount(UserManagement);
    await click(byText('Add User', host));
    const name = document.querySelector('input[placeholder="john.smith"]');
    await setInput(name, 'zz-sup'); await setInput(document.querySelector('input[type="password"]'), 'long-enough-1');
    await submit(name.form); await flush();
    expect(name.form.textContent).toContain('A user with this username already exists');
  });
  it('reset password: same hint and rule', async () => {
    await mount(UserManagement);
    await click(rowOf('zz-sup').querySelector('button[title="Reset password"]'));
    const pw = document.querySelector('input[type="password"]');
    expect(pw.closest('label').textContent).toContain('At least 10 characters');
    await setInput(pw, 'short');
    await submit(pw.form);
    expect(Users.resetPassword).not.toHaveBeenCalled();
    expect(pw.form.textContent).toContain('Password must be at least 10 characters');
  });
  it('own password reset: the new token is stored and the user is told other sessions ended', async () => {
    Users.resetPassword.mockResolvedValueOnce({ ok: true, token: 'tok-fresh' });
    await mount(UserManagement);
    await click(rowOf('zz-admin').querySelector('button[title="Reset password"]'));
    const pw = document.querySelector('input[type="password"]');
    await setInput(pw, 'long-enough-1');
    await submit(pw.form); await flush();
    expect(Users.resetPassword).toHaveBeenCalledWith(1, 'long-enough-1');
    expect(setToken).toHaveBeenCalledWith('tok-fresh');
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Password changed. Your other sessions have been signed out.');
  });
  it("another user's password reset: no token stored", async () => {
    Users.resetPassword.mockResolvedValueOnce({ ok: true, token: 'tok-other' });
    await mount(UserManagement);
    await click(rowOf('zz-sup').querySelector('button[title="Reset password"]'));
    const pw = document.querySelector('input[type="password"]');
    await setInput(pw, 'long-enough-1');
    await submit(pw.form); await flush();
    expect(setToken).not.toHaveBeenCalled();
    expect(host.querySelector('[role="status"]')?.textContent).toBe('Password reset for zz-sup.');
  });
  it('agents: the 409 message for a taken agent ID is shown in the form', async () => {
    Agents.create.mockRejectedValueOnce(httpErr(409, 'An agent with this ID already exists'));
    await mount(AgentsPage);
    await click(byText('Add Agent', host));
    const form = document.getElementById('agent-form');
    await setInput(form.querySelector('input[placeholder="Agent_1001@default"]'), 'ZZ_1001@default');
    await setInput(form.querySelector('input[placeholder="Jane Doe"]'), 'ZZ Test');
    await setInput(form.querySelector('input[placeholder="5001"]'), '5001');
    for (const el of form.querySelectorAll('input[required]')) if (!el.value) await setInput(el, '1001');
    await submit(form); await flush();
    expect(Agents.create).toHaveBeenCalledTimes(1);
    expect(form.textContent).toContain('An agent with this ID already exists');
  });
});

describe('P2 — login page after the session ended', () => {
  it('shows the message once (polite), then returns to the remembered page after sign-in', async () => {
    sessionStorage.setItem('cc-session-ended', '1');
    sessionStorage.setItem('cc-return-to', '/reports?from=2026-12-01');
    await mount(Login);
    const note = host.querySelector('[role="status"]');
    expect(note?.textContent).toBe('Your session has ended. Please sign in again.');
    expect(note.getAttribute('aria-live')).toBe('polite');
    expect(sessionStorage.getItem('cc-session-ended')).toBeNull();   // only once

    Auth.login.mockResolvedValueOnce({ token: 'tok-zz' });
    await setInput(host.querySelector('#login-username'), 'zz-sup');
    await setInput(host.querySelector('#login-password'), 'long-enough-1');
    await submit(host.querySelector('form')); await flush();
    expect(setToken).toHaveBeenCalledWith('tok-zz');
    expect(h.navigate).toHaveBeenCalledWith('/reports?from=2026-12-01', { replace: true });
    expect(host.querySelector('[role="status"]')).toBeNull();
  });
  it('no message on a normal visit; an unsafe remembered address goes to the dashboard', async () => {
    sessionStorage.setItem('cc-return-to', '//evil.example/x');
    await mount(Login);
    expect(host.querySelector('[role="status"]')).toBeNull();
    Auth.login.mockResolvedValueOnce({ token: 'tok-zz' });
    await setInput(host.querySelector('#login-username'), 'zz-sup');
    await setInput(host.querySelector('#login-password'), 'long-enough-1');
    await submit(host.querySelector('form')); await flush();
    expect(h.navigate).toHaveBeenCalledWith('/', { replace: true });
  });
});
