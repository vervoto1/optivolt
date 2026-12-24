// @vitest-environment jsdom
// Ctrl+Z after the page has put a number in a field. The browser still knows what was typed or deleted
// there before, and puts that next to the new number: 18000 becomes 1800018000. The page is the real one
// (index.html + main.js, all tabs); the undo of the browser is a model of what Chrome does.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeServer, pageHtml } from './settings-pages.js';

const PREDICTION = {
  activeType: 'historical',
  sensors: [{ id: 'sensor.load', name: 'Load' }, { id: 'sensor.pv', name: 'PV' }],
  derived: [],
  historicalPredictor: { sensor: 'Load', lookbackWeeks: 6, dayFilter: 'all', aggregation: 'median' },
  fixedPredictor: { load_W: 200 },
  temperaturePredictor: { sensor: 'Load', lookbackWeeks: 5, dayFilter: 'all', bins: 4 },
  pvConfig: { latitude: 51, longitude: 4, historyDays: 30, pvSensor: 'PV', pvMode: 'hourly', pvModel: 'clearSkyRatio' },
};
const SETTINGS = {
  maxGridImport_W: 18000, minSoc_percent: 10, evTargetSoc_percent: 80, evTargetSocEntity: 'number.limit', terminalSocValuation: 'custom',
  optimizerQuickSettings: ['minSoc_percent', 'maxGridImport_W'],
};
const NUMBERS = 'input[type="number"], [data-number-list]';

let server;
let browser;
let listeners; // on the document and the window, which outlive a page here
let carLimit;
const $ = (id) => document.getElementById(id);
const pass = (ms) => vi.advanceTimersByTimeAsync(ms);
const saves = () => server.requests.filter(({ path }) => path === '/settings' || path === '/predictions/config').map(({ method, path }) => `${method} ${path}`);
const stored = () => structuredClone({ settings: server.settings, prediction: server.prediction });

/**
 * The undo of a browser: one list for the whole page. `forgets`: it drops the steps of a field that
 * changed its type, as Chrome does. A step puts back the text it removed, where that was, whatever the
 * field holds by now.
 */
function createBrowser(forgets) {
  const undos = [];
  const redos = [];
  const forgetNow = (records) => {
    if (!forgets) return;
    const changed = records.filter(({ target, oldValue }) => target.getAttribute('type') !== oldValue).map(({ target }) => target);
    for (const list of [undos, redos]) list.splice(0, list.length, ...list.filter(({ el }) => !changed.includes(el)));
  };
  const observer = new MutationObserver(forgetNow);
  observer.observe(document, { subtree: true, attributeOldValue: true, attributeFilter: ['type'] });
  const forget = () => forgetNow(observer.takeRecords());
  function apply(from, to, inputType) {
    forget();
    const step = from.pop();
    if (!step) return;
    const { el, removed, put } = step;
    to.push({ el, removed: put, put: removed });
    if (document.activeElement !== el) leaveField();
    el.focus();
    el.value = removed + (el.value.startsWith(put) ? el.value.slice(put.length) : el.value);
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType }));
  }
  return {
    type(el, text) {
      forget();
      if (document.activeElement !== el) leaveField();
      el.focus();
      expect(document.activeElement).toBe(el);
      undos.push({ el, removed: el.value, put: text });
      redos.length = 0;
      el.value = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    },
    /** The arrows of a number field: no step. */
    arrow(el, text) {
      el.value = text;
      el.dispatchEvent(new Event('input', { bubbles: true }));
    },
    undo: () => apply(undos, redos, 'historyUndo'),
    redo: () => apply(redos, undos, 'historyRedo'),
  };
}
function leaveField() {
  const el = document.activeElement;
  if (el === document.body) return;
  el.dispatchEvent(new Event('change', { bubbles: true }));
  el.blur();
}
const leave = async () => { leaveField(); await pass(1); };

