/**
 * Modal keyboard handling (0d PR 2b): Esc closes, Tab stays inside — but a ConfirmDialog open on
 * top of a Modal (Agents → Edit → Switch off) keeps its own keys: Esc cancels only the confirm.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import Modal from '../Modal.jsx';
import ConfirmDialog from '../ConfirmDialog.jsx';

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
let root, el;
const mount = async (node) => { el = document.createElement('div'); document.body.appendChild(el); await act(async () => { root = createRoot(el); root.render(node); }); };
const key = async (k, shiftKey = false) => act(async () => { document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true })); });
afterEach(() => { act(() => root?.unmount()); el?.remove(); });

describe('Modal keys', () => {
  it('Esc closes; focus starts on the first field', async () => {
    const onClose = vi.fn();
    await mount(h(Modal, { open: true, title: 'T', onClose }, h('input', { id: 'f1' })));
    expect(document.activeElement.id).toBe('f1');
    await key('Escape');
    expect(onClose).toHaveBeenCalledTimes(1);
  });
  it('a ConfirmDialog on top: Esc cancels only the confirm, the Modal stays open', async () => {
    const onClose = vi.fn(); const onCancel = vi.fn();
    await mount(h('div', null,
      h(Modal, { open: true, title: 'Edit', onClose }, h('input', { id: 'f1' })),
      h(ConfirmDialog, { open: true, title: 'Switch off?', body: 'x', onConfirm: vi.fn(), onCancel })));
    await key('Escape');
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
  });
});
