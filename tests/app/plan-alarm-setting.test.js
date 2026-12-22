// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getElements, wireGlobalInputs } from '../../app/src/ui-binding.js';
import { hydrateSettingsKeys, hydrateUI, settingsKeysForElement, snapshotUI } from '../../app/src/state.js';
import { createOptimizerController } from '../../app/src/optimizer-controller.js';

describe('alarm phone message on the settings page', () => {
  let els;
  let input;
  let saveConfig;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const html = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../app/index.html'), 'utf8');
    document.documentElement.innerHTML = html.replace(/^<!doctype html>/i, '');
    els = getElements();
    input = document.getElementById('plan-alarm-notify-service');
    hydrateUI(els, { planAlarmNotifyService: 'notify.old_phone', isAddon: true });
    saveConfig = vi.fn(async (patch) => ({ settings: patch }));
    const noop = () => {};
    const optimizer = createOptimizerController({
      els, services: { saveConfig, snapshotUI, settingsKeysForElement, hydrateSettingsKeys },
    });
    wireGlobalInputs(els, { onInput: optimizer.queuePersistSnapshot, onRun: noop, updateTerminalCustomUI: noop });
    optimizer.trackSettingsEdits(document);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.documentElement.innerHTML = '<head></head><body></body>';
  });

  async function type(value) {
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.advanceTimersByTimeAsync(1000);
  }

  it('shows the stored service, also in the add-on, with one line of explanation', () => {
    expect(input.value).toBe('notify.old_phone');
    expect(input.closest('[hidden]')).toBeNull();
    expect(input.closest('label').textContent).toContain('Leave empty for only the notification in Home Assistant.');
  });

  it('saves only this field', async () => {
    await type(' notify.new_phone ');
    expect(saveConfig.mock.calls).toEqual([[{ planAlarmNotifyService: 'notify.new_phone' }]]);
  });

  it('can be emptied', async () => {
    await type('');
    expect(saveConfig.mock.calls).toEqual([[{ planAlarmNotifyService: '' }]]);
  });

  it('shows why the server refused a name', async () => {
    saveConfig.mockRejectedValue(Object.assign(new Error('planAlarmNotifyService must be empty or a notify service'), { status: 400 }));
    await type('light.turn_on');
    expect(els.status.textContent).toBe('Settings error: planAlarmNotifyService must be empty or a notify service');
    expect(els.status.className).toContain('text-red-600');
  });
});
