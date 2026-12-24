// @vitest-environment jsdom
// Somebody who empties a number field is about to type another number. Until then there is nothing to
// save: not 0, and not a default. The stored number comes back when he leaves the field.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { hydrateUI, snapshotUI } from '../../app/src/state.js';
import { initOptimizerQuickSettings } from '../../app/src/optimizer-quick-settings.js';
import { fakeServer, openPage, pageHtml, store } from './settings-pages.js';
import defaultSettings from '../../api/defaults/default-settings.json';

// Something else than 0 and than the defaults in every number field, with room on both sides.
const HOUSE = {
  stepSize_m: 30, batteryCapacity_Wh: 35000, minSoc_percent: 21, maxSoc_percent: 88, maxChargePower_W: 15200, maxDischargePower_W: 15100,
  maxGridImport_W: 18000, maxGridExport_W: 17000, chargeEfficiency_percent: 96, dischargeEfficiency_percent: 94, inverterEfficiency_percent: 93,
  batteryCost_cent_per_kWh: 1.5, idleDrain_W: 51, terminalSocValuation: 'custom', terminalSocCustomPrice_cents_per_kWh: 7, rebalanceHoldHours: 4,
  evMinChargeCurrent_A: 7, evMaxChargeCurrent_A: 15, evBatteryCapacity_kWh: 77, evChargeEfficiency_percent: 91, evTargetSoc_percent: 81,
  evMinSoc_percent: 12, evDeferMinSoc_percent: 22, evMaxPrice_cents_per_kWh: 23, evOpportunisticLevel_percent: 85, evOpportunisticType2Level_percent: 95,
  evLowPriceChargingLevel_cents_per_kWh: 3, evLowSocChargingLevel_percent: 18, evControlIntervalSeconds: 45,
  ...block('autoCalculate', { enabled: true, intervalMinutes: 5 }),
  ...block('batteryChargeControl', { enabled: true, dryRun: false, controlIntervalSeconds: 11, emergencyVoltage: 3.62, reduceVoltage: 3.51, restoreVoltage: 3.41, stabilizationSeconds: 31, currentLevels: [300, 100, 0] }),
  ...block('batteryBalanceControl', { enabled: true, dryRun: false, controlIntervalSeconds: 31, highCurrentThreshold_A: 51, tightTrigger: 0.011, looseTrigger: 0.021, step: 0.051, topCap: 3.56, criticalHighVoltage: 3.561, topStart: 3.46, bottomTop: 3.38, bottomFloor: 2.6, maxWarnVoltage: 3.61 }),
  ...block('shoreOptimizer', { tickMs: 4000, stepA: 0.7, minShoreA: 2, maxShoreA: 20, minChargingPowerW: 210, multiInstance: 7, acInputIndex: 2, mpptInstance: 3, batteryInstance: 513 }),
  ...block('pvCurtailment', { tickMs: 31000, minPvPowerW: 110, minGridHeadroomW: 120, negativePriceThreshold_cents_per_kWh: -2, acsystemInstance: 4 }),
  ...block('haPriceConfig', { valueMultiplier: 10 }),
  ...block('exportTariff', { fee_cents_per_kWh: 1.5, terminalTail_h: 7 }),
  ...block('extendedHorizon', { extraDays: 2, importVat_percent: 9, riskMargin_cents_per_kWh: 2, refreshMinutes: 90 }),
  ...block('dessPriceRefresh', { durationMinutes: 30 }),
};
function block(key, change) { return { [key]: { ...defaultSettings[key], ...change } }; }

let server;
let page;
const afterFocusMoved = () => new Promise((resolve) => setTimeout(resolve, 0));
const methods = () => server.requests.filter(({ path }) => path === '/settings').map(({ method }) => method);
const answer = (status, body) => ({ ok: status < 400, status, headers: new Headers(), text: async () => JSON.stringify(body) });

