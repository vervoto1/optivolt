// Leaving the page: he closes it, goes back, reloads, or picks something else in the menu of Home
// Assistant. A number he was still typing counts then, and what is sent from there on has to outlive the page.
import { finishTyping } from './form-save.js';

let isLeft = false;
export const isPageLeft = () => isLeft;
/** Resolves when the page is left: no answer reaches it any more. */
export const whenPageIsLeft = new Promise((resolve) => {
  globalThis.addEventListener?.('pagehide', () => {
    isLeft = true;
    finishTyping();
    resolve();
  });
});

// A page that comes back from the cache of the browser has missed the answers since then.
globalThis.addEventListener?.('pageshow', ({ persisted }) => { if (persisted) location.reload(); });
