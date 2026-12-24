// @vitest-environment jsdom
// The form must not show a number that is not stored, and must not take somebody's choice for "no
// change" because it could not show the stored value in the first place.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settingsFieldsForElement, snapshotUI } from '../../app/src/state.js';
import { fakeServer, openPage, pageHtml } from './settings-pages.js';
import defaultSettings from '../../api/defaults/default-settings.json';

let server;

/** A server that stores the defaults, with `changes` in its blocks. */
const serverWith = (changes) => fakeServer(Object.fromEntries(
  Object.entries(changes).map(([key, change]) => [key, { ...defaultSettings[key], ...change }]),
));

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  document.documentElement.innerHTML = pageHtml;
  for (const panel of document.querySelectorAll('.panel-hidden')) panel.classList.remove('panel-hidden');
  vi.stubGlobal('fetch', (...args) => server.fetch(...args));
});

afterEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const afterFocusMoved = () => new Promise((resolve) => setTimeout(resolve, 0));
function focus(el) {
  el.focus();
  expect(document.activeElement).toBe(el);
}

describe('an edit that the form reads as the value it already had', () => {
  // Stored where the form's minimum or default lies, so that a typo reads as the same value.
  const HOUSE = {
    autoCalculate: { enabled: false, intervalMinutes: 15, updateData: true, writeToVictron: true },
    batteryChargeControl: {
      enabled: true, dryRun: false, controlIntervalSeconds: 5, emergencyVoltage: 3.64, reduceVoltage: 3.5, restoreVoltage: 3.4,
      stabilizationSeconds: 0, currentLevels: [400, 180, 50, 0],
    },
    pvCurtailment: { minPvPowerW: 0, minGridHeadroomW: 0, tickMs: 1000, negativePriceThreshold_cents_per_kWh: 0 },
    haPriceConfig: { valueMultiplier: 100 },
    exportTariff: { fee_cents_per_kWh: 0 },
  };
  beforeEach(() => { server = serverWith(HOUSE); });

  it.each([
    ['autoCalcInterval', '0', '15'],
    ['bccInterval', '3', '5'],
    ['bccLevels', '400,180,50,0', '400, 180, 50, 0'],
    ['pvCurtailMinPvPowerW', '-50', '0'],
    ['pvCurtailPriceThreshold', '', '0'],
    ['haPriceMultiplier', '', '100'],
    ['exportTariffFee', '', '0'],
  ])('%s = "%s" shows %s again, without a request', async (control, typed, stored) => {
    const page = openPage(server);
    page.edit(control, typed);
    await page.save();
    expect(page.els[control].value).toBe(stored);
    expect(server.requests).toEqual([]);
    expect(page.bar()).toBe('');
  });

  it('holds for every text or number field of every block', async () => {
    const page = openPage(server);
    const wrong = [];
    let tried = 0;
    for (const [name, el] of Object.entries(page.els)) {
      const [field] = settingsFieldsForElement(page.els, el);
      if (!field?.includes('.') || el.type === 'checkbox' || el.tagName === 'SELECT') continue;
      const shown = el.value;
      for (const typed of ['', '0', '-1', '3', `0${shown}`, ` ${shown}`]) {
        const before = JSON.stringify(snapshotUI(page.els));
        el.value = typed;
        const same = JSON.stringify(snapshotUI(page.els)) === before && el.value !== shown;
        el.value = shown;
        if (!same) continue;
        tried++;
        page.edit(name, typed);
        await page.save();
        if (el.value !== shown) wrong.push(`${name}: "${el.value}" instead of "${shown}"`);
      }
    }
    expect(wrong).toEqual([]);
    expect(tried).toBeGreaterThan(20);
    expect(server.requests).toEqual([]);
  });

  it('is left alone while the cursor is in it, and shows the stored value when it is left', async () => {
    const page = openPage(server, { doc: document });
    focus(page.els.autoCalcInterval);
    page.edit('autoCalcInterval', '0'); // on the way to 05
    await page.save();
    expect(page.els.autoCalcInterval.value).toBe('0');
    page.els.autoCalcInterval.blur();
    await afterFocusMoved();
    expect(page.els.autoCalcInterval.value).toBe('15');
    expect(server.requests).toEqual([]);
  });

  it('can still become another number while the cursor is in it', async () => {
    const page = openPage(server, { doc: document });
    focus(page.els.autoCalcInterval);
    page.edit('autoCalcInterval', '0');
    await page.save();
    page.edit('autoCalcInterval', '05');
    await page.save();
    page.els.autoCalcInterval.blur();
    await afterFocusMoved();
    expect(server.settings.autoCalculate.intervalMinutes).toBe(5);
    expect(page.els.autoCalcInterval.value).toBe('5');
  });

  it('shows the value from elsewhere that was held back, not the one from before', async () => {
    const page = openPage(server, { doc: document });
    server.elsewhere('autoCalculate', { intervalMinutes: 30 });
    focus(page.els.autoCalcInterval);
    page.edit('autoCalcUpdateData', false);
    await page.save();
    page.edit('autoCalcInterval', '0'); // reads as the 15 that this field still shows
    await page.save();
    expect(page.els.autoCalcInterval.value).toBe('0');
    page.els.autoCalcInterval.blur();
    await afterFocusMoved();
    expect(page.els.autoCalcInterval.value).toBe('30');
    expect(server.settings.autoCalculate).toMatchObject({ intervalMinutes: 30, updateData: false });
  });

  it('shows the stored value also when the save of its neighbour fails, and the neighbour stays', async () => {
    const page = openPage(server);
    server.on = () => 'lost';
    page.edit('autoCalcInterval', '0');
    page.edit('autoCalcWriteVictron', false);
    await page.save();
    expect(page.els.autoCalcInterval.value).toBe('15');
    expect(page.els.autoCalcWriteVictron.checked).toBe(false);
    expect(page.bar()).toBe('Settings not saved: Failed to fetch');
  });

  it('shows the number that was saved after it, also when the server does not say what it stored', async () => {
    const page = openPage(server, { doc: document });
    focus(page.els.autoCalcInterval);
    page.edit('autoCalcInterval', '0');
    await page.save();
    server.on = ({ method }) => (method === 'POST' ? { ok: true, status: 200, headers: new Headers(), text: async () => '{}' } : undefined);
    page.edit('autoCalcInterval', '05');
    await page.save();
    expect(server.posts()).toHaveLength(1);
    page.els.autoCalcInterval.blur();
    await afterFocusMoved();
    expect(Number(page.els.autoCalcInterval.value)).toBe(5);
  });

  it('leaves the rest of the page as it is', async () => {
    const page = openPage(server);
    const hint = page.els.evChargingSpeedHint.textContent;
    expect(hint).not.toBe('');
    page.edit('bccReduce', '35'); // refused, stays
    await page.save();
    page.edit('autoCalcInterval', '0');
    await page.save();
    expect(page.els.bccReduce.value).toBe('35');
    expect(page.els.evChargingSpeedHint.textContent).toBe(hint);
  });
});

