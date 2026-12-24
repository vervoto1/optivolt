// @vitest-environment jsdom
// One refused number must not hold back the rest of its block: the switch that turns a function off
// is in that block too, and the page would show "off" while the function goes on.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeServer, openPage, pageHtml, store } from './settings-pages.js';

const HOUSE = {
  batteryChargeControl: {
    enabled: true, dryRun: false, controlIntervalSeconds: 10, emergencyVoltage: 3.6, reduceVoltage: 3.5, restoreVoltage: 3.4,
    stabilizationSeconds: 30, currentLevels: [400, 180, 50, 0],
  },
  batteryBalanceControl: {
    enabled: true, dryRun: false, controlIntervalSeconds: 30, highCurrentThreshold_A: 50, tightTrigger: 0.01, looseTrigger: 0.02, step: 0.05,
    topCap: 3.55, criticalHighVoltage: 3.549, topStart: 3.45, bottomTop: 3.4, bottomFloor: 2.6, maxWarnVoltage: 3.6,
  },
};
const TUNER = 'batteryBalanceControl';
const LIMITER = 'batteryChargeControl';

let server;
let page;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  document.documentElement.innerHTML = pageHtml;
  server = fakeServer(HOUSE);
  vi.stubGlobal('fetch', (...args) => server.fetch(...args));
  page = openPage(server);
});

afterEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const ORDER = 'batteryBalanceControl.topStart (3.6) must not be above batteryBalanceControl.topCap (3.55)';
const RANGE = 'batteryChargeControl.reduceVoltage (3.7) must be between 2.5 and 3.65 V';

describe.each([
  // The page refuses the first one itself, the server the other two.
  { block: TUNER, bad: ['bbcTopStart', '3.6'], message: ORDER, good: ['3.46', 'topStart', 3.46], off: 'bbcEnabled', other: ['bbcHighCurrent', '55', 'highCurrentThreshold_A', 55] },
  { block: LIMITER, bad: ['bccReduce', '3.7'], message: RANGE, good: ['3.51', 'reduceVoltage', 3.51], off: 'bccEnabled', other: ['bccStabilization', '45', 'stabilizationSeconds', 45] },
  {
    block: LIMITER, bad: ['bccRestore', '3.55'], message: 'batteryChargeControl.restoreVoltage (3.55) must be below batteryChargeControl.reduceVoltage (3.5)',
    good: ['3.41', 'restoreVoltage', 3.41], off: 'bccEnabled', other: ['bccDryRun', true, 'dryRun', true],
  },
])('$bad.0 = $bad.1 is refused', ({ block, bad, message, good, off, other }) => {
  const stored = () => server.settings[block];

  it('the switch that turns the function off is stored, and nothing else', async () => {
    const expected = { ...server.settings, [block]: { ...stored(), enabled: false } };
    page.edit(...bad);
    await page.save();
    expect(stored().enabled).toBe(true);
    page.edit(off, false);
    await page.save();
    expect(server.settings).toEqual(expected);
    expect(page.els[off].checked).toBe(false);
    expect(page.els[bad[0]].value).toBe(bad[1]);
    expect(page.bar()).toBe(`Settings not saved: ${message}`);
  });

  it('all other changes of the same save are stored, also those of other settings', async () => {
    page.edit(...bad);
    page.edit(other[0], other[1]);
    page.edit(off, false);
    page.edit('idleDrain', '61');
    page.edit('autoCalcInterval', '7');
    const expected = structuredClone(server.settings);
    Object.assign(expected[block], { enabled: false, [other[2]]: other[3] });
    expected.idleDrain_W = 61;
    expected.autoCalculate.intervalMinutes = 7;
    await page.save();
    expect(server.settings).toEqual(expected);
    expect(page.bar()).toBe(`Settings not saved: ${message}`);
  });

  it('it goes along with the next save, and is stored once it is right', async () => {
    page.edit(...bad);
    page.edit(off, false);
    await page.save();
    page.edit('idleDrain', '61');
    await page.save();
    expect(page.bar()).toBe(`Settings not saved: ${message}`); // tried again, still wrong
    expect(server.settings.idleDrain_W).toBe(61);
    page.edit(bad[0], good[0]);
    await page.save();
    expect(stored()).toEqual({ ...HOUSE[block], enabled: false, [good[1]]: good[2] });
    expect(page.bar()).toBe('');
  });

  it('is gone when it is set back, without a request', async () => {
    const before = page.els[bad[0]].value;
    page.edit(...bad);
    page.edit(off, false);
    await page.save();
    server.requests.length = 0;
    page.edit(bad[0], before);
    await page.save();
    expect(server.requests).toEqual([]);
    expect(page.bar()).toBe('');
    expect(stored()).toEqual({ ...HOUSE[block], enabled: false });
  });

  it('shows what was changed elsewhere, and never an older value over what was just saved', async () => {
    server.elsewhere(block, { dryRun: true, [other[2] === 'dryRun' ? 'controlIntervalSeconds' : other[2]]: 33 });
    page.edit(...bad);
    page.edit(off, false);
    await page.save();
    expect(stored()).toMatchObject({ enabled: false, dryRun: true });
    const fresh = openPage(server);
    for (const [name, el] of Object.entries(page.els)) {
      if (!/^b[bc]c/.test(name) || name === bad[0]) continue;
      expect([name, el.value, el.checked]).toEqual([name, fresh.els[name].value, fresh.els[name].checked]);
    }
  });

  it('a connection that breaks after the refusal keeps every change for the next save', async () => {
    // The save without the refused field gets lost.
    server.on = ({ method, body }) => (method === 'POST' && body[block][good[1]] === HOUSE[block][good[1]] ? 'lost' : undefined);
    page.edit(...bad);
    page.edit(off, false);
    await page.save();
    expect(stored()).toEqual(HOUSE[block]);
    expect(page.bar()).toBe(`Settings not saved: ${message}; Failed to fetch`);
    expect(page.els[off].checked).toBe(false);
    server.on = () => undefined;
    page.edit(bad[0], good[0]);
    await page.save();
    expect(stored()).toEqual({ ...HOUSE[block], enabled: false, [good[1]]: good[2] });
    expect(page.bar()).toBe('');
  });
});

