import { saveConfig } from '../config-store.js';
import { createFormSave, fillControl } from '../form-save.js';
import { showSaveStatus } from '../save-status.js';

/**
 * A card on the Predictions tab that shows one block of the settings and saves it by itself.
 * `controls` maps each field of the block to the id of its control, `read` gives the block as the
 * card shows it, `label` names it in the console.
 */
export function createSettingsCard({ key, label, defaults, controls, read }) {
  const idOf = Object.fromEntries(Object.entries(controls).map(([name, id]) => [`${key}.${name}`, id]));
  const complete = (settings) => ({ [key]: { ...defaults, ...settings?.[key] } });

  function fill(settings, fields) {
    for (const field of fields) {
      const control = document.getElementById(idOf[field]);
      if (!control) continue;
      const value = settings[key][field.slice(key.length + 1)];
      if (control.type === 'checkbox') control.checked = !!value;
      else fillControl(control, value);
    }
  }

  const form = createFormSave({
    controls: idOf,
    read: () => ({ [key]: read() }),
    fill,
    send: async (config, changed) => {
      const reply = await saveConfig(config, changed);
      return reply?.settings ? complete(reply.settings) : null;
    },
  });

  return {
    fill(settings) {
      fill(complete(settings), Object.keys(idOf));
      form.filled(settings ?? {});
    },
    async save() {
      let error = null;
      try {
        await form.save();
      } catch (err) {
        console.warn(`Failed to save ${label} settings:`, err.message);
        error = err.message;
      }
      showSaveStatus(document.getElementById('save-status'), key, error);
    },
  };
}