/** The page with a cursor. */
function open(settings, services) {
  document.documentElement.innerHTML = pageHtml;
  for (const panel of document.querySelectorAll('.panel-hidden')) panel.classList.remove('panel-hidden');
  server = fakeServer(settings);
  page = openPage(server, { doc: document, services });
}

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.stubGlobal('fetch', (...args) => server.fetch(...args));
  open(HOUSE);
});

afterEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

function focus(el) {
  el.focus();
  expect(document.activeElement).toBe(el);
}
/** As a browser does it: a changed field fires `change` when it is left. */
async function leave(el) {
  el.dispatchEvent(new Event('change', { bubbles: true }));
  el.blur();
  await afterFocusMoved();
}

// Every number field of the page that saves with the settings, found on the page. A CV threshold is two
// numbers, and empty means there: no such threshold.
const { numbers, others } = (() => {
  document.documentElement.innerHTML = pageHtml;
  const { els } = openPage(fakeServer(HOUSE));
  const isNumber = (el) => el?.matches?.('input[type="number"], #bcc-levels');
  const mine = Object.entries(els).filter(([name, el]) => isNumber(el) && !name.startsWith('cv')).map(([name]) => name);
  const known = new Set(Object.values(els).filter(isNumber).map((el) => el.id));
  return { numbers: mine, others: [...document.querySelectorAll('input[type="number"]')].map((el) => el.id).filter((id) => !known.has(id)) };
})();

/** Another number that `name` can be set to without the server changing anything else, and what is stored then. */
function another(name) {
  const el = page.els[name];
  const [old, before] = [el.value, snapshotUI(page.els)];
  const differs = (a, b) => Object.keys(a).filter((key) => JSON.stringify(a[key]) !== JSON.stringify(b[key]));
  for (const value of name === 'bccLevels' ? ['200, 0'] : [1, -1, 0.01, -0.01].map((d) => String(Number((Number(old) + d).toFixed(4))))) {
    el.value = value;
    const form = snapshotUI(page.els);
    el.value = old;
    const [key] = differs(form, before);
    let settings;
    try { settings = store(server.settings, { [key]: form[key] }); } catch { continue; }
    if (JSON.stringify(settings[key]) === JSON.stringify(form[key])) return { value, settings };
  }
  throw new Error(`no other number for ${name}`);
}

it('knows every number field of the page', () => {
  expect(numbers.length).toBeGreaterThan(55);
  // On the Predictions tab (see predictions-elsewhere.test.js), and in the dialog of a forecast adjustment, where empty is 0 W.
  expect(others.filter((id) => !/^(pred|adaptive|autosel)-/.test(id))).toEqual(['forecast-adjustment-watts']);
  expect(numbers.filter((name) => page.els[name].value === '' || Number(page.els[name].value) === 0)).toEqual([]);
});

