// @vitest-environment jsdom
// A refused settings save must be visible where the user is typing. The status line sits
// on the Optimizer tab, so on the Settings and EV tabs a refusal used to show nothing.
// Real page, real form code and the server's own validation.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getElements } from '../../app/src/ui-binding.js';
import { hydrateUI } from '../../app/src/state.js';
import { createOptimizerController } from '../../app/src/optimizer-controller.js';
import {
  mergeSettings, normalizeSettings, sanitizeSettingsResponse, validateSettingsPatch,
} from '../../api/services/settings-schema.ts';
import defaultSettings from '../../api/defaults/default-settings.json';

const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../app/index.html'), 'utf8');

let els;
let server;
let controller;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  document.documentElement.innerHTML = html.replace(/^<!doctype html>/i, '');
  els = getElements();
  server = { settings: normalizeSettings(defaultSettings), online: true };
  hydrateUI(els, server.settings);
  controller = createOptimizerController({
    els,
    services: {
      debounce: (fn) => Object.assign(() => fn(), { cancel() {} }),
      requestRemoteSolve: vi.fn().mockResolvedValue({ rows: [], summary: {} }),
      saveConfig: async (patch) => {
        if (!server.online) throw new Error('Failed to fetch');
        try {
          validateSettingsPatch(patch);
          const previous = server.settings;
          server.settings = normalizeSettings(mergeSettings(previous, patch), { savingPatch: patch, previous });
        } catch (err) {
          throw Object.assign(new Error(err.message), { status: err.statusCode });
        }
        return { settings: sanitizeSettingsResponse(server.settings) };
      },
    },
  });
  controller.trackSettingsEdits(document);
});

afterEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>';
  vi.restoreAllMocks();
});

async function type(name, value) {
  els[name].value = value;
  els[name].dispatchEvent(new Event('input', { bubbles: true }));
  await controller.persistConfig();
}

const bar = () => document.getElementById('save-status');

describe('a refused settings save on the real page', () => {
  it('has a message bar outside every tab, hidden until it is needed', () => {
    expect(bar().closest('[role="tabpanel"]')).toBeNull();
    expect(bar().hidden).toBe(true);
    expect(bar().getAttribute('role')).toBe('alert');
  });

  it.each([
    ['bccReduce', '35', 'batteryChargeControl.reduceVoltage (35) must be between 2.5 and 3.65 V'],
    ['bccEmergency', '', 'batteryChargeControl.emergencyVoltage (0) must be between 2.5 and 3.65 V'],
    ['bccRestore', '3.6', 'batteryChargeControl.restoreVoltage (3.6) must be below batteryChargeControl.reduceVoltage (3.5)'],
    ['shoreOptMaxShoreA', '', 'shoreOptimizer.maxShoreA (0) must be above shoreOptimizer.minShoreA (0)'],
    ['shoreOptMinShoreA', '40', 'shoreOptimizer.minShoreA (40) must be between 0 and 25 A'],
    ['maxsoc', '5', 'maxSoc_percent (5) must not be below minSoc_percent (20)'],
    ['etaD', '', 'dischargeEfficiency_percent must be a number between 1 and 100'],
    ['evMinChargeCurrent', '99', 'evMinChargeCurrent_A (99) must not be above evMaxChargeCurrent_A (16)'],
    ['rebalanceHoldHours', '40', 'rebalanceHoldHours must be a number between'],
    ['haUrl', 'http://ha', 'haUrl must be a Home Assistant websocket URL'],
  ])('%s = "%s" shows the server\'s message and stores nothing', async (field, value, message) => {
    const stored = structuredClone(server.settings);
    const before = els[field].value;

    await type(field, value);

    expect(bar().hidden).toBe(false);
    expect(bar().textContent).toContain('not saved');
    expect(bar().textContent).toContain(message);
    expect(server.settings).toEqual(stored);

    await type(field, before);
    expect(bar().hidden).toBe(true);
    expect(bar().textContent).toBe('');
  });

  it('stays up while other fields save, and after a solve', async () => {
    await type('bccReduce', '35');
    await type('idleDrain', '55');
    expect(server.settings.idleDrain_W).toBe(55);
    expect(bar().hidden).toBe(false);
    await controller.onRun();
    expect(bar().textContent).toContain('batteryChargeControl.reduceVoltage (35)');
  });

  it('also shows a save that never reached the server', async () => {
    server.online = false;
    await type('idleDrain', '55');
    expect(bar().textContent).toContain('Failed to fetch');
    server.online = true;
    await controller.persistConfig();
    expect(bar().hidden).toBe(true);
    expect(server.settings.idleDrain_W).toBe(55);
  });
});
