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

const OTHERS = 'your other changes in this group are saved';

describe.each([
  // The page refuses the first one itself, the server the other two.
  { block: TUNER, bad: ['bbcTopStart', '3.6'], message: ORDER, old: '3.45', good: ['3.46', 'topStart', 3.46], off: 'bbcEnabled', other: ['bbcHighCurrent', '55', 'highCurrentThreshold_A', 55] },
  { block: LIMITER, bad: ['bccReduce', '3.7'], message: RANGE, old: '3.5 V', good: ['3.51', 'reduceVoltage', 3.51], off: 'bccEnabled', other: ['bccStabilization', '45', 'stabilizationSeconds', 45] },
  {
    block: LIMITER, bad: ['bccRestore', '3.55'], message: 'batteryChargeControl.restoreVoltage (3.55) must be below batteryChargeControl.reduceVoltage (3.5)',
    old: '3.4', good: ['3.41', 'restoreVoltage', 3.41], off: 'bccEnabled', other: ['bccDryRun', true, 'dryRun', true],
  },
])('$bad.0 = $bad.1 is refused', ({ block, bad, message, old, good, off, other }) => {
  const stored = () => server.settings[block];
  const inForce = `Settings not saved: ${message}. The stored ${old} stays in force, ${OTHERS}`;

  it('the switch that turns the function off is stored, and nothing else', async () => {
    const expected = { ...server.settings, [block]: { ...stored(), enabled: false } };
    page.edit(...bad);
    await page.save();
    expect(stored().enabled).toBe(true);
    expect(page.bar()).toBe(`Settings not saved: ${message}`); // there was nothing else to save
    page.edit(off, false);
    await page.save();
    expect(server.settings).toEqual(expected);
    expect(page.els[off].checked).toBe(false);
    expect(page.els[bad[0]].value).toBe(bad[1]);
    expect(page.bar()).toBe(inForce);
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
    expect(page.bar()).toBe(inForce);
  });

  it('it goes along with the next save, and is stored once it is right', async () => {
    page.edit(...bad);
    page.edit(off, false);
    await page.save();
    page.edit('idleDrain', '61');
    await page.save();
    expect(page.bar()).toBe(inForce); // tried again, still wrong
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

  const WRONG_TOGETHER = [
    [TUNER, ['bbcTopStart', '3.54'], ['bbcTopCap', '3.5'], 'bbcEnabled', '3.45 and 3.55', 'batteryBalanceControl.topStart (3.54) must not be above batteryBalanceControl.topCap (3.5)'],
    [LIMITER, ['bccRestore', '3.48'], ['bccReduce', '3.45'], 'bccEnabled', '3.4 and 3.5', 'batteryChargeControl.restoreVoltage (3.48) must be below batteryChargeControl.reduceVoltage (3.45)'],
  ];

  it.each(WRONG_TOGETHER)('%s: when both were changed and are wrong together, neither is stored, and the rest is', async (block, low, high, off, old, message) => {
    page.edit(...low);
    page.edit(...high);
    await page.save();
    expect(server.settings[block]).toEqual(HOUSE[block]); // each of them alone would have been accepted
    expect(page.bar()).toBe(`Settings not saved: ${message}`);

    page.edit(off, false);
    page.edit('idleDrain', '61');
    const expected = { ...structuredClone(server.settings), idleDrain_W: 61, [block]: { ...HOUSE[block], enabled: false } };
    await page.save();
    expect(server.settings).toEqual(expected);
    expect([page.els[low[0]].value, page.els[high[0]].value]).toEqual([low[1], high[1]]);
    expect(page.bar()).toBe(`Settings not saved: ${message}. The stored ${old} stay in force, ${OTHERS}`);
  });

  it.each(WRONG_TOGETHER)('%s: both go along with the next save, in one go once they are right', async (block, low, high, off) => {
    page.edit(...low);
    page.edit(...high);
    page.edit(off, false);
    await page.save();
    const [name, value] = block === TUNER ? ['topCap', 3.56] : ['reduceVoltage', 3.52];
    page.edit(high[0], String(value));
    server.requests.length = 0;
    await page.save();
    const [other] = Object.keys(HOUSE[block]).filter((key) => server.settings[block][key] === Number(low[1]));
    expect(server.settings[block]).toEqual({ ...HOUSE[block], enabled: false, [name]: value, [other]: Number(low[1]) });
    expect(server.posts()).toHaveLength(1);
    expect(page.bar()).toBe('');
  });

  it.each([
    // [edits, stored of them, number of messages]
    ['three out of range', [['bccRestore', '36'], ['bccReduce', '37'], ['bccEmergency', '38']], {}, 3],
    ['a wrong pair, and one that is wrong without them', [['bccRestore', '3.6'], ['bccReduce', '3.55'], ['bccEmergency', '3.45']], {}, 2],
    ['a wrong pair at the top, and one that is right on its own', [['bccRestore', '3.45'], ['bccReduce', '3.62'], ['bccEmergency', '3.61']], { restoreVoltage: 3.45 }, 1],
    ['a wrong pair, and one that needs it', [['bccRestore', '3.55'], ['bccReduce', '3.62'], ['bccEmergency', '3.61']], {}, 2],
    ['five in the wrong order', [['bbcBottomFloor', '3.6'], ['bbcBottomTop', '3.5'], ['bbcTopStart', '3.4'], ['bbcTopCap', '3.3'], ['bbcCriticalHigh', '3.2']], {}, 3],
    ['levels with a typo as well', [['bccRestore', '3.6'], ['bccReduce', '3.55'], ['bccLevels', '400, 18o']], {}, 2],
  ])('%s: the switch is stored, and the requests end', async (_what, edits, also, messages) => {
    const block = edits[0][0].startsWith('bbc') ? TUNER : LIMITER;
    for (const edited of edits) page.edit(...edited);
    page.edit(block === TUNER ? 'bbcEnabled' : 'bccEnabled', false);
    await page.save();
    expect(server.settings[block]).toEqual({ ...HOUSE[block], enabled: false, ...also });
    expect(page.bar().split('; ')).toHaveLength(messages);
    expect(page.bar().split('stay in force').length + page.bar().split('stays in force').length - 2).toBe(messages);
    expect(page.bar().split(OTHERS)).toHaveLength(2); // once, at the end
    expect(server.requests.length).toBeLessThanOrEqual(2 * (edits.length + 1));
    for (const [control, value] of edits) if (!Object.values(also).includes(Number(value))) expect(page.els[control].value).toBe(value);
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
    expect(page.bar()).toBe(`Settings not saved: ${ORDER}. The stored 3.45 stays in force; `
      + `batteryBalanceControl.bottomTop (3.5) must not be above batteryBalanceControl.topStart (3.45). The stored 3.4 stays in force, ${OTHERS}`);
    page.edit('bbcTopCap', '3.65');
    page.edit('bbcCriticalHigh', '3.64');
    await page.save();
    expect(server.settings[TUNER]).toEqual({ ...HOUSE[TUNER], enabled: false, bottomTop: 3.5, topStart: 3.6, topCap: 3.65, criticalHighVoltage: 3.64 });
    expect(page.bar()).toBe('');
  });
});

it('a refused number of another block holds back that block, as before', async () => {
  const before = structuredClone(server.settings);
  page.edit('shoreOptMaxShoreA', '0');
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

it('an error that names a field but is no refusal is none: everything waits for the next save', async () => {
  const error = `Bad gateway: ${RANGE}`;
  server.on = ({ method }) => (method === 'POST' ? { ok: false, status: 502, headers: new Headers(), text: async () => JSON.stringify({ error }) } : undefined);
  page.edit('bccReduce', '3.51');
  page.edit('bccEnabled', false);
  await page.save();
  expect(server.posts()).toHaveLength(1);
  expect(page.bar()).toBe(`Settings not saved: ${error}`);
  server.on = () => undefined;
  await page.save();
  expect(server.settings[LIMITER]).toEqual({ ...HOUSE[LIMITER], reduceVoltage: 3.51, enabled: false });
  expect(page.bar()).toBe('');
});

describe('what the message says about a function that goes on with the stored number', () => {
  const inForce = (value) => `Settings not saved: ${RANGE}. The stored ${value} V stays in force, ${OTHERS}`;

  it('names the number that is stored at that moment, also when it was changed elsewhere', async () => {
    page.edit('bccReduce', '3.7');
    page.edit('bccDryRun', true);
    server.elsewhere(LIMITER, { reduceVoltage: 3.52 });
    await page.save();
    expect(page.bar()).toBe(inForce('3.52'));
    server.elsewhere(LIMITER, { reduceVoltage: 3.53 });
    page.edit('idleDrain', '61');
    await page.save();
    expect(page.bar()).toBe(inForce('3.53'));
    // Between the read and the save: the answer of the save is newer.
    server.on = ({ method, body }) => {
      if (method === 'POST' && body[LIMITER]?.reduceVoltage === 3.53) server.elsewhere(LIMITER, { reduceVoltage: 3.54 });
    };
    page.edit('bccDryRun', false);
    await page.save();
    expect(page.bar()).toBe(inForce(String(server.settings[LIMITER].reduceVoltage)));
  });

  it('also when the answer does not say what is stored', async () => {
    const { fetch } = server;
    server.fetch = async (url, options) => {
      const response = await fetch(url, options);
      return options?.method === 'POST' && response.ok ? { ...response, text: async () => '{}' } : response;
    };
    server.elsewhere(LIMITER, { reduceVoltage: 3.52 });
    page.edit('bccReduce', '3.7');
    page.edit('bccDryRun', true);
    await page.save();
    expect(page.bar()).toBe(inForce('3.52'));
  });

  it.each([
    ['set back', () => page.edit('bccReduce', '3.5')], ['corrected', () => page.edit('bccReduce', '3.51')], ['emptied', () => page.edit('bccReduce', '')],
  ])('goes away when the number is %s, and does not come back with the next wrong one', async (_how, end) => {
    page.edit('bccReduce', '3.7');
    page.edit('bccDryRun', true);
    await page.save();
    expect(page.bar()).toBe(inForce('3.5'));
    end();
    await page.save();
    expect(page.bar()).toBe('');
    page.edit('bccReduce', '3.7'); // nothing else to save now
    await page.save();
    expect(page.bar()).toBe(`Settings not saved: ${RANGE}`);
  });

  it('is not said while another change of the group is not saved, and again once it is', async () => {
    page.edit('bccReduce', '3.7');
    page.edit('bccDryRun', true);
    await page.save();
    server.on = ({ method, body }) => (method === 'POST' && body[LIMITER].reduceVoltage === 3.5 ? 'lost' : undefined);
    page.edit('bccEnabled', false);
    await page.save();
    expect(page.bar()).toBe(`Settings not saved: ${RANGE}; Failed to fetch`);
    server.on = ({ method }) => (method === 'GET' ? 'lost' : undefined);
    await page.save();
    expect(page.bar()).toBe('Settings not saved: Failed to fetch');
    server.on = () => undefined;
    await page.save();
    expect(page.bar()).toBe(inForce('3.5'));
    expect(server.settings[LIMITER]).toEqual({ ...HOUSE[LIMITER], enabled: false, dryRun: true });
  });

  it('stays true while the connection is away for a moment', async () => {
    page.edit('bccReduce', '3.7');
    page.edit('bccDryRun', true);
    await page.save();
    server.on = () => 'lost';
    await page.save();
    expect(page.bar()).toBe('Settings not saved: Failed to fetch');
    server.on = () => undefined;
    await page.save();
    expect(page.bar()).toBe(inForce('3.5'));
  });

  it('is about its own group only', async () => {
    page.edit('bccReduce', '3.7');
    page.edit('bbcTopStart', '3.6');
    page.edit('bbcEnabled', false);
    page.edit('idleDrain', '61');
    await page.save();
    expect(page.bar().split('; ').sort()).toEqual([
      `Settings not saved: ${ORDER}. The stored 3.45 stays in force, ${OTHERS}`, RANGE,
    ].sort());
  });

  it('is on the line of the plan too', async () => {
    page.edit('bccReduce', '3.7');
    page.edit('bccDryRun', true);
    await page.save();
    expect(page.els.status.textContent).toBe(inForce('3.5').replace('Settings not saved', 'Settings error'));
  });
});
