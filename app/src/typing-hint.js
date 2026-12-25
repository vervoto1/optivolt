// "press Enter to save", at the field with a number that doesn't count yet (see form-save.js). It sits
// on the lower edge of the field, in the same parent: so it moves and goes away with the field, and the
// page stays as it is. For a screen reader the same text goes to a line of its own, once.
let field = null;
let hint = null;

/** Show the hint at `control` and nowhere else, or take it away (null). */
export function showTypingHint(control) {
  if (control === field) return; // the next key
  hint?.remove();
  field?.parentElement?.classList.remove('has-typing-hint');
  field = control;
  hint = null;
  // The number keys of a phone have no Enter, but a button that leaves the field.
  const text = window.matchMedia?.('(pointer: coarse)').matches ? 'tap Done to save' : 'press Enter to save';
  const spoken = document.getElementById('typing-status');
  if (spoken) spoken.textContent = control ? text : '';
  if (!control) return;

  hint = document.createElement('span');
  hint.className = 'typing-hint';
  hint.setAttribute('aria-hidden', 'true');
  hint.textContent = text;
  control.parentElement.classList.add('has-typing-hint');
  control.parentElement.append(hint);
  hint.style.top = `${control.offsetTop + control.offsetHeight}px`;
  // In the middle of a field that is narrower than the hint.
  hint.style.left = `${control.offsetLeft + Math.min(6, (control.offsetWidth - hint.offsetWidth) / 2)}px`;
}
