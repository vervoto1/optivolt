// @vitest-environment jsdom
// Random right, wrong and nonsensical numbers in the blocks with linked thresholds. Whatever
// happens, after each save: nothing is stored that nobody chose, and the page shows what is stored
// or names the field that is not. (Changes from elsewhere: settings-random.test.js.)
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { settingsFieldsForElement, snapshotUI } from '../../app/src/state.js';
import { fakeServer, openPage, pageHtml, random } from './settings-pages.js';

const HOUSE = {
  batteryChargeControl: {
    enabled: true, dryRun: false, controlIntervalSeconds: 5, emergencyVoltage: 3.6, reduceVoltage: 3.5, restoreVoltage: 3.4,
    stabilizationSeconds: 0, currentLevels: [400, 180, 50, 0],
  },
  cvPhase: { enabled: false, thresholds: [90, 94, 98].map((soc_percent) => ({ soc_percent, maxChargePower_W: 100 * (100 - soc_percent) })) },
};
const LIMITER = ['3.3', '3.4', '3.45', '3.5', '3.55', '3.6', '3.65', '35', ''];
const TUNER = ['2.6', '3.3', '3.4', '3.45', '3.5', '3.55', '3.6', ''];
const EDITS = {
  bccEnabled: [true, false], bccDryRun: [true, false], bccInterval: ['5', '3', '', '20'], bccStabilization: ['0', '-5', '45'],
  bccRestore: LIMITER, bccReduce: LIMITER, bccEmergency: LIMITER, bccLevels: ['400,180,50,0', '300, 0', '400, 18o', ''],
  bbcEnabled: [true, false], bbcDryRun: [true, false], bbcHighCurrent: ['50', '55', '-1'],
  bbcBottomFloor: TUNER, bbcBottomTop: TUNER, bbcTopStart: TUNER, bbcTopCap: TUNER, bbcCriticalHigh: TUNER,
  autoCalcInterval: ['0', '15', '5', ''], cvEnabled: [true, false], cvThreshold2Soc: ['98', '94', ''], cvThreshold2Power: ['600', ''],
};
const CORRECT = {
  bccRestore: '3.4', bccReduce: '3.5', bccEmergency: '3.6', bbcBottomFloor: '2.7', bbcBottomTop: '3.4', bbcTopStart: '3.45', bbcTopCap: '3.55', bbcCriticalHigh: '3.55',
};
const BLOCKS = ['batteryChargeControl', 'batteryBalanceControl', 'autoCalculate', 'cvPhase'];
const text = (value) => JSON.stringify(value);
const at = (config, field) => { const [key, name] = field.split('.'); return config[key][name]; };
const fieldsOf = (config) => BLOCKS.flatMap((key) => Object.keys(config[key]).map((name) => `${key}.${name}`));

let server;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  document.documentElement.innerHTML = pageHtml;
  vi.stubGlobal('fetch', (...args) => server.fetch(...args));
});

afterEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function run(seed, steps) {
  const next = random(seed);
  const pick = (list) => list[Math.floor(next() * list.length)];
  server = fakeServer(HOUSE);
  const page = openPage(server);
  let edited = new Set(); // since the last save after which nothing was left
  const count = { saved: 0, partly: 0, pairs: 0, failed: 0 };
  for (let step = 0; step < steps; step++) {
    const said = [];
    const edits = next() < 0.3 ? Object.entries(CORRECT) : Array.from({ length: 1 + Math.floor(next() * 4) }, () => {
      const control = pick(Object.keys(EDITS));
      return [control, pick(EDITS[control])];
    });
    for (const [control, value] of edits) {
      page.edit(control, value);
      edited.add(settingsFieldsForElement(page.els, page.els[control])[0]);
      said.push(`${control}=${value}`);
    }
    const fault = pick([null, null, null, null, 'GET', 'POST']);
    server.on = ({ method }) => (method === fault ? 'lost' : undefined);
    const before = structuredClone(server.settings);
    const typed = snapshotUI(page.els);
    await page.save();
    const where = `seed ${seed}, step ${step} [${said.join(', ')}], bar "${page.bar()}"`;

    const stored = fieldsOf(server.settings).filter((field) => text(at(server.settings, field)) !== text(at(before, field)));
    for (const field of stored) {
      expect(edited.has(field), `${where}: ${field} was not touched`).toBe(true);
      expect(at(server.settings, field), `${where}: ${field}`).toEqual(at(typed, field));
    }

    const now = snapshotUI(page.els);
    // The form has room for two of the three CV thresholds: until somebody edits them they differ.
    const waiting = fieldsOf(now).filter((field) => text(at(now, field)) !== text(at(server.settings, field))
      && (field !== 'cvPhase.thresholds' || edited.has(field)));
    const messages = page.bar().replace('Settings not saved: ', '').split('; ').map((message) => message.split(/[^\w.]+/));
    if (page.bar() === '') {
      count.saved++;
      expect(waiting, `${where}: shown, but not stored`).toEqual([]);
      edited = new Set();
    } else if (page.bar().includes('Failed to fetch')) {
      count.failed++;
    } else {
      count.partly++;
      // Two changed thresholds in the wrong order: neither is stored, and both are named.
      if (messages.some((words) => waiting.filter((field) => words.includes(field)).length > 1)) count.pairs++;
      expect(waiting, `${where}: held back without being named`).toEqual(waiting.filter((field) => messages.some((words) => words.includes(field))));
      expect(waiting, `${where}: a refusal, but everything is stored`).not.toEqual([]);
      edited = new Set(waiting);
    }
    if (!page.bar().includes('Failed to fetch')) {
      const empty = Object.keys(EDITS).filter((control) => !control.startsWith('cv') && page.els[control].value === '');
      expect(empty, `${where}: still empty`).toEqual([]);
    }
  }
  return count;
}

describe('hundreds of right and wrong numbers', () => {
  const total = {};

  it.each([1, 2, 3, 4])('store only what was chosen, and the page says the rest (seed %i)', async (seed) => {
    for (const [what, n] of Object.entries(await run(seed, 150))) total[what] = (total[what] ?? 0) + n;
  });

  it('with enough of each kind', () => {
    for (const [what, n] of Object.entries(total)) expect(n, what).toBeGreaterThan(5);
  });
});