describe('a stored value that the form cannot show', () => {
  // Set through the API: no such choice in the list, or a number the form reads as another one.
  const ODD = {
    dataSources: { load: 'ha', pv: 'ha', prices: 'vrm', soc: 'mqtt', evLoad: 'api' },
    haPriceConfig: { valueMultiplier: 0 },
    dessPriceRefresh: { enabled: false, time: '23:00', durationMinutes: 3 },
    cvPhase: { enabled: false, thresholds: [90, 94, 98].map((soc_percent) => ({ soc_percent, maxChargePower_W: 100 * (100 - soc_percent) })) },
  };
  beforeEach(() => { server = serverWith(ODD); });

  it.each([
    ['sourceLoad', 'vrm', 'dataSources', 'load', 'vrm'],
    ['sourcePv', 'vrm', 'dataSources', 'pv', 'vrm'],
    ['haPriceMultiplier', '100', 'haPriceConfig', 'valueMultiplier', 100],
    ['dessRefreshDuration', '5', 'dessPriceRefresh', 'durationMinutes', 5],
  ])('%s: choosing the %s that the form falls back to stores it', async (control, value, key, name, stored) => {
    const page = openPage(server);
    const expected = { ...server.settings, [key]: { ...server.settings[key], [name]: stored } };
    page.edit(control, value);
    await page.save();
    expect(server.settings).toEqual(expected);
    expect(page.els[control].value).toBe(value);

    // From here on it is a field like any other: set back is no change.
    server.requests.length = 0;
    page.edit(control, value);
    await page.save();
    expect(server.requests).toEqual([]);
  });

  it('is left alone by a save of a neighbour, also after that save has filled the form again', async () => {
    const page = openPage(server);
    const expected = structuredClone(server.settings);
    for (const [control, value, key, name, stored] of [
      ['sourceSoc', 'api', 'dataSources', 'soc', 'api'], ['haPriceTimeKey', 'when', 'haPriceConfig', 'timeKey', 'when'],
      ['dessRefreshTime', '04:15', 'dessPriceRefresh', 'time', '04:15'], ['cvEnabled', true, 'cvPhase', 'enabled', true],
      ['sourcePrices', 'api', 'dataSources', 'prices', 'api'], ['cvEnabled', false, 'cvPhase', 'enabled', false],
    ]) {
      page.edit(control, value);
      expected[key][name] = stored;
      await page.save();
      expect(server.settings, control).toEqual(expected);
    }
    page.edit('sourceLoad', 'vrm'); // still marked after those saves
    await page.save();
    expect(server.settings.dataSources).toMatchObject({ load: 'vrm', pv: 'ha' });
  });

  it('a choice that could not be saved stays one', async () => {
    const page = openPage(server);
    server.on = ({ method }) => (method === 'GET' ? 'lost' : undefined);
    page.edit('sourceLoad', 'vrm');
    await page.save();
    server.on = () => undefined;
    page.edit('sourceSoc', 'api');
    await page.save();
    expect(server.settings.dataSources).toMatchObject({ load: 'vrm', pv: 'ha', soc: 'api' });
    expect(page.bar()).toBe('');
  });

  it('counts the same for a page that was opened while the server could not be reached', async () => {
    server = serverWith({ autoCalculate: { enabled: true, intervalMinutes: 5, updateData: false, writeToVictron: false } });
    const page = openPage({ settings: { haToken: '' } }); // the form shows its own defaults
    expect(page.els.autoCalcInterval.value).toBe('15');
    page.edit('autoCalcInterval', '15');
    await page.save();
    expect(server.settings.autoCalculate).toEqual({ enabled: true, intervalMinutes: 15, updateData: false, writeToVictron: false });
  });
});