/** `loading`: what somebody does before the page has its settings. */
async function open(forgets = true, loading = () => {}) {
  document.documentElement.innerHTML = pageHtml.replace(/<script\b[^]*?<\/script>/g, '');
  vi.resetModules();
  await import('../../app/main.js');
  loading();
  await pass(1000);
  $('tab-predictions').click();
  await pass(2000);
  // jsdom gives no focus to a field that is not shown.
  for (const name of ['panel-hidden', 'hidden']) for (const el of document.querySelectorAll(`.${name}`)) el.classList.remove(name);
  browser = createBrowser(forgets);
  server.requests.length = 0;
}

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse('2026-12-24T09:00:00Z') });
  for (const method of ['error', 'warn']) vi.spyOn(console, method).mockImplementation(() => {});
  vi.stubGlobal('Chart', class { update() {} destroy() {} });
  HTMLCanvasElement.prototype.getContext = function getContext() { return { canvas: this }; };
  listeners = [];
  for (const target of [document, window]) {
    const add = target.addEventListener.bind(target);
    vi.spyOn(target, 'addEventListener').mockImplementation((...args) => { listeners.push([target, args]); add(...args); });
  }
  server = fakeServer(SETTINGS, PREDICTION);
  carLimit = 'unknown';
  vi.stubGlobal('fetch', async (url, init) => {
    const path = url.replace(/^\./, '');
    if (path === '/settings' || path === '/predictions/config') return server.fetch(url, init);
    if (path === '/vrm/refresh-settings') {
      server.elsewhere('maxGridImport_W', 9000);
      return new Response(JSON.stringify({ settings: server.settings }));
    }
    if (path === '/predictions/adjustments') {
      const day = '2099-01-01T0';
      return new Response(JSON.stringify({ adjustments: [{ id: 'a', series: 'load', mode: 'add', value_W: 300, start: `${day}0:00:00.000Z`, end: `${day}1:00:00.000Z` }] }));
    }
    if (path.startsWith('/ha/entity/')) return new Response(JSON.stringify({ state: carLimit }));
    return new Response(path === '/calculate' ? '{"solverStatus":"Optimal","rows":[],"summary":{}}' : '{}');
  });
});

