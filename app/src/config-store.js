import { fetchStoredSettings, saveStoredSettings } from "./api/api.js";
import { notSent, onlyFields, putChanges } from "./form-save.js";
import { whenPageIsLeft } from "./page-left.js";

// Load exactly what the API has; do not merge client defaults anymore.
export async function loadInitialConfig() {
  try {
    const data = await fetchStoredSettings();
    // If /settings doesn’t exist yet, handler returns server defaults.
    // Otherwise, it’s the user’s persisted snapshot.
    return { config: data || {}, source: "api" };
  } catch (error) {
    console.error("Failed to load settings from API", error);
    // Stay minimal: return empty config; inputs keep their HTML values/placeholders.
    return { config: {}, source: "api-error" };
  }
}

// Pairs of batteryBalanceControl, low and high. The server does not refuse a wrong order as it does
// for the charge limiter, but raises the high one, and with it a threshold that nobody touched.
const BALANCE_ORDER = [
  ["bottomFloor", "bottomTop"], ["bottomTop", "topStart"], ["topStart", "topCap"], ["topStart", "criticalHighVoltage"],
];

function refuseBalanceOrder({ batteryBalanceControl: block }, changed) {
  for (const [low, high] of block ? BALANCE_ORDER : []) {
    if (!(block[low] > block[high])) continue;
    const say = (key) => `batteryBalanceControl.${key} (${block[key]})`;
    const message = changed.includes(`batteryBalanceControl.${low}`)
      ? `${say(low)} must not be above ${say(high)}`
      : `${say(high)} must not be below ${say(low)}`;
    throw Object.assign(new Error(message), { status: 400 });
  }
}

// The form keeps what it can't read as text (see parseLevels in state.js).
function refuseUnreadableLevel({ batteryChargeControl: block }) {
  const part = block?.currentLevels?.find((level) => typeof level === "string");
  if (part === undefined) return;
  throw Object.assign(new Error(`batteryChargeControl.currentLevels: "${part}" is not a number of 0 or higher`), { status: 400 });
}

/**
 * Save `config`, settings keys with their value on this page. Resolves to the
 * server's reply, `{ message, settings }`, where `settings` is the stored
 * result after the server merged and normalised the patch.
 *
 * `changed` names the fields to save when `config` holds a block (see
 * form-save.js): the rest of a block is what the server has at this moment.
 * The block is still sent complete, because a server that fills gaps with
 * defaults must not get any. An error of the save then has the settings that
 * were read as `stored`.
 *
 * A page that is left can't wait for that read. It sends only the fields: the
 * server puts them into the block as it has it then.
 */
export async function saveConfig(config, changed) {
  if (!changed) return saveStoredSettings(config);
  let stored;
  try {
    stored = await Promise.race([fetchStoredSettings({ strict: true }), whenPageIsLeft]);
  } catch (error) {
    throw notSent(error);
  }
  try {
    const complete = stored ? putChanges(stored, config, changed) : config;
    refuseBalanceOrder(complete, changed);
    refuseUnreadableLevel(complete);
    return await saveStoredSettings(stored ? complete : onlyFields(config, changed));
  } catch (error) {
    throw Object.assign(error, { stored });
  }
}