describe('a CV threshold that is not stored', () => {
  const ONE = [{ soc_percent: 94, maxChargePower_W: 9900 }];
  const CV = ['cvThreshold1Soc', 'cvThreshold1Power', 'cvThreshold2Soc', 'cvThreshold2Power'];
  const shows = (page) => CV.map((name) => page.els[name].value);
  beforeEach(() => { server = serverWith({ cvPhase: { enabled: false, thresholds: ONE } }); });

  it.each([
    [ONE, ['94', '9900', '', '']],
    [[], ['', '', '', '']],
  ])('%j stored shows %j, and switching CV on stores no numbers', async (thresholds, shown) => {
    server = serverWith({ cvPhase: { enabled: false, thresholds } });
    const page = openPage(server);
    expect(shows(page)).toEqual(shown);
    page.edit('cvEnabled', true);
    await page.save();
    expect(server.settings.cvPhase).toEqual({ enabled: true, thresholds });
    expect(shows(page)).toEqual(shown);
  });

  it.each([
    [['cvThreshold2Soc', '97'], ['cvThreshold2Power', '2600']],
    [['cvThreshold2Power', '2600'], ['cvThreshold2Soc', '97']],
  ])('can be typed one number after the other, with a save in between (%s first)', async (first, second) => {
    const page = openPage(server, { doc: document });
    focus(page.els[first[0]]);
    page.edit(...first);
    await page.save();
    page.els[first[0]].blur(); // e.g. the keyboard of a phone was closed
    await afterFocusMoved();
    await page.save();
    expect(page.els[first[0]].value).toBe(first[1]);
    expect(server.requests).toEqual([]); // half a threshold is nothing to store
    page.edit(...second);
    await page.save();
    expect(server.settings.cvPhase.thresholds).toEqual([...ONE, { soc_percent: 97, maxChargePower_W: 2600 }]);
    expect(shows(page)).toEqual(['94', '9900', '97', '2600']);
  });

  it('half a threshold on a page that does not know the stored ones deletes none of them', async () => {
    const page = openPage({ settings: { haToken: '' } });
    page.edit('cvThreshold1Soc', '95');
    await page.save();
    expect(server.settings.cvPhase.thresholds).toEqual(ONE);
    expect(server.requests).toEqual([]);
  });

  it('a threshold that is removed shows empty fields', async () => {
    server = serverWith({ cvPhase: { enabled: true, thresholds: [...ONE, { soc_percent: 98, maxChargePower_W: 2800 }] } });
    const page = openPage(server);
    page.edit('cvThreshold2Power', '');
    await page.save();
    expect(server.settings.cvPhase.thresholds).toEqual(ONE);
    expect(shows(page)).toEqual(['94', '9900', '', '']);
  });
});
