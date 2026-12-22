// The red bar for settings saves that were refused or failed. It sits outside
// the tabs, so it shows on each of them. More than one form saves settings;
// each sets and clears only its own message.
const messagesByBar = new WeakMap();

/** Show why `form`'s last save did not reach the server, or clear it (`error` null). */
export function showSaveStatus(bar, form, error) {
  if (!bar) return;
  const messages = messagesByBar.get(bar) ?? new Map();
  messagesByBar.set(bar, messages);
  if (error == null) messages.delete(form);
  else messages.set(form, error);
  bar.textContent = messages.size === 0 ? "" : `Settings not saved: ${[...messages.values()].join("; ")}`;
  bar.hidden = messages.size === 0;
}
