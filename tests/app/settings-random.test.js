// @vitest-environment jsdom
// Three open pages, a server that also changes settings by itself, and hundreds of edits. Saves
// fail, are refused, get lost on the way back or are answered late while the person goes on
// editing. After every save the stored settings must be those of a simple model: per field, the
// last change that somebody made and that was saved wins. A number field that was emptied is no
// change: nothing is stored for it, and it shows what the page last heard that is stored. A number that
// is what the page last heard is no change either.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { snapshotUI } from '../../app/src/state.js';
import { blockFieldsOfPage, fakeServer, openPage, pageHtml, random } from './settings-pages.js';

const REFUSED = { control: 'bccReduce', key: 'batteryChargeControl', name: 'reduceVoltage', value: '35' };
const SCALARS = ['idleDrain:idleDrain_W', 'pchg:maxChargePower_W', 'evMaxPrice:evMaxPrice_cents_per_kWh', 'bwear:batteryCost_cent_per_kWh']
  .map((pair) => pair.split(':')).map(([control, key]) => ({ control, key, values: ['11', '12', '13'], stored: [11, 12, 13] }));

const at = (config, { key, name }) => (name ? config[key][name] : config[key]);
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function put(config, field, value) {
  if (field.name) config[field.key] = { ...config[field.key], [field.name]: value };
  else config[field.key] = value;
}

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

// Every field of every block with two values that the server takes in any combination.
let blockFields = null;
function fieldsWithTwoValues() {
  blockFields ??= findFieldsWithTwoValues();
  return blockFields;
}

function findFieldsWithTwoValues() {
  const settings = fakeServer().settings;
  const { els } = openPage(fakeServer());
  return blockFieldsOfPage({}).fields.map((field) => ({
    ...field,
    values: [field.value, els[field.control].type === 'checkbox' ? els[field.control].checked : els[field.control].value],
    stored: [field.stored, at(settings, field)],
  }));
}

