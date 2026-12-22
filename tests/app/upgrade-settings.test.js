// @vitest-environment jsdom
// Settings written by 0.7.89, which knows neither the alarm's phone service nor the moment the
// "ready by" was set, opened on the real page and saved from it, with the server's own validation.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getElements } from '../../app/src/ui-binding.js';
import { hydrateUI, snapshotUI } from '../../app/src/state.js';
import { mergeSettings, normalizeSettings, sanitizeSettingsResponse, validateSettingsPatch } from '../../api/services/settings-schema.ts';
import defaultSettings from '../../api/defaults/default-settings.json';

const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../app/index.html'), 'utf8');

/** A house on 0.7.89: every controller on, limits as the page of 0.7.89 stored them. */
function settingsOf0789() {
  const { planAlarmNotifyService: _new, ...defaults } = structuredClone(defaultSettings);
  return {
    ...defaults,
    autoCalculate: { enabled: true, intervalMinutes: 5, updateData: true, writeToVictron: true },
    evEnabled: true,
    evDepartureTime: '09:00',
    evDepartureDay: 'today',
    shoreOptimizer: { ...defaults.shoreOptimizer, enabled: false, dryRun: false, minShoreA: 0, maxShoreA: 25 },
    batteryChargeControl: {
      enabled: true, dryRun: false, controlIntervalSeconds: 10, emergencyVoltage: 3.64, reduceVoltage: 3.5,
      restoreVoltage: 3.4, stabilizationSeconds: 30, currentLevels: [400, 180, 50],
    },
  };
}

/** What POST /settings does with a patch. */
function save(previous, patch) {
  validateSettingsPatch(patch);
  return normalizeSettings(mergeSettings(previous, patch), { savingPatch: patch, previous });
}

describe('settings of 0.7.89 on the page of this version', () => {
  let els;
  let loaded;

  beforeEach(() => {
    document.documentElement.innerHTML = html.replace(/^<!doctype html>/i, '');
    els = getElements();
    loaded = normalizeSettings(settingsOf0789());
    hydrateUI(els, sanitizeSettingsResponse(loaded));
  });

  afterEach(() => { document.documentElement.innerHTML = '<head></head><body></body>'; });

  it('load without a change to what the house runs on', () => {
    const { currentLevels, ...limiter } = loaded.batteryChargeControl;
    expect(limiter).toMatchObject({ enabled: true, emergencyVoltage: 3.64, reduceVoltage: 3.5, restoreVoltage: 3.4 });
    expect(currentLevels.filter(level => level > 0)).toEqual([400, 180, 50]);
    expect(loaded.shoreOptimizer).toMatchObject({ enabled: false, minShoreA: 0, maxShoreA: 25 });
    expect(loaded).toMatchObject({ evDepartureTime: '09:00', evDepartureDay: 'today' });
    expect(loaded).not.toHaveProperty('evDepartureSetAtMs');
  });

  it('every field saves with the value the page shows, alone and all together', () => {
    const form = snapshotUI(els);
    expect(Object.keys(form).length).toBeGreaterThan(50);
    for (const [key, value] of Object.entries(form)) {
      expect(save(loaded, { [key]: value })[key], key).toEqual(save(loaded, form)[key]);
    }
    const saved = save(loaded, form);
    for (const key of ['autoCalculate', 'batteryChargeControl', 'shoreOptimizer', 'evDepartureTime', 'evDepartureDay']) {
      expect(saved[key], key).toEqual(loaded[key]);
    }
  });

  it('the new settings survive a save and a load, and an unrelated save', () => {
    els.planAlarmNotifyService.value = 'notify.mobile_app_phone';
    const stored = { ...save(loaded, { planAlarmNotifyService: snapshotUI(els).planAlarmNotifyService }), evDepartureSetAtMs: 1_797_000_000_000 };
    const reloaded = normalizeSettings(JSON.parse(JSON.stringify(stored)));
    expect(reloaded).toMatchObject({ planAlarmNotifyService: 'notify.mobile_app_phone', evDepartureSetAtMs: 1_797_000_000_000 });
    expect(save(reloaded, { idleDrain_W: 60 })).toMatchObject({
      idleDrain_W: 60, planAlarmNotifyService: 'notify.mobile_app_phone', evDepartureSetAtMs: 1_797_000_000_000,
    });
  });
});
