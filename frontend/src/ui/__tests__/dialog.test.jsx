/**
 * UI Phase 1C — Dialog (the old Modal + keyboard rules): role and name, focus in, Tab kept inside, Esc through the
 * page's own onClose (busy guard kept), focus return, same look as the old Modal.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { StrictMode, act, createElement, useState } from 'react';
import { createRoot } from 'react-dom/client';
import Dialog from '../Dialog.jsx';
import Modal from '../../components/Modal.jsx';
import ConfirmDialog, { useConfirm } from '../../components/ConfirmDialog.jsx';

let host; let root; let api;

// A page-like harness: a trigger, a form dialog with fields, optional "busy" that blocks closing.
function Harness({ busy = false, withConfirm = false, autoFocusField = false, mountOnOpen = false }) {
  const [open, setOpen] = useState(false);
  const [ask, setAsk] = useState(false);
  api = { setOpen, setAsk };
  return createElement('div', null,
    createElement('button', { type: 'button', id: 'trigger', onClick: () => setOpen(true) }, 'Add'),
    (!mountOnOpen || open) && createElement(Dialog, {
      open, title: 'Add Queue', onClose: () => !busy && setOpen(false),
      footer: createElement('button', { type: 'button', id: 'save' }, 'Save'),
    },
    createElement('form', null,
      createElement('input', { id: 'name', 'aria-label': 'Name', autoFocus: autoFocusField }),
      createElement('input', { type: 'hidden', name: 'h' }),
      createElement('select', { id: 'strategy', 'aria-label': 'Strategy' }, createElement('option', null, 'a')),
      createElement('button', { type: 'button', disabled: true }, 'Disabled'))),
    withConfirm && createElement(ConfirmDialog, { open: ask, title: 'Sure?', onConfirm: () => setAsk(false), onCancel: () => setAsk(false) }));
}

const dialog = () => document.querySelector('[role="dialog"]');
const key = (k, extra = {}) => act(async () => {
  (document.activeElement || document.body).dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true, ...extra }));
});
const mount = async (props = {}) => { await act(async () => root.render(createElement(Harness, props))); };
async function openIt() {
  const t = document.getElementById('trigger'); t.focus();
  await act(async () => { t.click(); });
}

beforeEach(() => { host = document.createElement('div'); document.body.appendChild(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

describe('Dialog', () => {
  it('is a modal dialog named by its title; focus moves to the title', async () => {
    await mount(); await openIt();
    const d = dialog();
    expect(d.getAttribute('aria-modal')).toBe('true');
    const title = document.getElementById(d.getAttribute('aria-labelledby'));
    expect(title.textContent).toBe('Add Queue');
    expect(document.activeElement).toBe(title);
  });

  it('Tab and Shift+Tab stay inside (fields included, hidden and disabled skipped)', async () => {
    await mount(); await openIt();
    const close = dialog().querySelector('button[aria-label="Close"]');
    const save = document.getElementById('save');
    await key('Tab', { shiftKey: true });                       // from the title → last
    expect(document.activeElement).toBe(save);
    await key('Tab');                                           // last → first
    expect(document.activeElement).toBe(close);
    document.getElementById('name').focus();
    await key('Tab', { shiftKey: true });                       // inside, not first: browser moves it (no wrap)
    expect(document.activeElement).toBe(document.getElementById('name'));
    close.focus();
    await key('Tab', { shiftKey: true });                       // first → last
    expect(document.activeElement).toBe(save);
    document.getElementById('trigger').focus();                 // focus escaped somehow → Tab brings it back
    await key('Tab');
    expect(document.activeElement).toBe(close);
  });

  it('Esc closes and focus returns to the button that opened it', async () => {
    await mount(); await openIt();
    await key('Escape');
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(document.getElementById('trigger'));
  });

  it('Esc uses the page close rule: while busy the dialog stays open (same as a click outside)', async () => {
    await mount({ busy: true }); await openIt();
    await key('Escape');
    expect(dialog()).not.toBeNull();
    await act(async () => { document.querySelector('[aria-hidden="true"].absolute').click(); });
    expect(dialog()).not.toBeNull();
  });

  it('Close button and a click outside close it', async () => {
    await mount(); await openIt();
    await act(async () => { dialog().querySelector('button[aria-label="Close"]').click(); });
    expect(dialog()).toBeNull();
    await openIt();
    await act(async () => { document.querySelector('[aria-hidden="true"].absolute').click(); });
    expect(dialog()).toBeNull();
  });

  it('an Esc handled by a ConfirmDialog on top only closes the confirm', async () => {
    await mount({ withConfirm: true }); await openIt();
    await act(async () => { api.setAsk(true); });
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    await key('Escape');
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
    expect(dialog()).not.toBeNull();
  });

  it('the page going away while it is open removes it and its key handling', async () => {
    const onClose = vi.fn();
    await act(async () => root.render(createElement(Dialog, { open: true, title: 'x', onClose }, 'body')));
    await act(async () => root.render(createElement('div', null, createElement('button', { id: 'other' }, 'x'))));
    expect(dialog()).toBeNull();
    await key('Escape');
    expect(onClose).not.toHaveBeenCalled();
    expect(document.contains(document.activeElement)).toBe(true);
  });

  it('ConfirmDialog without a body has no empty description', async () => {
    await act(async () => root.render(createElement(ConfirmDialog, { open: true, title: 'Remove "Eid"?', onConfirm: vi.fn(), onCancel: vi.fn() })));
    const d = document.querySelector('[role="alertdialog"]');
    expect(d.hasAttribute('aria-describedby')).toBe(false);
    expect(d.querySelector('p')).toBeNull();
  });

  it('looks like the old Modal (same classes) and Modal is now this Dialog', async () => {
    expect(Modal).toBe(Dialog);
    await mount(); await openIt();
    expect(dialog().className).toBe('relative w-full max-w-lg rounded-xl border dark:border-panel-border border-border dark:bg-panel-surface bg-white shadow-card-hover');
    expect(dialog().parentElement.className).toBe('fixed inset-0 z-50 flex items-center justify-center px-4');
    expect(dialog().previousElementSibling.className).toBe('absolute inset-0 bg-black/50');
    expect(dialog().querySelector('h3').className).toBe('font-display font-semibold text-sm text-ink focus:outline-none');
  });

  it('closed → renders nothing', async () => {
    await act(async () => root.render(createElement(Dialog, { open: false, title: 'x', onClose: vi.fn() }, 'body')));
    expect(host.innerHTML).toBe('');
  });

  it('a field with autoFocus keeps focus (PIN box); focus still returns to the opener', async () => {
    await mount({ autoFocusField: true }); await openIt();
    expect(document.activeElement).toBe(document.getElementById('name'));
    await key('Escape');
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(document.getElementById('trigger'));
  });

  it('Tab inside a ConfirmDialog on top stays in the confirm', async () => {
    await mount({ withConfirm: true }); await openIt();
    await act(async () => { api.setAsk(true); });
    const confirmBox = document.querySelector('[role="alertdialog"]');
    expect(confirmBox.contains(document.activeElement)).toBe(true);   // Cancel
    await key('Tab');                                                 // Cancel → Confirm (browser move, no wrap)
    expect(confirmBox.contains(document.activeElement)).toBe(true);
    await key('Tab', { shiftKey: true });
    expect(confirmBox.contains(document.activeElement)).toBe(true);
  });

  it('React StrictMode (dev), box mounted only while open (like the holiday box): focus returns to the opener', async () => {
    await act(async () => root.render(createElement(StrictMode, null, createElement(Harness, { mountOnOpen: true }))));
    for (let i = 0; i < 2; i++) {
      await openIt();
      expect(dialog().contains(document.activeElement)).toBe(true);
      await key('Escape');
      expect(dialog()).toBeNull();
      expect(document.activeElement).toBe(document.getElementById('trigger'));
    }
  });

  it('Esc while composing text (IME) does not close the dialog', async () => {
    await mount(); await openIt();
    await key('Escape', { isComposing: true });
    expect(dialog()).not.toBeNull();
  });
});

describe('useConfirm', () => {
  let ask; let dialogEl;
  function Page() { [dialogEl, ask] = useConfirm(); return dialogEl; }
  it('a second question answers the first with "no"; the page going away answers "no"', async () => {
    await act(async () => root.render(createElement(Page)));
    let first; let second;
    await act(async () => { first = ask({ title: 'One?' }); });
    await act(async () => { second = ask({ title: 'Two?' }); });
    await expect(first).resolves.toBe(false);
    expect(document.querySelector('[role="alertdialog"] h2').textContent).toBe('Two?');
    await act(async () => root.render(createElement('div')));
    await expect(second).resolves.toBe(false);
  });
});