async function run(seed, steps, services) {
  const next = random(seed);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const fields = [...fieldsWithTwoValues(), ...SCALARS];
  const count = { saves: 0, refused: 0, lost: 0, unheard: 0, late: 0, elsewhere: 0, emptied: 0, asked: 0 };
  server = fakeServer();
  const model = structuredClone(server.settings);
  const pages = [0, 1, 2].map(() => ({
    ...openPage(server, { services }), changes: new Map(), unsure: new Set(), refused: false,
    // What the server last told this page, and the fields of a lost save since then.
    heard: structuredClone(server.settings), doubt: new Set(), emptied: new Set(),
  }));
  function hears(page, settings) {
    page.heard = structuredClone(settings);
    page.doubt.clear();
  }
  for (const page of pages) page.shown = snapshotUI(page.els);

  const idOf = ({ key, name }) => (name ? `${key}.${name}` : key);
  function change(page, field = pick(fields)) {
    const i = Math.floor(next() * field.values.length);
    page.edit(field.control, field.values[i]);
    const id = idOf(field);
    page.emptied.delete(id);
    if (field.control === REFUSED.control) page.refused = false;
    const isChange = !field.name || page.unsure.has(id) || !equal(at(snapshotUI(page.els), field), at(page.shown, field));
    if (isChange) page.changes.set(id, { field, value: field.stored[i] });
    else page.changes.delete(id);
  }

  const numbers = fields.filter(({ control, name }) => name !== 'thresholds' && pages[0].els[control].matches('input[type="number"], #bcc-levels'));
  /** After a save: an emptied field shows what is stored in `settings`, and the next edit starts from that. */
  function expectFilled(page, field, settings, where) {
    const id = idOf(field);
    const now = page.els[field.control].value === '' ? undefined : at(snapshotUI(page.els), field);
    expect(now, `${where}: ${id} was emptied`).toEqual(at(settings, field)); // undefined: never stored
    put(page.shown, field, now);
    page.unsure.delete(id);
    page.emptied.delete(id);
  }
  function empty(page, field = pick(numbers)) {
    page.edit(field.control, '');
    page.changes.delete(idOf(field));
    page.emptied.add(idOf(field));
    if (field.control === REFUSED.control) page.refused = false;
    count.emptied++;
  }

  // What was saved is in the model from now on. Of these blocks, and of one that was refused, the page
  // then shows what is stored, and that is where its next changes start.
  function saved(page, sent, shows) {
    for (const [id, { field, value }] of sent) {
      put(model, field, value);
      page.unsure.delete(id);
      if (page.changes.get(id) === sent.get(id)) page.changes.delete(id);
    }
    const now = snapshotUI(page.els);
    const blocks = new Set([...sent.values()].map(({ field }) => field.key));
    if (page.refused) blocks.add(REFUSED.key);
    for (const key of blocks) {
      for (const field of fields.filter((f) => f.key === key && f.name)) {
        const id = idOf(field);
        if (page.changes.has(id)) put(page.shown, field, sent.has(id) ? at(shows, field) : at(page.shown, field));
        else {
          expect(at(now, field), `${id} after a save`).toEqual(at(model, field));
          put(page.shown, field, at(now, field));
        }
      }
    }
  }

  for (let step = 0; step < steps; step++) {
    const page = pick(pages);
    const what = next();
    if (what < 0.45) {
      change(page);
      continue;
    }
    if (what < 0.55) {
      const doubtful = numbers.filter((field) => page.doubt.has(idOf(field)));
      empty(page, pick(doubtful.length > 0 && next() < 0.7 ? doubtful : numbers));
      continue;
    }
    if (what < 0.6) { // the server, or a page that shows what is stored
      const field = pick(fields);
      const value = pick(field.stored);
      server.elsewhere(field.key, field.name ? { [field.name]: value } : value);
      put(model, field, value);
      count.elsewhere++;
      continue;
    }
    if (what < 0.64) { // nonsense, on the way to a number
      page.edit(REFUSED.control, REFUSED.value);
      page.emptied.delete(idOf(REFUSED));
      page.changes.set(idOf(REFUSED), null);
      page.refused = true;
      continue;
    }

    const where = `seed ${seed}, step ${step}`;
    const emptied = numbers.filter((field) => page.emptied.has(idOf(field)));
    const lost = emptied.filter((field) => page.doubt.has(idOf(field))); // only the server can tell what to put back
    const fault = pick(lost.length > 0 ? ['none', 'read lost', 'lost', 'unheard'] : ['none', 'none', 'none', 'read lost', 'lost', 'unheard', 'late read', 'late']);
    const shows = snapshotUI(page.els);
    for (const [id, change] of page.changes) {
      if (change && !change.field.name && !page.doubt.has(id) && equal(change.value, at(page.heard, change.field))) page.changes.delete(id);
    }
    // One wrong field holds back itself, and nothing else.
    const sent = new Map([...page.changes].filter(([id]) => !(page.refused && id === idOf(REFUSED))));
    const hasBlock = [...page.changes.keys()].some((id) => id.includes('.'));
    let release = () => {};
    const gate = new Promise((resolve) => { release = resolve; });
    server.on = ({ method }) => {
      if (method === 'GET') return fault === 'read lost' ? 'lost' : fault === 'late read' ? { late: gate } : undefined;
      return fault === 'lost' || fault === 'unheard' ? fault : fault === 'late' ? { late: gate } : undefined;
    };
    const before = structuredClone(server.settings);
    const saving = page.save();
    if (fault.startsWith('late') && page.changes.size > 0) {
      await vi.waitFor(() => expect(server.requests.length).toBeGreaterThan(0));
      // From here on a field that is under way counts as shown with the value that was sent.
      for (const [id, { field }] of sent) {
        put(page.shown, field, at(shows, field));
        page.unsure.delete(id);
      }
      // Emptied fields were filled again before the save left; the next edits start from that.
      for (const field of emptied.splice(0)) expectFilled(page, field, page.heard, where);
      for (let i = 0; i < 3; i++) change(page, pick(fields.filter(({ control }) => control !== REFUSED.control)));
      empty(page, pick(numbers.filter(({ control }) => control !== REFUSED.control)));
      count.late++;
    }
    release();
    await saving;
    count.saves++;

    const cannotAsk = lost.length > 0 && fault === 'read lost';
    const failed = cannotAsk || (page.changes.size > 0 && (fault === 'lost' || fault === 'unheard' || (fault === 'read lost' && hasBlock)));
    if (page.refused) count.refused++;
    if (lost.length > 0) count.asked++;
    if (page.changes.size === 0 && sent.size === 0) {
      expect(server.requests.map(({ method }) => method), `${where}: nothing to save`).toEqual(lost.length > 0 ? ['GET'] : []);
    }
    if (!cannotAsk) {
      // What it heard before this save; the answer of the save is newer, for the blocks it saved.
      const answered = !failed && sent.size > 0;
      for (const field of emptied) {
        const isSaved = answered && [...sent.values()].some((other) => other.field.key === field.key);
        const isRefusedBlock = page.refused && field.key === REFUSED.key && !['read lost', 'lost', 'unheard'].includes(fault);
        expectFilled(page, field, isSaved ? server.settings : lost.includes(field) || isRefusedBlock ? before : page.heard, `${where}, ${fault}`);
      }
      for (const field of lost) {
        put(page.heard, field, at(before, field));
        page.doubt.delete(idOf(field));
      }
      if (hasBlock && fault !== 'read lost') hears(page, before);
      if (answered) hears(page, server.settings);
    }
    if (failed && fault === 'unheard' && !page.refused) {
      count.unheard++;
      for (const [id, { field, value }] of sent) { put(model, field, value); page.unsure.add(id); page.doubt.add(id); }
    } else if (failed) {
      count.lost++;
      // It may have been stored for all the page knows.
      if (fault !== 'read lost') {
        for (const id of page.changes.keys()) {
          page.unsure.add(id);
          page.doubt.add(id);
        }
      }
      if (fault === 'unheard') Object.assign(model, structuredClone(server.settings));
      else expect(server.settings, `step ${step}: ${fault}`).toEqual(before);
    } else saved(page, sent, shows);

    server.requests.length = 0;
    expect(server.settings, `seed ${seed}, step ${step}: ${fault}`).toEqual(model);
    expect(page.bar() !== '', `step ${step}: ${page.bar()}`).toBe(failed || page.refused);
  }
  return count;
}

describe('hundreds of edits on three pages', () => {
  const total = {};

  it.each([1, 2, 3, 4])('leave what the last person set (seed %i)', async (seed) => {
    for (const [what, n] of Object.entries(await run(seed, 300))) total[what] = (total[what] ?? 0) + n;
  });

  it('with enough of everything that can go wrong', () => {
    for (const [what, n] of Object.entries(total)) expect(n, what).toBeGreaterThan(5);
  });

  it('and this test notices a page that sends its whole block', async () => {
    const { saveStoredSettings } = await import('../../app/src/api/api.js');
    await expect(run(1, 300, { saveConfig: (config) => saveStoredSettings(config) })).rejects.toThrow(/step \d+/);
  });
});