describe.each(numbers)('%s', (name) => {
  it('emptied: nothing is saved, and the stored number comes back when the field is left', async () => {
    const el = page.els[name];
    const [before, stored] = [el.value, structuredClone(server.settings)];
    focus(el);
    page.edit(name, '');
    await page.save();
    expect(el.value).toBe(''); // he is still in it
    await page.controller.onRun(); // Recompute, with Ctrl+Enter
    await leave(el);
    expect(el.value).toBe(before);
    await page.save();
    expect(methods()).toEqual([]);
    expect(server.settings).toEqual(stored);
    expect(page.bar()).toBe('');
  });

  it('emptied and left at once: the stored number is there before any save', async () => {
    const before = page.els[name].value;
    focus(page.els[name]);
    page.edit(name, '');
    await leave(page.els[name]);
    expect(page.els[name].value).toBe(before);
    await page.save();
    expect([page.els[name].value, methods()]).toEqual([before, []]);
  });

  it('emptied, and then another number: that one is saved, as if it had been typed at once', async () => {
    const { value, settings } = another(name);
    focus(page.els[name]);
    page.edit(name, '');
    await page.save();
    page.edit(name, value);
    await page.save();
    await leave(page.els[name]);
    expect(server.settings).toEqual(settings);
    expect(page.bar()).toBe('');
  });

  it('emptied, and then another field changed: only that one is saved', async () => {
    const [before, expected] = [page.els[name].value, structuredClone(server.settings)];
    page.edit(name, '');
    for (const [control, set] of [
      ['bccDryRun', (s) => { s.batteryChargeControl.dryRun = true; }], ['bbcDryRun', (s) => { s.batteryBalanceControl.dryRun = true; }],
      ['shoreOptDryRun', (s) => { s.shoreOptimizer.dryRun = false; }], ['pvCurtailDryRun', (s) => { s.pvCurtailment.dryRun = false; }],
      ['autoCalcWriteVictron', (s) => { s.autoCalculate.writeToVictron = false; }], ['dessRefreshEnabled', (s) => { s.dessPriceRefresh.enabled = true; }],
      ['haPriceImportEqualsExport', (s) => { s.haPriceConfig.importEqualsExport = false; }], ['evEnabled', (s) => { s.evEnabled = true; }],
    ]) {
      page.edit(control, !page.els[control].checked);
      set(expected);
    }
    page.edit('exportTariffMode', 'netMetering');
    expected.exportTariff.mode = 'netMetering';
    page.edit('extendedHorizonMode', 'collect');
    expected.extendedHorizon.mode = 'collect';
    await page.save();
    expect(server.settings).toEqual(expected);
    expect(page.els[name].value).toBe(before);
  });
});

describe('what still counts', () => {
  it.each([
    ['cap', '0', 'batteryCapacity_Wh', 1], ['minsoc', '0', 'minSoc_percent', 0], ['pchg', '0', 'maxChargePower_W', 0], ['evDeferMinSoc', '0', 'evDeferMinSoc_percent', 0],
    ['bccStabilization', '0', 'batteryChargeControl.stabilizationSeconds', 0], ['autoCalcInterval', '0', 'autoCalculate.intervalMinutes', 15],
    ['pvCurtailPriceThreshold', '0', 'pvCurtailment.negativePriceThreshold_cents_per_kWh', 0], ['bbcInterval', '3', 'batteryBalanceControl.controlIntervalSeconds', 5],
  ])('a number that is typed: %s = "%s" is stored as before', async (name, value, field, stored) => {
    page.edit(name, value);
    await page.save();
    const [key, part] = field.split('.');
    expect(part ? server.settings[key][part] : server.settings[key]).toBe(stored);
  });

  it.each([
    ['haUrl', 'haUrl'], ['planAlarmNotifyService', 'planAlarmNotifyService'], ['evTargetSocEntity', 'evTargetSocEntity'], ['evDepartureTime', 'evDepartureTime'],
  ])('%s: empty is a choice there', async (name, key) => {
    open({ ...HOUSE, planAlarmNotifyService: 'notify.phone', evTargetSocEntity: 'number.limit', evDepartureTime: '07:00' });
    expect(server.settings[key]).not.toBe('');
    page.edit(name, '');
    await page.save();
    expect(server.settings[key]).toBe('');
  });

  it('a number that was never stored stays empty, without a request', async () => {
    open();
    expect(page.els.evMaxPrice.value).toBe('');
    focus(page.els.evMaxPrice);
    page.edit('evMaxPrice', '5');
    page.edit('evMaxPrice', '');
    await page.save();
    await leave(page.els.evMaxPrice);
    await page.save();
    expect([page.els.evMaxPrice.value, methods()]).toEqual(['', []]);
    expect(server.settings.evMaxPrice_cents_per_kWh).toBeUndefined();
  });
});

