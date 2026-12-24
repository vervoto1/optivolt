// Saving a form that shows a copy of stored settings. That copy gets old: another page, a phone or
// the server itself changes a setting, and an open page does not notice. So a save must not send
// what the form shows, but only what the person changed in it, put into what is stored right now.

/** A setting that is saved as one object. Each entry is a field somebody can change; a list is one field. */
export const isBlock = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

// The fields of `config`: "key", or "key.name" for each entry of a block.
const fieldsOf = (config) => Object.entries(config)
  .flatMap(([key, value]) => (isBlock(value) ? Object.keys(value).map((name) => `${key}.${name}`) : [key]));

function readField(config, field) {
  const [key, name] = field.split('.');
  return name === undefined ? config[key] : config[key]?.[name];
}

/** `config` with `value` in `field`. */
function withField(config, field, value) {
  const [key, name] = field.split('.');
  return { ...config, [key]: name === undefined ? value : { ...config[key], [name]: value } };
}

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Whether `field` has the same value in two configs. */
export const isSameField = (a, b, field) => same(readField(a, field), readField(b, field));

// A number field, or a list of numbers (`data-number-list`).
const isNumberField = (control) => !!control?.matches?.('input[type="number"], [data-number-list]');

// Such a field with nothing in it. A browser also calls a number field empty while it holds no number
// yet, such as a minus sign. That is no value, but somebody who is about to type one: it is never
// saved, whoever reads the form gets what is stored (see textOf), and the field shows that again once
// the person leaves it.
export const isEmptyNumber = (control) => isNumberField(control) && !/[^\s,]/.test(control.value);

const heldTexts = new WeakMap(); // for each number field: what it has held since the page last wrote in it

/**
 * Run `write`, by which the page puts values in `controls`. A browser can still undo what was typed
 * or deleted before that, and then puts the old text next to the new number: 18000 becomes
 * 1800018000. So it has to forget those steps. It does when the field changes its type, which also
 * moves the caret to the front: a field that somebody is in only gets the check of undos below.
 */
export function fillControls(controls, write) {
  const before = controls.filter(isNumberField).map((control) => [control, control.value]);
  write();
  for (const [control, text] of before) {
    const isNew = control.value !== text;
    if (isNew && control !== document.activeElement) {
      const { type } = control;
      control.type = type === 'text' ? 'search' : 'text';
      control.type = type;
    }
    if (isNew || !heldTexts.has(control)) heldTexts.set(control, [control.value]);
    window.addEventListener('input', checkUndo, true); // before every other listener; added only once
  }
}

/** Put `value` in one control (see fillControls). */
export const fillControl = (control, value) => fillControls([control], () => { control.value = value; });

// For a browser that kept those steps: an undo or redo can only bring back what the field has held
// since the page wrote in it. Anything else is a mix that nobody typed, and no edit.
function checkUndo(event) {
  const { target, inputType } = event;
  const held = heldTexts.get(target);
  if (!held) return;
  if (!/^history/.test(inputType) || held.includes(target.value)) {
    held.push(target.value);
    return;
  }
  target.value = held.at(-1);
  event.stopImmediatePropagation();
}

const storedTexts = new WeakMap(); // for each control of a form: what is stored
/** What `control` holds, or what is stored when it is a number field that was emptied. */
export const textOf = (control) => (isEmptyNumber(control) ? storedTexts.get(control) : control?.value);

/**
 * What a form showed, per field, when it was last filled with stored values or saved. This is read
 * back from the form, not taken from what was stored: filling and reading can round or trim.
 * `controlsOf(field)` lists the controls of a field that can be emptied without that meaning something.
 */
export function createShownValues(controlsOf) {
  const shown = new Map();
  // Fields whose stored value the form reads as another one: a choice that is not in the list, a
  // number below the minimum, or nothing stored.
  const unlike = new Set();
  const stored = new Map(); // what the server last said, per field
  // Fields of which that may be old: a save got no answer, or the settings could not be read.
  const unsure = new Set();
  let underWay = []; // the fields of a save that has no answer yet
  const isEmptied = (field) => controlsOf(field).some(isEmptyNumber);
  /** The fields of `config`, as read from the form now, that a person changed. Unknown counts as changed. */
  const changed = (config) => fieldsOf(config)
    .filter((field) => !isEmptied(field) && (!shown.has(field) || !same(shown.get(field), readField(config, field))));
  return {
    changed,
    isEmptied,
    /** Whether `field` was emptied and the page can't know what to put back: only the server can tell. */
    isLost: (field) => isEmptied(field) && (unsure.has(field) || underWay.includes(field)),
    /** A save of `fields` starts, or has ended (none). Only one runs at a time. */
    saving(fields) {
      underWay = fields;
    },
    /** What is stored in `field`, as far as the page has heard. */
    storedValue: (field) => stored.get(field),
    /** The server says that `settings` are stored. Empty settings: they could not be read. */
    hear(settings, fields = fieldsOf(settings)) {
      const isRead = Object.keys(settings).length > 0;
      for (const field of fields) {
        const value = readField(settings, field);
        stored.set(field, value);
        if (isRead) unsure.delete(field);
        else unsure.add(field);
        for (const control of controlsOf(field)) if (control) storedTexts.set(control, String(value ?? ''));
      }
    },
    /** `config` with `fields` as they are stored, as far as they are. */
    withStored: (config, fields) => fields.filter((field) => stored.get(field) !== undefined)
      .reduce((result, field) => withField(result, field, stored.get(field)), config),
    /** `config` with `field` as the form showed it. */
    withShown: (config, field) => withField(config, field, shown.get(field)),
    /** The changed fields, and those the form has no usable value for any more (e.g. a list with a typo). */
    unsaved(config) {
      const present = new Set(fieldsOf(config));
      return [...changed(config), ...[...shown.keys()].filter((field) => !present.has(field))];
    },
    /** `from` is what the form was filled with; leave it out when `config` itself was stored. */
    remember(config, fields = fieldsOf(config), from = config) {
      for (const field of fields) {
        shown.set(field, readField(config, field));
        if (isSameField(config, from, field)) unlike.delete(field);
        else unlike.add(field);
      }
    },
    /** Send `fields` with the next save whatever they hold: it isn't known what is stored. */
    forget(fields) {
      for (const field of fields) {
        shown.delete(field);
        unsure.add(field);
      }
    },
    /**
     * Somebody edited the controls of `fields`. Where the form could not show the stored value, that
     * is a change whatever they hold now: it may be just what the form took the stored value for.
     */
    edited(fields) {
      for (const field of fields) if (unlike.has(field)) shown.delete(field);
    },
  };
}