describe('thresholds that belong together', () => {
  it.each([
    [TUNER, { bbcTopStart: ['3.6', 'topStart'], bbcTopCap: ['3.65', 'topCap'], bbcCriticalHigh: ['3.64', 'criticalHighVoltage'] }, 'bbcBottomFloor', '3.41'],
    [LIMITER, { bccRestore: ['3.55', 'restoreVoltage'], bccReduce: ['3.58', 'reduceVoltage'] }, 'bccEmergency', '3.7'],
  ])('%s: are stored in one go when they are right together, although another one is refused', async (block, together, bad, value) => {
    const expected = structuredClone(server.settings);
    for (const [control, [typed, name]] of Object.entries(together)) {
      page.edit(control, typed);
      expected[block][name] = Number(typed);
    }
    page.edit(bad, value);
    const seen = [];
    server.on = ({ method, body }) => { if (method === 'POST') seen.push(body[block]); };
    await page.save();
    expect(server.settings).toEqual(expected);
    // No save in between with only one of them.
    for (const sent of seen.filter((body) => accepted(block, body))) expect(sent).toEqual(expected[block]);
    expect(page.bar()).toMatch(/^Settings not saved: /);
    expect(page.els[bad].value).toBe(value);
  });

  function accepted(block, body) {
    try { return !!store(fakeServer(HOUSE).settings, { [block]: body }); } catch { return false; }
  }

  it.each([
    [TUNER, ['bbcTopStart', '3.54'], ['bbcTopCap', '3.5'], 'bbcEnabled', 'batteryBalanceControl.topStart (3.54) must not be above batteryBalanceControl.topCap (3.5)'],
    [LIMITER, ['bccRestore', '3.48'], ['bccReduce', '3.45'], 'bccEnabled', 'batteryChargeControl.restoreVoltage (3.48) must be below batteryChargeControl.reduceVoltage (3.45)'],
  ])('%s: when both were changed and are wrong together, it is not clear which one is refused: the block stays as it is', async (block, low, high, off, message) => {
    page.edit(...low);
    page.edit(...high);
    page.edit(off, false);
    page.edit('idleDrain', '61');
    const expected = { ...structuredClone(server.settings), idleDrain_W: 61 };
    await page.save();
    expect(server.settings).toEqual(expected); // each of them alone would have been accepted
    expect(page.bar()).toBe(`Settings not saved: ${message}`);
  });

  it.each([
    [TUNER, ['bbcBottomTop', '3.42', '3.4'], ['bbcBottomFloor', '3.45'], 'bbcEnabled'],
    [LIMITER, ['bccReduce', '3.51', '3.5'], ['bccRestore', '3.55'], 'bccEnabled'],
  ])('%s: a neighbour that is stored as the page shows it is not the wrong one, also after an answer that got lost', async (block, neighbour, bad, off) => {
    // The page can't know what is stored of the neighbour, so it sends it again.
    server.on = ({ method }) => (method === 'POST' ? 'lost' : undefined);
    page.edit(neighbour[0], neighbour[1]);
    await page.save();
    server.on = () => undefined;
    page.edit(neighbour[0], neighbour[2]);
    page.edit(...bad);
    page.edit(off, false);
    await page.save();
    expect(server.settings[block]).toEqual({ ...HOUSE[block], enabled: false });
    expect(page.els[bad[0]].value).toBe(bad[1]);
    expect(page.bar()).toMatch(/^Settings not saved: battery\w+\.\w+ \(3\.[45]5\) must (not )?be (above|below) /);
  });

  it('one that is only right with a refused one waits too, and the switch is stored', async () => {
    page.edit('bbcBottomTop', '3.5');
    page.edit('bbcTopStart', '3.6'); // above the cap, and without it 3.5 is above the stored 3.45
    page.edit('bbcEnabled', false);
    await page.save();
    expect(server.settings[TUNER]).toEqual({ ...HOUSE[TUNER], enabled: false });
    expect(page.bar()).toBe(`Settings not saved: ${ORDER}; batteryBalanceControl.bottomTop (3.5) must not be above batteryBalanceControl.topStart (3.45)`);
    page.edit('bbcTopCap', '3.65');
    page.edit('bbcCriticalHigh', '3.64');
    await page.save();
    expect(server.settings[TUNER]).toEqual({ ...HOUSE[TUNER], enabled: false, bottomTop: 3.5, topStart: 3.6, topCap: 3.65, criticalHighVoltage: 3.64 });
    expect(page.bar()).toBe('');
  });
});

it('a refused number of another block holds back that block, as before', async () => {
  const before = structuredClone(server.settings);
  page.edit('shoreOptMaxShoreA', '');
  page.edit('shoreOptTickMs', '4000');
  await page.save();
  expect(server.settings).toEqual(before);
  expect(page.bar()).toBe('Settings not saved: shoreOptimizer.maxShoreA (0) must be above shoreOptimizer.minShoreA (0)');
});

it('a refusal that names no field holds back the block, as before', async () => {
  server.on = ({ method }) => (method === 'POST' ? { ok: false, status: 400, headers: new Headers(), text: async () => '{"error":"refused by the test"}' } : undefined);
  page.edit('bccReduce', '3.51');
  page.edit('bccEnabled', false);
  await page.save();
  expect(server.posts()).toHaveLength(1);
  expect(server.settings[LIMITER]).toEqual(HOUSE[LIMITER]);
  expect(page.bar()).toBe('Settings not saved: refused by the test');
  server.on = () => undefined;
  await page.save();
  expect(server.settings[LIMITER]).toEqual({ ...HOUSE[LIMITER], reduceVoltage: 3.51, enabled: false });
});