describe('an emptied field and the rest of the page', () => {
  it('ends a change that was refused: the stored number and no message', async () => {
    page.edit('bccReduce', '35');
    page.edit('maxsoc', '5');
    await page.save();
    expect(page.bar()).toContain('reduceVoltage (35)');
    expect(page.bar()).toContain('maxSoc_percent (5)');
    page.edit('bccReduce', '');
    page.edit('maxsoc', '');
    server.requests.length = 0;
    await page.save();
    expect([page.els.bccReduce.value, page.els.maxsoc.value, page.bar(), methods()]).toEqual(['3.51', '88', '', []]);
  });

  it.each([['idleDrain', '61', '51', 'idleDrain_W'], ['bccStabilization', '61', '31', 'batteryChargeControl']])(
    '%s after an answer that got lost: asks the server what is stored, and saves nothing', async (name, value, old, key) => {
      for (const [what, shows] of [['unheard', value], ['lost', old]]) {
        open(HOUSE);
        server.on = ({ method }) => (method === 'POST' ? what : undefined);
        focus(page.els[name]);
        page.edit(name, value);
        await page.save();
        expect(page.bar()).toBe('Settings not saved: Failed to fetch');
        const stored = structuredClone(server.settings[key]);

        // Still no connection: it can't tell, so it says nothing else than before.
        server.on = () => 'lost';
        page.edit(name, '');
        await page.save();
        await leave(page.els[name]);
        expect([page.els[name].value, page.bar()]).toEqual(['', 'Settings not saved: Failed to fetch']);

        server.on = () => undefined;
        server.requests.length = 0;
        await page.save();
        expect(methods()).toEqual(['GET']);
        expect([page.els[name].value, page.bar()]).toEqual([shows, '']);
        expect(server.settings[key]).toEqual(stored);
      }
    },
  );

  it.each([['idleDrain', '61', 'idleDrain_W'], ['bccStabilization', '61', 'batteryChargeControl']])(
    '%s emptied while its save is under way: shows what that save stored', async (name, value, key) => {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      server.on = ({ method }) => (method === 'POST' ? { late: gate } : undefined);
      page.edit(name, value);
      const first = page.save();
      await vi.waitFor(() => expect(server.posts()).toHaveLength(1));
      page.edit(name, '');
      const second = page.save();
      release();
      await Promise.all([first, second]);
      expect(page.els[name].value).toBe(value);
      expect(server.posts()).toHaveLength(1);
      expect(JSON.stringify(server.settings[key])).toContain(value);
    },
  );

  describe('emptied and left while its save is under way', () => {
    /** Types `value`, and empties and leaves the field before the answer, which is `answer` ('lost', 'unheard' or as usual). */
    async function emptyMeanwhile(name, value, answer, meanwhile = () => {}) {
      let release;
      const gate = new Promise((resolve) => { release = resolve; });
      server.on = ({ method }) => (method === 'POST' ? (answer ? gate.then(() => answer) : { late: gate }) : undefined);
      focus(page.els[name]);
      page.edit(name, value);
      const first = page.save();
      await vi.waitFor(() => expect(server.posts()).toHaveLength(1));
      page.edit(name, '');
      await leave(page.els[name]);
      const shown = page.els[name].value;
      meanwhile();
      const second = page.save();
      server.on = () => undefined;
      release();
      await Promise.all([first, second]);
      return shown;
    }
    const FIELDS = [['idleDrain', '61', '51', () => server.settings.idleDrain_W], ['bccStabilization', '61', '31', () => server.settings.batteryChargeControl.stabilizationSeconds]];

    it.each(FIELDS)('%s: shows what that save stored, and nothing in between', async (name, value, _old, stored) => {
      expect(await emptyMeanwhile(name, value)).toBe('');
      expect([page.els[name].value, String(stored())]).toEqual([value, value]);
      expect([server.posts().length, page.bar()]).toEqual([1, '']);
    });

    it('a change of the same group does not take the older number along', async () => {
      await emptyMeanwhile('bccStabilization', '61', undefined, () => page.edit('bccDryRun', true));
      expect(server.posts().map(({ batteryChargeControl: sent }) => [sent.stabilizationSeconds, sent.dryRun])).toEqual([[61, false], [61, true]]);
      expect(server.settings.batteryChargeControl).toEqual({ ...HOUSE.batteryChargeControl, stabilizationSeconds: 61, dryRun: true });
      expect([page.els.bccStabilization.value, page.bar()]).toEqual(['61', '']);
    });

    it.each(FIELDS.flatMap((field) => [['unheard', field[1], ...field], ['lost', field[2], ...field]]))(
      'and the answer is %s: shows %s, which is stored', async (answer, shows, name, value, _old, stored) => {
        expect(await emptyMeanwhile(name, value, answer)).toBe('');
        expect([page.els[name].value, String(stored()), page.bar()]).toEqual([shows, shows, '']);
        expect(server.posts()).toHaveLength(1);
      },
    );

    it.each([['maxsoc', '5', '88'], ['bccReduce', '35', '3.51']])('and %s is refused: the stored number, and no message', async (name, value, old) => {
      expect(await emptyMeanwhile(name, value)).toBe('');
      expect([page.els[name].value, page.bar()]).toEqual([old, '']);
    });
  });

  it('shows the newest number the page has heard of', async () => {
    server.elsewhere('batteryChargeControl', { reduceVoltage: 3.55 });
    server.elsewhere('idleDrain_W', 77);
    page.edit('bccStabilization', '32'); // the answer has them all
    await page.save();
    page.edit('bccReduce', '');
    page.edit('idleDrain', '');
    server.requests.length = 0;
    await page.save();
    expect([page.els.bccReduce.value, page.els.idleDrain.value, methods()]).toEqual(['3.55', '77', []]);
  });

  it('also after an edit that was set back, which shows the number of before again', async () => {
    server.elsewhere('batteryChargeControl', { reduceVoltage: 3.55 });
    page.edit('idleDrain', '61');
    await page.save();
    page.edit('bccReduce', '3.52');
    page.edit('bccReduce', '3.51');
    await page.save();
    expect(page.els.bccReduce.value).toBe('3.51');
    page.edit('bccReduce', '');
    await page.save();
    expect(page.els.bccReduce.value).toBe('3.55');
  });

  it('a value held back while the cursor was in the field, and then emptied, shows that value', async () => {
    focus(page.els.bccReduce);
    server.elsewhere('batteryChargeControl', { reduceVoltage: 3.55 });
    page.edit('bccDryRun', true);
    await page.save();
    expect(page.els.bccReduce.value).toBe('3.51');
    page.edit('bccReduce', '');
    await leave(page.els.bccReduce);
    expect(page.els.bccReduce.value).toBe('3.55');
    await page.save();
    expect(server.settings.batteryChargeControl).toMatchObject({ reduceVoltage: 3.55, dryRun: true });
  });

  it('a stored number that the form reads as another one comes back as it was', async () => {
    open({ ...HOUSE, ...block('haPriceConfig', { valueMultiplier: 0 }), ...block('dessPriceRefresh', { durationMinutes: 3 }) });
    page.edit('haPriceMultiplier', '');
    page.edit('dessRefreshDuration', '');
    await page.save();
    expect([page.els.haPriceMultiplier.value, page.els.dessRefreshDuration.value, methods()]).toEqual(['0', '3', []]);
    page.edit('dessRefreshDuration', '');
    page.edit('dessRefreshDuration', '5'); // what the form took the 3 for: still a change
    await page.save();
    expect(server.settings.dessPriceRefresh.durationMinutes).toBe(5);
  });

  it('on a page that was opened while the server was away: asks what is stored', async () => {
    open();
    hydrateUI(page.els, {}); // what main.js does then: the form shows its own defaults
    server.settings = fakeServer(HOUSE).settings;
    expect(page.els.bccStabilization.value).toBe('30');
    page.edit('bccStabilization', '');
    await page.save();
    expect([page.els.bccStabilization.value, methods()]).toEqual(['31', ['GET']]);
  });

  it('a pinned copy: nothing is saved, and both show the stored number when it is left', async () => {
    let quick;
    open({ ...HOUSE, optimizerQuickSettings: ['dischargeEfficiency_percent'] }, { onSettingsRehydrated: () => quick.syncMirrors() });
    quick = initOptimizerQuickSettings({
      selectionInput: page.els.optimizerQuickSettingsSelection, section: page.els.optimizerQuickSettingsSection, body: page.els.optimizerQuickSettingsBody,
    });
    const copy = document.getElementById('optimizer-quick-dischargeEfficiency_percent');
    focus(copy);
    copy.value = '';
    copy.dispatchEvent(new Event('input', { bubbles: true }));
    await page.save();
    expect([copy.value, page.els.etaD.value]).toEqual(['', '']);
    await leave(copy);
    expect([copy.value, page.els.etaD.value, methods(), page.bar()]).toEqual(['94', '94', [], '']);
  });

  it('a refresh from VRM shows its number there, unless the cursor is in it', async () => {
    page.edit('pchg', '');
    page.controller.hydrateServerSettings({ ...server.settings, maxChargePower_W: 9000 });
    expect(page.els.pchg.value).toBe('9000');
    await page.save();
    expect(methods()).toEqual([]);
  });

  it('a refresh from VRM is what is stored from then on', async () => {
    page.controller.hydrateServerSettings({ ...server.settings, maxChargePower_W: 9000 });
    focus(page.els.pchg);
    page.edit('pchg', '');
    await leave(page.els.pchg);
    expect([page.els.pchg.value, methods()]).toEqual(['9000', []]);
  });

  it('charts and tables go on with the stored numbers', async () => {
    const [renderTable, drawSocChart] = [vi.fn(), vi.fn()];
    open({ ...HOUSE, evEnabled: true }, { renderTable, drawSocChart, requestRemoteSolve: async () => ({ rows: [{ timestampMs: 0 }], summary: {} }) });
    for (const name of ['cap', 'step', 'evTargetSoc']) {
      focus(page.els[name]);
      page.edit(name, '');
      await page.controller.onRun();
      expect(page.els[name].value).toBe('');
      expect(renderTable.mock.lastCall[0].cfg).toEqual({ stepSize_m: 30, batteryCapacity_Wh: 35000 });
      expect(drawSocChart.mock.lastCall[3]).toMatchObject({ targetSoc_percent: 81 });
    }
  });
});

