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
import { initAdaptiveLearning } from '../../app/src/predictions/adaptive-learning.js';
import { initAutoSelect } from '../../app/src/predictions/auto-select.js';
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
    ['bccEmergency', '0', 'batteryChargeControl.emergencyVoltage (0) must be between 2.5 and 3.65 V'],
    ['bccRestore', '3.6', 'batteryChargeControl.restoreVoltage (3.6) must be below batteryChargeControl.reduceVoltage (3.5)'],
    ['shoreOptMaxShoreA', '0', 'shoreOptimizer.maxShoreA (0) must be above shoreOptimizer.minShoreA (0)'],
    ['shoreOptMinShoreA', '40', 'shoreOptimizer.minShoreA (40) must be between 0 and 25 A'],
    ['maxsoc', '5', 'maxSoc_percent (5) must not be below minSoc_percent (20)'],
    ['etaD', '0', 'dischargeEfficiency_percent must be a number between 1 and 100'],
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

// Two cards on the Predictions tab post their settings themselves instead of through the
// controller. A refusal there used to go to the console only, so the card looked saved.
describe('the settings cards on the Predictions tab', () => {
  let answer;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    answer = () => ({ ok: true, status: 200, text: async () => JSON.stringify({ settings: {} }) });
    vi.stubGlobal('fetch', vi.fn(async (url, { method } = {}) => (method === 'POST'
      ? answer(url)
      : { ok: true, status: 200, text: async () => '{}' })));
    await initAdaptiveLearning();
    await initAutoSelect();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function edit(id, value) {
    const el = document.getElementById(id);
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(700);
  }
  const refuse = (error) => () => ({ ok: false, status: 400, text: async () => JSON.stringify({ error }) });

  it.each([
    ['adaptive-min-days', '5'],
    ['autosel-window-days', '14'],
  ])('%s: a refused save shows in the bar until it is saved', async (id, value) => {
    answer = refuse('refused by the server');
    await edit(id, value);
    expect(bar().hidden).toBe(false);
    expect(bar().textContent).toBe('Settings not saved: refused by the server');

    answer = () => ({ ok: true, status: 200, text: async () => '{}' });
    await edit(id, value);
    expect(bar().hidden).toBe(true);
    expect(bar().textContent).toBe('');
  });

  it('keeps a refusal on the bar while another form saves', async () => {
    answer = refuse('card refused');
    await edit('adaptive-min-days', '5');
    const saved = controller.persistConfig();
    await vi.advanceTimersByTimeAsync(1000);
    await saved;
    expect(bar().textContent).toBe('Settings not saved: card refused');

    const typed = type('bccReduce', '35');
    await vi.advanceTimersByTimeAsync(1000);
    await typed;
    expect(bar().textContent).toContain('card refused; batteryChargeControl.reduceVoltage (35)');
  });
});
