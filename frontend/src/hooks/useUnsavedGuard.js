import { useEffect } from 'react';

export const UNSAVED_MESSAGE = 'You have changes that are not saved. Leave this page and lose them?';

// Kept in an object so tests can replace the prompt.
export const guardPrompt = { confirm: (msg) => window.confirm(msg) };

/**
 * While `dirty` is true: the browser asks before closing / reloading the tab (beforeunload), and a
 * click on an in-app link asks first (the app uses <BrowserRouter>, which has no useBlocker).
 * A "no" stops the click before React Router sees it. Programmatic navigate() is not stopped, so the
 * page's own "Submit → open the evaluation" still works.
 */
export function useUnsavedGuard(dirty, message = UNSAVED_MESSAGE) {
  useEffect(() => {
    if (!dirty) return undefined;
    const onBeforeUnload = (e) => { e.preventDefault(); e.returnValue = message; return message; };
    const onClick = (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const a = e.target?.closest?.('a[href]');
      if (!a || (a.target && a.target !== '_self') || a.hasAttribute('download')) return;
      if (!guardPrompt.confirm(message)) { e.preventDefault(); e.stopPropagation(); }
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    document.addEventListener('click', onClick, true);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      document.removeEventListener('click', onClick, true);
    };
  }, [dirty, message]);
}
