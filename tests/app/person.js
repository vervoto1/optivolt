// What a person does in a field, with the events a browser gives for it. A number counts once he is
// done with the field: he leaves it, or presses Enter.

/** Type `text` over what a field holds, or empty it. The cursor stays in the field. */
export function typeIn(el, text) {
  el.focus();
  el.value = text;
  el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: text === '' ? 'deleteContentBackward' : 'insertText' }));
}

/** Leave a field that was typed in: `change`, and then `blur`. */
export function leave(el) {
  el.dispatchEvent(new Event('change', { bubbles: true }));
  el.blur();
}

/** Change a control and be done with it. */
export function edit(el, value) {
  if (el.matches('input[type="number"], [data-number-list]')) {
    typeIn(el, value);
    leave(el);
    return;
  }
  if (el.type === 'checkbox') el.checked = value;
  else el.value = value;
  el.dispatchEvent(new Event(el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}