/**
 * What to send for the keys of `form`: complete blocks as `stored` has them now, with the `changed`
 * fields from the form. What the server doesn't have is taken from the form too.
 */
export function putChanges(stored, form, changed) {
  const result = {};
  for (const [key, value] of Object.entries(form)) {
    const now = stored?.[key];
    // `now` twice: it wins over the form, and its order of fields is kept.
    result[key] = isBlock(value) ? { ...now, ...value, ...now } : now ?? value;
  }
  for (const field of changed) {
    const [key, name] = field.split('.');
    if (name === undefined) result[key] = form[key];
    else result[key][name] = form[key][name];
  }
  return result;
}

/** The error of a save that stopped before anything was sent, because what is stored could not be read. */
export const notSent = (error) => Object.assign(new Error(error.message), { notSent: true });

/** Whether the server may have stored a save that ended in `error`: it did not refuse it, and it was sent. */
export const mayBeStored = (error) => error?.status !== 400 && !error?.notSent;

/**
 * The saving of a form that does it by itself. `controls` maps each field to the id of its control;
 * `read()` gives the form as it is; `fill(stored, fields)` puts these fields of `stored` in it;
 * `send(form, changed, ready)` saves, and resolves to what is stored now (nothing if the server
 * doesn't say); `edited(field)` tells whether a change in the form can be the person's.
 */
export function createFormSave({ controls, read, fill, send, edited = () => true }) {
  const all = Object.keys(controls);
  const shown = createShownValues((field) => [document.getElementById(controls[field])]);
  let running = null; // the last save, until it is done
  let watching = false;
  let justEmptied = false; // the last edit emptied a number field

  function watchEdits() {
    if (watching) return;
    watching = true;
    const onEdit = ({ target }) => {
      const fields = all.filter((field) => controls[field] === target.id);
      if (fields.length === 0) return;
      shown.edited(fields);
      justEmptied = fields.some(shown.isEmptied);
      if (justEmptied) target.addEventListener('blur', () => refill(fields.filter(shown.isEmptied)), { once: true });
    };
    for (const type of ['input', 'change']) document.addEventListener(type, onEdit, true);
  }

  // Show what is stored, except where the person has an unsaved change. A control they are in
  // follows when they leave it.
  function refill(fields, stored = shown.withStored(read(), all)) {
    if (fields.length === 0) return;
    const form = read();
    const unsaved = new Set(shown.unsaved(form));
    const free = fields.filter((field) => {
      if (unsaved.has(field) || shown.isLost(field)) return false;
      const control = document.getElementById(controls[field]);
      if (!control || control !== document.activeElement) return true;
      control.addEventListener('blur', () => refill([field]), { once: true });
      return false;
    });
    fill(stored, free.filter((field) => shown.isEmptied(field) || !isSameField(form, stored, field)));
    shown.remember(read(), free, stored);
  }

  function show(stored) {
    shown.hear(stored, all);
    refill(all, stored);
  }

  async function saveNow(ready) {
    const form = read();
    const changed = shown.changed(form).filter(edited);
    refill(all.filter(shown.isEmptied));
    // An emptied number is nothing to save, unless only the server can tell what to put back.
    if (justEmptied && changed.length === 0 && !all.some(shown.isLost)) return;
    let stored;
    shown.saving(changed);
    try {
      stored = await send(form, changed, ready);
    } catch (error) {
      if (mayBeStored(error)) shown.forget(changed);
      throw error;
    } finally {
      shown.saving([]);
    }
    shown.hear(form, changed);
    shown.remember(form, changed);
    if (stored) show(stored);
  }

  return {
    /** The form was filled with `stored`, or only these `fields` of it. */
    filled(stored, fields) {
      watchEdits();
      shown.hear(stored, fields ?? all);
      shown.remember(read(), fields, stored);
    },
    /** Somebody chose the values of `fields` with a button: save them even if the form showed them already. */
    choose: (fields) => shown.forget(fields),
    /**
     * Save after the saves before it, with the form as it is by then. `prepare` runs first when it
     * is its turn; what it resolves to is handed to `send`.
     */
    save(prepare) {
      const start = () => (prepare ? prepare().then(saveNow) : saveNow());
      const run = running ? running.then(start) : start();
      const done = run.catch(() => {}).then(() => { if (running === done) running = null; });
      running = done;
      return run;
    },
  };
}
