// @vitest-environment jsdom
// A page that was open before must not undo a setting that was changed elsewhere (another page, a
// phone, the server itself) when a neighbouring field of the same block is changed on it.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { blockFieldsOfPage, fakeServer, openPage, pageHtml, store } from './settings-pages.js';

/** The limiter runs live, as in a house where these settings matter. */
const HOUSE = {
  batteryChargeControl: {
    enabled: true, dryRun: false, controlIntervalSeconds: 10, emergencyVoltage: 3.64, reduceVoltage: 3.5, restoreVoltage: 3.4,
    stabilizationSeconds: 30, currentLevels: [400, 180, 50, 0], maxChargeCurrentEntity: 'number.charge_current',
  },
  cvPhase: { enabled: false, thresholds: [{ soc_percent: 94, maxChargePower_W: 9900 }, { soc_percent: 98, maxChargePower_W: 2800 }] },
};

let server;

beforeEach(() => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  document.documentElement.innerHTML = pageHtml;
  server = fakeServer(HOUSE);
  vi.stubGlobal('fetch', (...args) => server.fetch(...args));
});

afterEach(() => {
  document.documentElement.innerHTML = '<head></head><body></body>';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('a field changed elsewhere and its neighbour changed on a page that was open before', () => {
  const { fields, missing } = (() => {
    document.documentElement.innerHTML = pageHtml;
    return blockFieldsOfPage(HOUSE);
  })();
  const blocks = [...new Set(fields.map(({ key }) => key))];

  it('tries every field of every block on the page', () => {
    expect(missing).toEqual([]);
    expect(blocks).toHaveLength(11);
  });

  it.each(blocks)('%s: both are stored, and nothing else changes', async (block) => {
    const ofBlock = fields.filter(({ key }) => key === block);
    const page = openPage(server);
    const start = server.settings;
    const wrong = [];
    for (const other of ofBlock) {
      for (const mine of ofBlock) {
        if (mine === other) continue;
        server.settings = start;
        page.reload();
        server.elsewhere(block, { [other.name]: other.stored });
        const expected = store(server.settings, { [block]: { ...server.settings[block], [mine.name]: mine.stored } });

        page.edit(mine.control, mine.value);
        await page.save();

        if (JSON.stringify(server.settings) !== JSON.stringify(expected)) wrong.push(`${other.name} undone by ${mine.name}`);
        expect(page.bar()).toBe('');
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('a save of one block', () => {
  it('reads the stored settings first and sends the complete block', async () => {
    const page = openPage(server);
    server.elsewhere('batteryChargeControl', { dryRun: true });
    const stored = structuredClone(server.settings.batteryChargeControl);

    page.edit('bccRestore', '3.41');
    await page.save();

    expect(server.requests.map(({ method, path }) => `${method} ${path}`)).toEqual(['GET /settings', 'POST /settings']);
    // Complete, with what the page has no control for: a server that fills gaps with defaults gets no gaps.
    expect(server.posts()).toEqual([{ batteryChargeControl: { ...stored, restoreVoltage: 3.41 } }]);
    expect(page.els.bccDryRun.checked).toBe(true); // the change from elsewhere shows now
  });

  it('stores nothing and says so when the settings cannot be read; the change goes with the next save', async () => {
    const page = openPage(server);
    const before = structuredClone(server.settings);
    server.on = ({ method }) => (method === 'GET' ? 'lost' : undefined);

    page.edit('bccRestore', '3.41');
    page.edit('idleDrain', '61');
    await page.save();
    expect(server.settings).toEqual(before);
    expect(server.posts()).toEqual([]);
    expect(page.bar()).toBe('Settings not saved: Failed to fetch');

    server.on = () => undefined;
    server.elsewhere('batteryChargeControl', { dryRun: true });
    await page.save();
    expect(server.settings.batteryChargeControl).toMatchObject({ dryRun: true, restoreVoltage: 3.41 });
    expect(server.settings.idleDrain_W).toBe(61);
    expect(page.bar()).toBe('');
  });

  it.each([
    ['a login page', '<!doctype html><title>Log in</title>'],
    ['nothing', ''],
    ['a list', '[]'],
  ])('stores nothing when the server answers the read with %s', async (_what, text) => {
    const page = openPage(server);
    const before = structuredClone(server.settings);
    server.on = ({ method }) => (method === 'GET' ? { ok: true, status: 200, headers: new Headers(), text: async () => text } : undefined);
    page.edit('bccRestore', '3.41');
    await page.save();
    expect(server.settings).toEqual(before);
    expect(page.bar()).toMatch(/^Settings not saved: /);
  });

  it('asks nothing extra for a setting that is saved on its own', async () => {
    const page = openPage(server);
    page.edit('idleDrain', '61');
    await page.save();
    expect(server.requests).toEqual([{ method: 'POST', path: '/settings', body: { idleDrain_W: 61 } }]);
  });
});

describe('what counts as a change', () => {
  it('a field that was set back is none: nothing is sent and the change from elsewhere stays', async () => {
    const page = openPage(server);
    server.elsewhere('batteryChargeControl', { dryRun: true, restoreVoltage: 3.3 });
    page.edit('bccDryRun', true);
    page.edit('bccDryRun', false);
    page.edit('bccRestore', '3.45');
    page.edit('bccRestore', '3.40'); // shown as 3.4
    await page.save();
    expect(server.requests).toEqual([]);
    expect(server.settings.batteryChargeControl).toMatchObject({ dryRun: true, restoreVoltage: 3.3 });
  });

  it('a value the form cannot show as stored is none either', async () => {
    // Three thresholds, of which the form has two, and more rungs than the defaults.
    server.elsewhere('cvPhase', { thresholds: [90, 94, 98].map((soc_percent) => ({ soc_percent, maxChargePower_W: 100 * (100 - soc_percent) })) });
    const page = openPage(server);
    const thresholds = structuredClone(server.settings.cvPhase.thresholds);
    page.edit('cvEnabled', true);
    await page.save();
    expect(server.settings.cvPhase).toEqual({ enabled: true, thresholds });
  });

  it('a list is one field', async () => {
    const page = openPage(server);
    server.elsewhere('batteryChargeControl', { currentLevels: [300, 100, 0], stabilizationSeconds: 45 });
    page.edit('bccLevels', '400, 180, 20, 0');
    await page.save();
    expect(server.settings.batteryChargeControl).toMatchObject({ currentLevels: [400, 180, 20, 0], stabilizationSeconds: 45 });
  });

  it('a second change starts from what the form shows after the first save', async () => {
    const page = openPage(server);
    page.edit('bccRestore', '3.41');
    await page.save();
    server.elsewhere('batteryChargeControl', { restoreVoltage: 3.3 });
    page.edit('bccStabilization', '31');
    await page.save();
    expect(server.settings.batteryChargeControl).toMatchObject({ restoreVoltage: 3.3, stabilizationSeconds: 31 });
    expect(page.els.bccRestore.value).toBe('3.3');
    page.edit('bccRestore', '3.41');
    await page.save();
    expect(server.settings.batteryChargeControl.restoreVoltage).toBe(3.41);
  });

  it('also counts on a page that was opened while the server could not be reached', async () => {
    const page = openPage({ settings: { haToken: '' } }); // the form shows its own defaults
    page.edit('bccStabilization', '31');
    await page.save();
    expect(server.settings.batteryChargeControl).toEqual({ ...HOUSE.batteryChargeControl, stabilizationSeconds: 31 });
  });
});

describe('a save that goes wrong', () => {
  it('sends a field again after an answer that got lost, also when it was set back', async () => {
    const page = openPage(server);
    server.on = ({ method }) => (method === 'POST' ? 'unheard' : undefined);
    page.edit('bccDryRun', true);
    await page.save();
    expect(server.settings.batteryChargeControl.dryRun).toBe(true); // the page can't know
    expect(page.bar()).toBe('Settings not saved: Failed to fetch');

    server.on = () => undefined;
    page.edit('bccDryRun', false);
    await page.save();
    expect(server.settings.batteryChargeControl.dryRun).toBe(false);
    expect(page.bar()).toBe('');
  });

  it('a field set back after a read that failed is no change: nothing was sent', async () => {
    const page = openPage(server);
    server.on = ({ method }) => (method === 'GET' ? 'lost' : undefined);
    page.edit('bccDryRun', true);
    await page.save();
    server.on = () => undefined;
    server.elsewhere('batteryChargeControl', { dryRun: true });
    page.edit('bccDryRun', false);
    page.edit('bccStabilization', '31');
    await page.save();
    expect(server.settings.batteryChargeControl).toMatchObject({ dryRun: true, stabilizationSeconds: 31 });
  });

  it('shows the server\'s refusal of an order that only arises with a change from elsewhere, and the values it is about', async () => {
    const page = openPage(server);
    server.elsewhere('batteryChargeControl', { reduceVoltage: 3.45 });
    page.edit('bccRestore', '3.46'); // fine with the 3.5 on this page
    page.edit('idleDrain', '61');
    await page.save();
    expect(page.bar()).toBe('Settings not saved: batteryChargeControl.restoreVoltage (3.46) must be below batteryChargeControl.reduceVoltage (3.45)');
    expect(server.settings.batteryChargeControl).toMatchObject({ restoreVoltage: 3.4, reduceVoltage: 3.45 });
    expect(server.settings.idleDrain_W).toBe(61);
    expect(page.els.bccReduce.value).toBe('3.45');
    expect(page.els.bccRestore.value).toBe('3.46');

    page.edit('bccReduce', '3.5'); // what the page showed before
    await page.save();
    expect(server.settings.batteryChargeControl).toMatchObject({ restoreVoltage: 3.46, reduceVoltage: 3.5 });
    expect(page.bar()).toBe('');
  });

  it.each([
    ['bbcBottomTop', '3.44', 'topStart', 3.42, 'batteryBalanceControl.bottomTop (3.44) must not be above batteryBalanceControl.topStart (3.42)'],
    ['bbcTopStart', '3.41', 'bottomTop', 3.43, 'batteryBalanceControl.topStart (3.41) must not be below batteryBalanceControl.bottomTop (3.43)'],
  ])('refuses %s = %s when %s became %s elsewhere: the server would raise a threshold nobody touched', async (control, value, name, stored, message) => {
    const page = openPage(server);
    server.elsewhere('batteryBalanceControl', { [name]: stored });
    const before = structuredClone(server.settings);
    page.edit(control, value);
    await page.save();
    expect(page.bar()).toBe(`Settings not saved: ${message}`);
    expect(server.settings).toEqual(before);
  });

  it.each([
    ['bbcBottomTop', 'bottomTop', 'topStart'],
    ['bbcTopStart', 'topStart', 'bottomTop'],
    ['bbcTopCap', 'topCap', 'topStart'],
    ['bbcCriticalHigh', 'criticalHighVoltage', 'topStart'],
  ])('%s: a balancing threshold may be equal to its neighbour', async (control, name, neighbour) => {
    const page = openPage(server);
    const value = server.settings.batteryBalanceControl[neighbour];
    const expected = { ...server.settings.batteryBalanceControl, [name]: value };
    page.edit(control, String(value));
    await page.save();
    expect(server.settings.batteryBalanceControl).toEqual(expected);
    expect(page.bar()).toBe('');
  });
});

describe('edits while a save is running', () => {
  function hold(server_, method) {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    server_.on = (request) => (request.method === method ? gate : undefined);
    return () => { server_.on = () => undefined; release(); };
  }

  it.each(['GET', 'POST'])('are all stored, in order, when the %s takes long', async (method) => {
    const page = openPage(server);
    server.elsewhere('batteryChargeControl', { emergencyVoltage: 3.6 });
    const release = hold(server, method);
    page.edit('bccRestore', '3.41');
    const first = page.save();
    await vi.waitFor(() => expect(server.requests.at(-1)?.method).toBe(method));
    page.edit('bccRestore', '3.42');
    page.edit('bccStabilization', '31');
    page.edit('bccDryRun', true);
    const second = page.save();
    release();
    await Promise.all([first, second]);
    expect(server.settings.batteryChargeControl).toMatchObject({
      restoreVoltage: 3.42, stabilizationSeconds: 31, dryRun: true, emergencyVoltage: 3.6, reduceVoltage: 3.5,
    });
    expect(page.els.bccRestore.value).toBe('3.42');
    expect(page.els.bccEmergency.value).toBe('3.6');
  });

  it('a field set back while its change is under way ends as it was set last', async () => {
    const page = openPage(server);
    const release = hold(server, 'POST');
    page.edit('bccDryRun', true);
    const first = page.save();
    await vi.waitFor(() => expect(server.posts()).toHaveLength(1));
    page.edit('bccDryRun', false);
    const second = page.save();
    release();
    await Promise.all([first, second]);
    expect(server.settings.batteryChargeControl.dryRun).toBe(false);
    expect(page.els.bccDryRun.checked).toBe(false);
  });
});

describe('the field with the cursor in it', () => {
  function focus(el) {
    el.focus();
    expect(document.activeElement).toBe(el);
  }

  beforeEach(() => {
    for (const panel of document.querySelectorAll('.panel-hidden')) panel.classList.remove('panel-hidden');
  });

  it('keeps what is typed while its neighbours show the changes from elsewhere, and shows its own when left', async () => {
    const page = openPage(server, { doc: document });
    server.elsewhere('batteryChargeControl', { dryRun: true, reduceVoltage: 3.45 });
    page.edit('bccStabilization', '31');
    focus(page.els.bccReduce); // changed elsewhere, not touched here
    await page.save();
    expect(page.els.bccDryRun.checked).toBe(true);
    expect(page.els.bccReduce.value).toBe('3.5');

    focus(page.els.bccStabilization); // on to a field of the same block
    await vi.waitFor(() => expect(page.els.bccReduce.value).toBe('3.45'));
    page.edit('bccStabilization', '32');
    await page.save();
    expect(server.settings.batteryChargeControl).toMatchObject({ reduceVoltage: 3.45, stabilizationSeconds: 32, dryRun: true });
  });

  it('is filled once when the cursor leaves it, comes back and leaves again at once', async () => {
    const page = openPage(server, { doc: document });
    server.elsewhere('batteryChargeControl', { reduceVoltage: 3.45 });
    page.edit('bccStabilization', '31');
    focus(page.els.bccReduce);
    await page.save();
    page.els.bccReduce.blur();
    focus(page.els.bccReduce);
    page.els.bccReduce.blur();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(page.els.bccReduce.value).toBe('3.45');
  });

  it('what is typed there afterwards wins over the value that was held back', async () => {
    const page = openPage(server, { doc: document });
    server.elsewhere('batteryChargeControl', { reduceVoltage: 3.45 });
    page.edit('bccStabilization', '31');
    focus(page.els.bccReduce);
    await page.save();
    page.edit('bccReduce', '3.48');
    page.els.bccReduce.blur();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(page.els.bccReduce.value).toBe('3.48');
    await page.save();
    expect(server.settings.batteryChargeControl.reduceVoltage).toBe(3.48);
  });
});