afterEach(() => {
  vi.clearAllTimers();
  for (const [target, args] of listeners) target.removeEventListener(...args);
  document.documentElement.innerHTML = '<head></head><body></body>';
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe.each([['Chrome', true], ['a browser that keeps its old steps', false]])('Ctrl+Z in %s', (_name, forgets) => {
  it('never changes a number that came back in an emptied field, on any tab', async () => {
    await open(forgets);
    const before = stored();
    const wrong = [];
    // Not the CV thresholds: empty is a choice there.
    const fields = [...document.querySelectorAll(NUMBERS)].filter((el) => !/^(cv|forecast-adjustment)-/.test(el.id) && el.value !== '' && !el.disabled);
    expect(fields.length).toBeGreaterThan(70);
    for (const el of fields) {
      const number = el.value;
      browser.type(el, '');
      await pass(1000);
      await leave();
      const shown = [el.value];
      for (const press of ['undo', 'undo', 'redo', 'undo']) {
        browser[press]();
        shown.push(el.value);
      }
      await pass(1000);
      await leave();
      await pass(1000);
      shown.push(el.value);
      if (shown.some((text) => text !== number)) wrong.push(`${el.id}: ${number} -> ${shown}`);
    }
    expect(wrong).toEqual([]);
    expect(stored()).toEqual(before);
    if (forgets) expect(saves()).toEqual([]); // the other one goes to the field, and what it shows is saved when it is left
    expect($('save-status').hidden).toBe(true);
  });

  it.each([
    ['a save that made another number of it', 'autosel-window-days', '5', '14', () => server.settings.predictionAutoSelect.windowDays, () => {}],
    ['a save that rounded the levels', 'bcc-levels', '99.6', '100, 0', () => server.settings.batteryChargeControl.currentLevels.join(', '), () => {}],
    ['a refresh from VRM', 'gimp', '17000', '9000', () => server.settings.maxGridImport_W, () => $('vrm-fetch-settings').click()],
    ['a change of the prediction settings elsewhere', 'pred-pv-history', '20', '40', () => server.prediction.pvConfig.historyDays, () => {
      server.prediction = { ...server.prediction, pvConfig: { ...server.prediction.pvConfig, historyDays: 40 } };
      $('pred-pv-mode').value = 'hybrid';
      $('pred-pv-mode').dispatchEvent(new Event('change', { bubbles: true }));
    }],
    ['a change of the same group elsewhere', 'bcc-stabilization', '45', '60', () => server.settings.batteryChargeControl.stabilizationSeconds, () => {
      server.elsewhere('batteryChargeControl', { stabilizationSeconds: 60 });
      $('bcc-dry-run').click();
    }],
  ])('after %s, the field keeps showing what is stored', async (_what, id, typed, shows, value, then) => {
    await open(forgets);
    browser.type($(id), typed);
    await pass(1000);
    await leave();
    await pass(1000);
    then();
    await pass(3000);
    expect([$(id).value, String(value())]).toEqual([shows, shows]);
    server.requests.length = 0;
    for (const press of ['undo', 'undo', 'redo', 'redo']) {
      browser[press]();
      expect($(id).value).toBe(shows);
      if (forgets) expect(document.activeElement).toBe(document.body); // nothing left to undo that takes the cursor there
    }
    await pass(3000);
    expect([$(id).value, String(value())]).toEqual([shows, shows]);
    expect(saves()).toEqual([]);
  });

  it('in a pinned copy: neither the copy nor its field gets another number', async () => {
    await open(forgets);
    const copy = $('optimizer-quick-maxGridImport_W');
    browser.type(copy, '');
    await leave();
    browser.type($('gimp'), '17000'); // the page writes in the copy
    await pass(1000);
    await leave();
    browser.type($('gimp'), '');
    await leave();
    for (const press of ['undo', 'undo', 'undo', 'redo']) {
      browser[press]();
      expect(['17000', '18000']).toContain($('gimp').value);
      expect(copy.value).toBe($('gimp').value);
    }
    await pass(1000);
    expect(String(server.settings.maxGridImport_W)).toBe($('gimp').value);
  });

  it('still undoes what somebody typed, in the field and after a save that left it as it was', async () => {
    await open(forgets);
    browser.type($('gimp'), '1');
    browser.type($('gimp'), '17');
    browser.undo();
    expect($('gimp').value).toBe('1');
    browser.redo();
    expect($('gimp').value).toBe('17');
    browser.type($('gimp'), '17000');
    await pass(1000);
    await leave();
    await pass(1000);
    expect(server.settings.maxGridImport_W).toBe(17000);
    for (let i = 0; i < 3; i++) browser.undo();
    expect($('gimp').value).toBe('18000');
    await pass(1000);
    expect(server.settings.maxGridImport_W).toBe(18000);
    // Also from a number that the page has put there.
    browser.type($('minsoc'), '');
    await leave();
    browser.type($('minsoc'), '15');
    browser.undo();
    browser.undo();
    expect($('minsoc').value).toBe('10');
    await pass(1000);
    expect(server.settings.minSoc_percent).toBe(10);
  });

  it('does not mix a number that was set with the arrows of the field', async () => {
    await open(forgets);
    browser.type($('gimp'), '17000');
    browser.arrow($('gimp'), '17001');
    browser.undo();
    expect($('gimp').value).toBe('17001');
    await pass(1000);
    expect(server.settings.maxGridImport_W).toBe(17001);
  });

  it('does not mix what somebody typed before the page had loaded the settings', async () => {
    let answer;
    const gate = new Promise((resolve) => { answer = resolve; });
    server.on = () => gate;
    let early;
    await open(forgets, () => {
      early = createBrowser(forgets);
      for (const panel of document.querySelectorAll('.panel-hidden')) panel.classList.remove('panel-hidden');
      early.type($('gimp'), '5');
      early.type($('gimp'), '');
      answer();
    });
    expect($('gimp').value).toBe('18000');
    for (const press of ['undo', 'undo', 'redo']) early[press]();
    expect($('gimp').value).toBe('18000');
    await pass(1000);
    expect([$('gimp').value, server.settings.maxGridImport_W]).toEqual(['18000', 18000]);
  });

  it('after the limit of the car has come into the field, it stays there', async () => {
    await open(forgets);
    carLimit = '90';
    browser.type($('ev-target-soc'), '70');
    await leave();
    await pass(61_000); // read once a minute
    expect([$('ev-target-soc').value, server.settings.evTargetSoc_percent]).toEqual(['90', 90]);
    server.requests.length = 0;
    browser.undo();
    if (forgets) expect(document.activeElement).toBe(document.body);
    await pass(1000);
    expect([$('ev-target-soc').value, server.settings.evTargetSoc_percent]).toEqual(['90', 90]);
    expect(saves()).toEqual([]);
  });
});

it('a number that the page puts in the field somebody is in: the caret stays, and an undo does not mix it', async () => {
  await open();
  carLimit = '90';
  browser.type($('ev-target-soc'), '7');
  $('ev-target-soc-entity').dispatchEvent(new Event('blur')); // reads the limit, which enables the button
  await pass(1000);
  const types = [];
  const observer = new MutationObserver((records) => types.push(...records));
  observer.observe($('ev-target-soc'), { attributes: true, attributeFilter: ['type'] });
  expect(document.activeElement).toBe($('ev-target-soc'));
  $('ev-target-soc-quick-set').onclick();
  await pass(1000);
  expect([$('ev-target-soc').value, server.settings.evTargetSoc_percent]).toEqual(['90', 90]);
  expect([...types, ...observer.takeRecords()]).toEqual([]); // another type would move the caret to the front
  browser.undo();
  await pass(1000);
  expect([$('ev-target-soc').value, server.settings.evTargetSoc_percent]).toEqual(['90', 90]);
});

it('also in the dialog for a forecast adjustment', async () => {
  await open();
  $('forecast-adjustment-popover').scrollIntoView = () => {}; // not in jsdom
  browser.type($('forecast-adjustment-watts'), '500');
  browser.type($('forecast-adjustment-watts'), '');
  await leave();
  $('prediction-adjustments-list').querySelector('button').click();
  expect($('forecast-adjustment-watts').value).toBe('300');
  browser.undo();
  expect($('forecast-adjustment-watts').value).toBe('300');
});
