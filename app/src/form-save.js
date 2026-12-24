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

const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Whether `field` has the same value in two configs. */
export const isSameField = (a, b, field) => same(readField(a, field), readField(b, field));

/**
 * What a form showed, per field, when it was last filled with stored values or saved. This is read
 * back from the form, not taken from what was stored: filling and reading can round or trim.
 */
export function createShownValues() {
  const shown = new Map();
  // Fields whose stored value the form reads as another one: a choice that is not in the list, a
  // number below the minimum, or nothing stored.
  const unlike = new Set();
  const stored = new Map(); // what the server last said, per field
  /** The fields of `config`, as read from the form now, that a person changed. Unknown counts as changed. */
  const changed = (config) => fieldsOf(config)
    .filter((field) => !shown.has(field) || !same(shown.get(field), readField(config, field)));
  return {
    changed,
    /** What is stored in `field`, as far as the page has heard. */
    storedValue: (field) => stored.get(field),
    /** The server says that `settings` are stored. */
    hear(settings, fields = fieldsOf(settings)) {
      for (const field of fields) stored.set(field, readField(settings, field));
    },
    /** The changed fields, and those the form has no usable value for any more (e.g. a cleared number). */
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
    /** Send `fields` with the next save whatever they hold. */
    forget(fields) {
      for (const field of fields) shown.delete(field);
    },
    /**
     * Somebody edited the controls of `fields`. Where the form could not show the stored value, that
     * is a change whatever they hold now: it may be just what the form took the stored value for.
     */
    edited(fields) {
      for (const field of fields) if (unlike.has(field)) shown.delete(field);
    },
    /** `config` with `field`, a field of a block, as the form showed it. */
    withShown(config, field) {
      const [key, name] = field.split('.');
      return { ...config, [key]: { ...config[key], [name]: shown.get(field) } };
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
  const shown = createShownValues();
  let running = null; // the last save, until it is done
  let watching = false;

  function watchEdits() {
    if (watching) return;
    watching = true;
    const onEdit = ({ target }) => shown.edited(Object.keys(controls).filter((field) => controls[field] === target.id));
    for (const type of ['input', 'change']) document.addEventListener(type, onEdit, true);
  }

  // Show what is stored, except where the person has an unsaved change. A control they are in
  // follows when they leave it.
  function show(stored, fields = Object.keys(controls)) {
    const form = read();
    const unsaved = new Set(shown.unsaved(form));
    const free = fields.filter((field) => {
      if (unsaved.has(field)) return false;
      const control = document.getElementById(controls[field]);
      if (!control || control !== document.activeElement) return true;
      control.addEventListener('blur', () => show(stored, [field]), { once: true });
      return false;
    });
    fill(stored, free.filter((field) => !isSameField(form, stored, field)));
    shown.remember(read(), free, stored);
  }

  async function saveNow(prepare) {
    const ready = prepare && await prepare();
    const form = read();
    const changed = shown.changed(form).filter(edited);
    let stored;
    try {
      stored = await send(form, changed, ready);
    } catch (error) {
      if (mayBeStored(error)) shown.forget(changed);
      throw error;
    }
    shown.remember(form, changed);
    if (stored) show(stored);
  }

  return {
    /** The form was filled with `stored`, or only these `fields` of it. */
    filled(stored, fields) {
      watchEdits();
      shown.remember(read(), fields, stored);
    },
    /** Somebody chose the values of `fields` with a button: save them even if the form showed them already. */
    choose: (fields) => shown.forget(fields),
    /**
     * Save after the saves before it, with the form as it is by then. `prepare` runs first when it
     * is its turn; what it resolves to is handed to `send`.
     */
    save(prepare) {
      const run = running ? running.then(() => saveNow(prepare)) : saveNow(prepare);
      const done = run.catch(() => {}).then(() => { if (running === done) running = null; });
      running = done;
      return run;
    },
  };
}