describe('the current levels', () => {
  const stored = () => server.settings.batteryChargeControl;

  it.each([
    ['400, 18o, 50', '18o'], ['400, -, 50', '-'], ['400, -50', '-50'], ['400, 180A, 50', '180A'], ['x', 'x'], ['400;180', '400;180'], ['400, Infinity', 'Infinity'],
  ])('"%s" is refused by name, and the rest of the group is saved', async (typed, part) => {
    page.edit('bccLevels', typed);
    page.edit('bccEnabled', false);
    page.edit('bccStabilization', '45');
    await page.save();
    expect(stored()).toEqual({ ...HOUSE.batteryChargeControl, enabled: false, stabilizationSeconds: 45 });
    expect(page.els.bccLevels.value).toBe(typed);
    expect(page.bar()).toBe(`Settings not saved: batteryChargeControl.currentLevels: "${part}" is not a number of 0 or higher. `
      + 'The stored 300, 100, 0 stays in force, your other changes in this group are saved');
    page.edit('bccLevels', '400, 180, 50');
    await page.save();
    expect(stored().currentLevels).toEqual([400, 180, 50, 0]);
    expect(page.bar()).toBe('');
  });

  it.each([['400 180,50,0', [400, 180, 50, 0]], ['0', [0]], ['50, 400', [400, 50, 0]], ['99.6', [100, 0]]])('"%s" is read as before', async (typed, levels) => {
    page.edit('bccLevels', typed);
    await page.save();
    expect(stored().currentLevels).toEqual(levels);
  });

  it('an answer that names no group is about none', async () => {
    server.on = ({ method }) => (method === 'POST' ? answer(400, { error: 'no' }) : undefined);
    page.edit('bccLevels', '200, 0');
    await page.save();
    expect(page.bar()).toBe('Settings not saved: no');
  });
});
