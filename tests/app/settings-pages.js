// Several open pages on one server, for the tests about settings that are changed in more than one
// place. The pages are the real index.html with the real save code; the server is the server's own
// validation, merge and normalisation behind a `fetch` that can fail, refuse or answer late.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { vi } from 'vitest';
import { getElements } from '../../app/src/ui-binding.js';
import { hydrateUI, settingsKeysForElement, snapshotUI } from '../../app/src/state.js';
import { createOptimizerController } from '../../app/src/optimizer-controller.js';
import {
  mergeSettings, normalizeSettings, sanitizeSettingsResponse, validateSettingsPatch,
} from '../../api/services/settings-schema.ts';
import { normalizePredictionConfigPatch } from '../../api/services/prediction-config-schema.ts';
import defaultSettings from '../../api/defaults/default-settings.json';
import defaultPredictionConfig from '../../api/defaults/default-prediction-config.json';

export const pageHtml = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '../../app/index.html'), 'utf8')
  .replace(/^<!doctype html>/i, '');

/** Numbers between 0 and 1, the same for each run with this seed. */
export function random(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const isBlock = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** What POST /settings stores; throws like the server. */
export function store(previous, patch) {
  validateSettingsPatch(patch);
  return normalizeSettings(mergeSettings(previous, patch), { savingPatch: patch, previous });
}

const answer = (status, body) => ({
  ok: status < 400, status, headers: new Headers(), text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

/**
 * The server. `requests` lists every request; `on(request)` can delay one (return a promise), or
 * return 'lost' (never reached the server), 'unheard' (done, but the answer is lost) or an answer.
 */
export function fakeServer(settings = {}, prediction = {}) {
  const server = {
    settings: normalizeSettings({ ...structuredClone(defaultSettings), ...settings }),
    prediction: { ...structuredClone(defaultPredictionConfig), ...prediction },
    requests: [],
    on: () => undefined,
  };
  const handle = (method, path, body) => {
    try {
      if (path === '/settings') {
        if (method === 'POST') server.settings = store(server.settings, body);
        const shown = sanitizeSettingsResponse(server.settings);
        return answer(200, method === 'POST' ? { message: 'saved', settings: shown } : shown);
      }
      if (path === '/predictions/config') {
        if (method === 'POST') server.prediction = { ...server.prediction, ...normalizePredictionConfigPatch(body) };
        return answer(200, method === 'POST' ? { message: 'saved', config: server.prediction } : server.prediction);
      }
    } catch (error) {
      return answer(error.statusCode ?? 500, { error: error.message });
    }
    return answer(404, { error: `no ${path} in this test` });
  };
  server.fetch = async (url, { method = 'GET', body } = {}) => {
    const request = { method, path: url.replace(/^\./, ''), body: body && JSON.parse(body) };
    server.requests.push(request);
    const what = await server.on(request);
    if (what === 'lost') throw new TypeError('Failed to fetch');
    if (what?.status) return what;
    const result = handle(method, request.path, request.body);
    if (what === 'unheard') throw new TypeError('Failed to fetch');
    if (what?.late) await what.late;
    return result;
  };
  /** Somebody changes fields of `key` on another page that shows what is stored. */
  server.elsewhere = (key, change) => {
    server.settings = store(server.settings, { [key]: isBlock(change) ? { ...server.settings[key], ...change } : change });
  };
  server.posts = () => server.requests.filter(({ method }) => method === 'POST').map(({ body: sent }) => sent);
  return server;
}

/** A page of its own, opened now: it shows what `server` holds at this moment. */
export function openPage(server, { doc = new DOMParser().parseFromString(pageHtml, 'text/html'), services = {} } = {}) {
  const main = globalThis.document;
  vi.stubGlobal('document', doc);
  const els = getElements();
  vi.stubGlobal('document', main);
  hydrateUI(els, sanitizeSettingsResponse(server.settings));
  const controller = createOptimizerController({
    els,
    services: {
      debounce: (fn) => Object.assign(() => fn(), { cancel() {} }),
      requestRemoteSolve: async () => ({ rows: [], summary: {} }),
      ...services,
    },
  });
  controller.trackSettingsEdits(doc);
  return {
    els,
    controller,
    /** As after a reload. */
    reload: () => hydrateUI(els, sanitizeSettingsResponse(server.settings)),
    save: () => controller.persistConfig(),
    bar: () => (els.saveStatus.hidden ? '' : els.saveStatus.textContent),
    edit: (control, value) => edit(els[control], value),
  };
}

/** What a person does: change a control, which fires its event. */
export function edit(el, value) {
  if (el.type === 'checkbox') el.checked = value;
  else el.value = value;
  el.dispatchEvent(new Event(el.type === 'checkbox' || el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
}

function candidates(el) {
  if (el.type === 'checkbox') return [!el.checked];
  if (el.tagName === 'SELECT') return [...el.options].map((option) => option.value).filter((value) => value !== el.value);
  if (el.type === 'time') return ['04:17', '05:23'];
  const n = Number(el.value);
  if (el.value !== '' && Number.isFinite(n)) {
    return [0.001, 0.01, 0.1, 1, 5, 100].flatMap((d) => [n + d, n - d]).map((x) => String(Number(x.toFixed(4))));
  }
  return ['320, 110, 0', '2027-02-03T00:00:00+01:00', 'https://example.org/prices', 'other_value', `${el.value}_x`];
}

/**
 * Every field of every setting that is saved as one block, found by trying the controls of the
 * page: [{ key, name, control, value, stored }], where typing `value` into `control` makes the
 * server store `stored` in that field and change nothing else.
 */
export function blockFieldsOfPage(settings) {
  const probe = fakeServer(settings);
  const { els } = openPage(probe);
  const before = snapshotUI(els);
  const found = new Map();
  for (const [control, el] of Object.entries(els)) {
    const [key] = settingsKeysForElement(els, el);
    if (!key || !isBlock(before[key])) continue;
    const old = el.type === 'checkbox' ? el.checked : el.value;
    for (const value of candidates(el)) {
      if (el.type === 'checkbox') el.checked = value;
      else el.value = value;
      const now = snapshotUI(els)[key];
      const changed = Object.keys(now).filter((name) => JSON.stringify(now[name]) !== JSON.stringify(before[key][name]));
      let stored = null;
      try { stored = store(probe.settings, { [key]: now })[key]; } catch { /* refused: try the next value */ }
      const different = stored === null ? [] : Object.keys(stored)
        .filter((name) => JSON.stringify(stored[name]) !== JSON.stringify(probe.settings[key][name]));
      if (changed.length !== 1 || different.length !== 1 || different[0] !== changed[0]) continue;
      if (!found.has(`${key}.${changed[0]}`)) {
        found.set(`${key}.${changed[0]}`, { key, name: changed[0], control, value, stored: stored[changed[0]] });
      }
      break;
    }
    if (el.type === 'checkbox') el.checked = old;
    else el.value = old;
  }
  const missing = Object.entries(before).filter(([, value]) => isBlock(value))
    .flatMap(([key, value]) => Object.keys(value).map((name) => `${key}.${name}`)).filter((field) => !found.has(field));
  return { fields: [...found.values()], missing };
}
