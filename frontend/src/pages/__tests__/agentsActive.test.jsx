/**
 * Admin portal — Agents page, switching an agent off and on (F-1a, owner 2026-12-23 "Add the switch").
 * Switching off asks once (ConfirmDialog) and sends active=false; switching on sends active=true without
 * asking; an unchanged switch never sends "active"; new agents never send it (they start on).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const api = vi.hoisted(() => ({
  agents: [],
  update: vi.fn(async () => ({})),
  create: vi.fn(async () => ({})),
}));

vi.mock('../../api/client.js', () => ({
  Telephony: { config: vi.fn(async () => ({ mode: 'HYBRID', webrtc_available: true })) },
  Agents: {
    list: vi.fn(async () => api.agents),
    update: api.update,
    create: api.create,
    remove: vi.fn(), setStatus: vi.fn(), setState: vi.fn(), setPin: vi.fn(),
  },
}));
vi.mock('../../api/socket.js', () => ({ useSocketEvent: () => {} }));
vi.mock('../../hooks/useAuth.js', () => ({ useAuth: () => ({ user: { role: 'admin', username: 'admin' } }) }));

const { default: Agents } = await import('../Agents.jsx');

const ON = {
  agent_id: 'tuesday@default', full_name: 'Tuesday', avaya_extension: '1002', active: true,
  agent_type: 'internal', contact: '{sip_cid_type=pid}user/1002@192.168.1.124',
  fs_agent_type: 'callback', webrtc_enabled: false, status: 'Available', state: 'Waiting',
  max_no_answer: 3, wrap_up_time: 20, reject_delay_time: 2, busy_delay_time: 60, no_answer_delay_time: 10,
};
const OFF = { ...ON, agent_id: 'monday@default', full_name: 'Monday', avaya_extension: '1001', active: false, status: 'Logged Out' };

let host, root;
const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });

async function renderPage() {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(Agents)); });
  await flush();
}
async function openEdit(agentId) {
  const rows = [...document.querySelectorAll('[aria-label="Edit agent"]')];
  await act(async () => { rows[api.agents.findIndex((a) => a.agent_id === agentId)].click(); });
}
// The Switch component: <button role="switch" aria-checked> named by its label.
const activeBox = () => {
  const b = document.querySelector('[role="switch"][aria-label="Agent can sign in and take calls"]');
  return b ? { el: b, get checked() { return b.getAttribute('aria-checked') === 'true'; }, click: () => b.click() } : undefined;
};
function type(input, value) {
  const set = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
  set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}
const dialog = () => document.querySelector('[role="alertdialog"]');
const dialogButton = (name) => [...(dialog()?.querySelectorAll('button') || [])].find((b) => b.textContent.trim() === name);
async function save() {
  await act(async () => { document.getElementById('agent-form').requestSubmit(); });
  await flush();
}

beforeEach(() => {
  api.agents = [ON, OFF];
  api.update.mockClear();
  api.create.mockClear();
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('Agents page — switch an agent off / on', () => {
  it('shows "Switched off" only for the switched-off agent', async () => {
    await renderPage();
    const rows = [...document.querySelectorAll('tbody tr')];
    expect(rows[0].textContent).not.toMatch(/Switched off/);
    expect(rows[1].textContent).toMatch(/Switched off/);
  });

  it('switching off asks first; Confirm sends active=false', async () => {
    await renderPage();
    await openEdit('tuesday@default');
    expect(activeBox().checked).toBe(true);
    await act(async () => { activeBox().click(); });
    await save();
    expect(api.update).not.toHaveBeenCalled();
    expect(dialog().textContent).toMatch(/Switch off Tuesday\?/);
    expect(dialog().textContent).toMatch(/A call in progress continues/);
    await act(async () => { dialogButton('Switch off').click(); });
    await flush();
    expect(api.update).toHaveBeenCalledTimes(1);
    expect(api.update.mock.calls[0][0]).toBe('tuesday@default');
    expect(api.update.mock.calls[0][1]).toMatchObject({ active: false });
  });

  it('Cancel in the confirmation sends nothing and keeps the form open', async () => {
    await renderPage();
    await openEdit('tuesday@default');
    await act(async () => { activeBox().click(); });
    await save();
    await act(async () => { dialogButton('Cancel').click(); });
    await flush();
    expect(api.update).not.toHaveBeenCalled();
    expect(document.getElementById('agent-form')).toBeTruthy();
  });

  it('the hint is linked to the switch for screen readers', async () => {
    await renderPage();
    await openEdit('tuesday@default');
    const id = activeBox().el.getAttribute('aria-describedby');
    expect(document.getElementById(id).textContent).toMatch(/A call in progress continues/);
  });

  it('off then back on before saving: no question and no "active" sent', async () => {
    await renderPage();
    await openEdit('tuesday@default');
    await act(async () => { activeBox().click(); });
    await act(async () => { activeBox().click(); });
    await save();
    expect(dialog()).toBeNull();
    expect(api.update.mock.calls[0][1]).not.toHaveProperty('active');
  });

  it('a save error after Confirm keeps the form open with the error', async () => {
    api.update.mockRejectedValueOnce({ response: { data: { error: 'Agent not found' } } });
    await renderPage();
    await openEdit('tuesday@default');
    await act(async () => { activeBox().click(); });
    await save();
    await act(async () => { dialogButton('Switch off').click(); });
    await flush();
    expect(dialog()).toBeNull();
    expect(document.getElementById('agent-form')).toBeTruthy();
    expect(document.body.textContent).toMatch(/Agent not found/);
  });

  it('a switched-off agent\'s status cannot be changed from the list', async () => {
    await renderPage();
    const on  = document.querySelector('select[aria-label="Set state for Tuesday"]');
    const off = document.querySelector('select[aria-label="Set state for Monday"]');
    expect(on.disabled).toBe(false);
    expect(off.disabled).toBe(true);
    expect(off.title).toMatch(/switch the agent on in Edit first/);
  });

  it('switching back on sends active=true without asking', async () => {
    await renderPage();
    await openEdit('monday@default');
    expect(activeBox().checked).toBe(false);
    await act(async () => { activeBox().click(); });
    await save();
    expect(dialog()).toBeNull();
    expect(api.update.mock.calls[0][1]).toMatchObject({ active: true });
  });

  it('saving other fields never sends "active"', async () => {
    await renderPage();
    await openEdit('tuesday@default');
    await save();
    expect(api.update.mock.calls[0][1]).not.toHaveProperty('active');
  });

  it('Add Agent has no switch (new agents start switched on)', async () => {
    await renderPage();
    const add = [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'Add Agent');
    await act(async () => { add.click(); });
    expect(document.body.textContent).toMatch(/Add New Agent/);
    expect(activeBox()).toBeUndefined();
    await act(async () => {
      type(document.querySelector('input[placeholder="Agent_1001@default"]'), 'new@default');
      type(document.querySelector('input[placeholder="Jane Doe"]'), 'New Agent');
      type(document.querySelector('input[placeholder="5001"]'), '5009');
      type(document.querySelector('input[placeholder="1002"]'), '1009');
    });
    await save();
    expect(api.create).toHaveBeenCalledTimes(1);
    expect(api.create.mock.calls[0][0]).not.toHaveProperty('active');
  });
});
