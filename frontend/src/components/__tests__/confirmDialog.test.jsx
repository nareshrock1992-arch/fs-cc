/**
 * UI Phase 0 B2 — ConfirmDialog: focus, Esc, Cancel (no action), Confirm (exactly one action), focus return,
 * and the words used for an agent state change.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import ConfirmDialog, { agentStateConfirm } from '../ConfirmDialog.jsx';

let host; let root; let onConfirm; let onCancel;

// A trigger that opens the dialog, like a "Set state" select would.
function Harness() {
  const [open, setOpen] = useState(false);
  return createElement('div', null,
    createElement('button', { type: 'button', id: 'trigger', onClick: () => setOpen(true) }, 'Ask'),
    createElement(ConfirmDialog, {
      open, title: 'Set Ann Lee to Logged out?', body: 'Ann Lee stops receiving new calls.', confirmLabel: 'Set to Logged out',
      onConfirm: () => { onConfirm(); setOpen(false); }, onCancel: () => { onCancel(); setOpen(false); },
    }));
}

const dialog = () => document.querySelector('[role="alertdialog"]');
const byText = (t) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === t);
const key = (el, k, extra = {}) => act(async () => { el.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra })); });
async function openIt() {
  const t = document.getElementById('trigger');
  t.focus();
  await act(async () => { t.click(); });
}

beforeEach(async () => {
  onConfirm = vi.fn(); onCancel = vi.fn();
  host = document.createElement('div'); document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root.render(createElement(Harness)));
});
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('ConfirmDialog', () => {
  it('is an alertdialog named by its title and described by its body; Cancel has focus', async () => {
    await openIt();
    const d = dialog();
    expect(d).toBeTruthy();
    expect(d.getAttribute('aria-modal')).toBe('true');
    expect(document.getElementById(d.getAttribute('aria-labelledby')).textContent).toBe('Set Ann Lee to Logged out?');
    expect(document.getElementById(d.getAttribute('aria-describedby')).textContent).toBe('Ann Lee stops receiving new calls.');
    expect(document.activeElement).toBe(byText('Cancel'));
  });

  it('Cancel closes without the action and returns focus to the trigger', async () => {
    await openIt();
    await act(async () => { byText('Cancel').click(); });
    expect(dialog()).toBeNull();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(document.getElementById('trigger'));
  });

  it('Esc cancels, is marked handled and does not reach other Esc listeners (the drawer)', async () => {
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    try {
      await openIt();
      await key(document.activeElement, 'Escape');
      expect(dialog()).toBeNull();
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onConfirm).not.toHaveBeenCalled();
      expect(outer).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(document.getElementById('trigger'));
    } finally { document.removeEventListener('keydown', outer); }
  });

  it('Confirm runs the action exactly once, even when clicked twice', async () => {
    await openIt();
    const ok = byText('Set to Logged out');
    await act(async () => { ok.click(); ok.click(); });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it('focus on the page body (after a click in the dialog text): Esc still cancels and no other listener sees it', async () => {
    const outer = vi.fn();
    document.addEventListener('keydown', outer);
    try {
      await openIt();
      document.activeElement.blur();
      expect(document.activeElement).toBe(document.body);
      await key(document.body, 'Escape');
      expect(dialog()).toBeNull();
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onConfirm).not.toHaveBeenCalled();
      expect(outer).not.toHaveBeenCalled();
    } finally { document.removeEventListener('keydown', outer); }
  });

  it('focus on the page body: Tab goes to a dialog button (Shift+Tab to the last one)', async () => {
    await openIt();
    document.activeElement.blur();
    await key(document.body, 'Tab');
    expect(document.activeElement).toBe(byText('Cancel'));
    document.activeElement.blur();
    await key(document.body, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(byText('Set to Logged out'));
  });

  it('the dialog box itself can hold focus, so a click on its text keeps focus inside', async () => {
    await openIt();
    expect(dialog().getAttribute('tabindex')).toBe('-1');
  });

  it('Tab stays inside the dialog', async () => {
    await openIt();
    const cancel = byText('Cancel'); const ok = byText('Set to Logged out');
    ok.focus();
    await key(ok, 'Tab');
    expect(document.activeElement).toBe(cancel);
    await key(cancel, 'Tab', { shiftKey: true });
    expect(document.activeElement).toBe(ok);
  });
});

describe('agentStateConfirm — the words for an agent state change', () => {
  it('names the agent and the new state, no pronouns', () => {
    expect(agentStateConfirm('Ann Lee', 'Logged Out')).toMatchObject({
      title: 'Set Ann Lee to Logged out?', body: 'Ann Lee stops receiving new calls.', confirmLabel: 'Set to Logged out', tone: 'danger' });
    expect(agentStateConfirm('Ann Lee', 'Available')).toMatchObject({
      title: 'Set Ann Lee to Available?', body: 'Ann Lee starts receiving queue calls.', tone: 'primary' });
  });

  it('On break says the break has no reason (a supervisor break carries none)', () => {
    expect(agentStateConfirm('Ann Lee', 'On Break')).toMatchObject({
      title: 'Set Ann Lee to On break?', body: 'Ann Lee stops receiving new calls. The break is recorded without a reason.' });
  });
});
