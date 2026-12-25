// @vitest-environment jsdom
// Ctrl+Z after the page has put a number in a field. The browser still knows what was typed or deleted
// there before, and puts that next to the new number: 18000 becomes 1800018000. The page is the real one
// (index.html + main.js, all tabs); the undo of the browser is a model of what Chrome does.
import { beforeEach, describe, expect, it } from 'vitest';
import { leave as leaveNow } from './person.js';
import { $, numberFields, pass, useWholePage } from './whole-page.js';

const page = useWholePage({
  maxGridImport_W: 18000, minSoc_percent: 10, evTargetSoc_percent: 80, evTargetSocEntity: 'number.limit', terminalSocValuation: 'custom',
  optimizerQuickSettings: ['minSoc_percent', 'maxGridImport_W'],
});
let browser;
const saves = () => page.sent().filter((path) => path !== '/calculate');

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
  if (document.activeElement !== document.body) leaveNow(document.activeElement);
}
const leave = async () => { leaveField(); await pass(1); };

async function open(forgets = true, loading) {
  page.answers['/ha/entity/number.limit'] = () => ({ state: carLimit });
  page.answers['/vrm/refresh-settings'] = () => {
    page.server.elsewhere('maxGridImport_W', 9000);
    return { settings: page.server.settings };
  };
  page.answers['/predictions/adjustments'] = {
    adjustments: [{ id: 'a', series: 'load', mode: 'add', value_W: 300, start: '2099-01-01T00:00:00.000Z', end: '2099-01-01T01:00:00.000Z' }],
  };
  await page.open(loading);
  browser = createBrowser(forgets);
}
let carLimit;
beforeEach(() => { carLimit = 'unknown'; });

describe.each([['Chrome', true], ['a browser that keeps its old steps', false]])('Ctrl+Z in %s', (_name, forgets) => {
  it('never changes a number that came back in an emptied field, on any tab', async () => {
    await open(forgets);
    const before = page.stored();
    const wrong = [];
    // Not the CV thresholds: empty is a choice there.
    const fields = numberFields().filter((el) => !el.id.startsWith('cv-'));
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
    expect(page.stored()).toEqual(before);
    expect(saves()).toEqual([]);
    expect($('save-status').hidden).toBe(true);
  });

  it.each([
    ['a save that made another number of it', 'autosel-window-days', '5', '14', () => page.server.settings.predictionAutoSelect.windowDays, () => {}],
    ['a save that rounded the levels', 'bcc-levels', '99.6', '100, 0', () => page.server.settings.batteryChargeControl.currentLevels.join(', '), () => {}],
    ['a refresh from VRM', 'gimp', '17000', '9000', () => page.server.settings.maxGridImport_W, () => $('vrm-fetch-settings').click()],
    ['a change of the prediction settings elsewhere', 'pred-pv-history', '20', '40', () => page.server.prediction.pvConfig.historyDays, () => {
      page.server.prediction = { ...page.server.prediction, pvConfig: { ...page.server.prediction.pvConfig, historyDays: 40 } };
      $('pred-pv-mode').value = 'hybrid';
      $('pred-pv-mode').dispatchEvent(new Event('change', { bubbles: true }));
    }],
    ['a change of the same group elsewhere', 'bcc-stabilization', '45', '60', () => page.server.settings.batteryChargeControl.stabilizationSeconds, () => {
      page.server.elsewhere('batteryChargeControl', { stabilizationSeconds: 60 });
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
    page.server.requests.length = 0;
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
    expect(String(page.server.settings.maxGridImport_W)).toBe($('gimp').value);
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
    expect(page.server.settings.maxGridImport_W).toBe(17000);
    for (let i = 0; i < 3; i++) browser.undo();
    expect($('gimp').value).toBe('18000');
    await leave();
    await pass(1000);
    expect(page.server.settings.maxGridImport_W).toBe(18000);
    // Also from a number that the page has put there.
    browser.type($('minsoc'), '');
    await leave();
    browser.type($('minsoc'), '15');
    browser.undo();
    browser.undo();
    expect($('minsoc').value).toBe('10');
    await leave();
    await pass(1000);
    expect(page.server.settings.minSoc_percent).toBe(10);
  });

  it('does not mix a number that was set with the arrows of the field', async () => {
    await open(forgets);
    browser.type($('gimp'), '17000');
    browser.arrow($('gimp'), '17001');
    browser.undo();
    expect($('gimp').value).toBe('17001');
    await pass(1000);
    expect(page.server.settings.maxGridImport_W).toBe(17001);
  });

  it('does not mix what somebody typed before the page had loaded the settings', async () => {
    let answer;
    const gate = new Promise((resolve) => { answer = resolve; });
    page.server.on = () => gate;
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
    expect([$('gimp').value, page.server.settings.maxGridImport_W]).toEqual(['18000', 18000]);
  });

  it('after the limit of the car has come into the field, it stays there', async () => {
    await open(forgets);
    carLimit = '90';
    browser.type($('ev-target-soc'), '70');
    await leave();
    await pass(61_000); // read once a minute
    expect([$('ev-target-soc').value, page.server.settings.evTargetSoc_percent]).toEqual(['90', 90]);
    page.server.requests.length = 0;
    browser.undo();
    if (forgets) expect(document.activeElement).toBe(document.body);
    await pass(1000);
    expect([$('ev-target-soc').value, page.server.settings.evTargetSoc_percent]).toEqual(['90', 90]);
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
  expect([$('ev-target-soc').value, page.server.settings.evTargetSoc_percent]).toEqual(['90', 90]);
  expect([...types, ...observer.takeRecords()]).toEqual([]); // another type would move the caret to the front
  browser.undo();
  await pass(1000);
  expect([$('ev-target-soc').value, page.server.settings.evTargetSoc_percent]).toEqual(['90', 90]);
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
