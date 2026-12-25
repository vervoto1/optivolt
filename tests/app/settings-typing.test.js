// @vitest-environment jsdom
// A number counts once the person is done with the field: he leaves it, presses Enter, or asks for a
// plan. Until then it is no value: 35000 that is deleted slowly is not 3500, 350 and 35 on the way.
import { describe, expect, it } from 'vitest';
import { edit, leave, typeIn } from './person.js';
import { $, numberFields, pass, useWholePage } from './whole-page.js';

const page = useWholePage({
  batteryCapacity_Wh: 35000, minSoc_percent: 10, maxSoc_percent: 90, maxGridImport_W: 18000, terminalSocValuation: 'custom', terminalSocCustomPrice_cents_per_kWh: 7,
  autoCalculate: { enabled: false, intervalMinutes: 5, updateData: true, writeToVictron: true },
  optimizerQuickSettings: ['batteryCapacity_Wh', 'maxGridImport_W'],
});
const bar = () => ($('save-status').hidden ? '' : $('save-status').textContent);
const press = (el, key, init = {}) => el.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, ...init }));
/** Enter in a field: the browser fires `change`, and the cursor stays. */
const enter = (el) => { press(el, 'Enter'); el.dispatchEvent(new Event('change', { bubbles: true })); };
/** One step of the arrows of a number field, as a browser does it. */
function step(el) {
  el.focus();
  el.stepUp();
  for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
}
/** Types `text` key by key, and stops to think after each one. */
async function typeSlowly(el, text) {
  for (let i = 1; i <= text.length; i++) {
    typeIn(el, text.slice(0, i));
    await pass(1000);
  }
}
const isAutosolve = (el) => (el.dataset.optimizerQuickMirror ? $('cap') : el).matches('[data-settings-input]:not([data-no-autosolve])');
/** Another number that the field takes: one step up or down. */
function neighbour(el) {
  if (el.matches('[data-number-list]')) return '300, 100, 0';
  const old = el.value;
  el.stepUp();
  if (el.value === old) el.stepDown();
  const next = el.value;
  el.value = old;
  return next;
}

describe('every number field, on every tab and in the pinned copies', () => {
  it('stores and says nothing while it is typed in, and saves once when it is left', async () => {
    await page.open();
    const fields = numberFields();
    expect(fields.length).toBeGreaterThan(75);
    const wrong = [];
    for (const el of fields) {
      const next = neighbour(el);
      const before = JSON.stringify(page.stored());
      page.server.requests.length = 0;
      await typeSlowly(el, next);
      if (page.sent().length > 0 || JSON.stringify(page.stored()) !== before || bar()) wrong.push(`${el.id}: while typing ${page.sent()} ${bar()}`);
      leave(el);
      await pass(0); // at once: not after a pause
      const plans = page.sent().filter((path) => path === '/calculate').length;
      const saves = page.sent().length - plans;
      // Half of a CV threshold would not be stored; both are here. Two thresholds of a pair can be in the wrong order.
      if (saves !== 1 || plans !== (isAutosolve(el) ? 1 : 0)) wrong.push(`${el.id}: ${saves} saves, ${plans} plans ${bar()}`);
      await pass(1000);
      if (JSON.stringify(page.stored()) === before) wrong.push(`${el.id}: ${next} is not stored ${bar()}`);
      if (page.sent().length !== saves + plans) wrong.push(`${el.id}: ${page.sent()}`);
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  it('gets its number back when it was deleted slowly and left empty, without a request', async () => {
    await page.open();
    const before = page.stored();
    const wrong = [];
    for (const el of numberFields().filter(({ id }) => !id.startsWith('cv-'))) {
      const old = el.value;
      for (let i = old.length - 1; i >= 0; i--) {
        typeIn(el, old.slice(0, i));
        await pass(700);
      }
      if (el.value !== '') wrong.push(`${el.id}: ${el.value} while he is in it`);
      leave(el);
      await pass(0);
      if (el.value !== old) wrong.push(`${el.id}: ${old} -> ${el.value}`);
      await pass(1000);
    }
    expect(wrong).toEqual([]);
    expect(page.server.requests.filter(({ path }) => path !== '/battery' && !path.startsWith('/calculate/last'))).toEqual([]);
    expect(page.stored()).toEqual(before);
  }, 60_000);

  it('is no change when it is left as it was', async () => {
    await page.open();
    const before = page.stored();
    for (const el of numberFields()) {
      const old = el.value;
      typeIn(el, `${old}1`);
      await pass(700);
      typeIn(el, old);
      el.blur(); // no `change`: the text is the same as before
      await pass(700);
    }
    expect(page.sent()).toEqual([]);
    expect(page.stored()).toEqual(before);
  }, 60_000);
});

describe('what makes a number count', () => {
  it('Enter, with the cursor still in the field', async () => {
    await page.open();
    await typeSlowly($('cap'), '30000');
    enter($('cap'));
    await pass(0);
    expect(page.sent()).toEqual(['/settings', '/calculate']);
    expect(page.server.settings.batteryCapacity_Wh).toBe(30000);
    leave($('cap')); // and nothing more when he leaves it
    await pass(1000);
    expect(page.sent()).toHaveLength(2);
  });

  it('another window or tab: the field loses the cursor, and still is the active one', async () => {
    await page.open();
    typeIn($('cap'), '30000');
    $('cap').dispatchEvent(new FocusEvent('blur'));
    await pass(0);
    expect(document.activeElement).toBe($('cap'));
    expect(page.server.settings.batteryCapacity_Wh).toBe(30000);
  });

  it.each([['on the Optimizer tab', false], ['on another tab, where the button is not shown', true]])('Ctrl+Enter %s: one plan, made with the new number', async (_where, isHidden) => {
    await page.open();
    if (isHidden) $('run').focus = () => {};
    let plannedWith;
    page.answers['/calculate'] = () => { plannedWith = page.server.settings.batteryCapacity_Wh; return { rows: [], summary: {} }; };
    typeIn($('cap'), '30000');
    press($('cap'), 'Enter', { ctrlKey: true });
    await pass(1000);
    expect(page.sent()).toEqual(['/settings', '/calculate']);
    expect(plannedWith).toBe(30000);
  });

  it('Ctrl+Enter in a field of the Predictions tab: the plan waits for that save', async () => {
    await page.open();
    page.server.on = () => new Promise((resolve) => { setTimeout(resolve, 300); });
    typeIn($('pred-pv-history'), '45');
    press($('pred-pv-history'), 'Enter', { ctrlKey: true });
    await pass(400);
    expect(page.sent()).toEqual(['/predictions/config']);
    await pass(1000);
    expect(page.sent()).toEqual(['/predictions/config', '/calculate']);
    expect(page.server.prediction.pvConfig.historyDays).toBe(45);
  });

  it.each([['cap', '30000', 'which asks for a plan itself'], ['shore-opt-step-a', '0.7', 'which asks for none']])(
    'a click on Recompute right after %s = %s, %s: one plan, made with the new number', async (id, text) => {
      await page.open();
      const planned = [];
      page.answers['/calculate'] = async () => { planned.push(JSON.stringify(page.server.settings)); await new Promise((resolve) => { setTimeout(resolve, 500); }); return { rows: [], summary: {} }; };
      typeIn($(id), text);
      leave($(id)); // the mouse goes down on the button
      await pass(80);
      $('run').click(); // and up
      await pass(3000);
      expect(page.sent()).toEqual(['/settings', '/calculate']);
      expect(planned).toEqual([expect.stringContaining(text)]);
    },
  );

  const wheel = (el) => {
    el.stepUp();
    el.dispatchEvent(new Event('input', { bubbles: true }));
  };
  const stepInFirefox = (el) => {
    el.stepUp();
    el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertReplacementText' }));
  };
  it.each([['the arrows of the field', step], ['the wheel, which gives no change event', wheel], ['the arrows in Firefox', stepInFirefox]])(
    '%s: each step is a number, and a quick series is one save and one plan after the pause', async (_what, stepUp) => {
      await page.open();
      $('minsoc').focus();
      for (let i = 0; i < 5; i++) {
        stepUp($('minsoc'));
        await pass(100);
      }
      expect(page.sent()).toEqual([]);
      await pass(1000);
      expect(page.sent()).toEqual(['/settings', '/calculate']);
      expect(page.server.settings.minSoc_percent).toBe(15);
    },
  );

  it.each([['the arrows', step], ['the wheel', wheel]])('a step with %s after typing counts, with what was typed', async (_what, stepUp) => {
    await page.open();
    typeIn($('minsoc'), '20');
    stepUp($('minsoc'));
    await pass(1000);
    expect(page.server.settings.minSoc_percent).toBe(21);
  });

  it('a number that comes in a field without the cursor in it counts after the pause: nobody will leave it', async () => {
    await page.open();
    $('cap').value = '30000';
    $('cap').dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    await pass(1000);
    expect(page.server.settings.batteryCapacity_Wh).toBe(30000);
  });

  it('the number that this page still shows, when it has heard of another one: that is a change', async () => {
    await page.open();
    page.server.elsewhere('maxGridImport_W', 16000);
    edit($('cap'), '30000'); // the answer has all settings
    await pass(1000);
    expect($('gimp').value).toBe('18000');
    edit($('gimp'), '18000');
    await pass(1000);
    expect(page.server.settings.maxGridImport_W).toBe(18000);
  });

  it('the number that is stored already, on a page that still shows another one: no request, and it stays', async () => {
    await page.open();
    page.server.elsewhere('maxGridImport_W', 16000);
    edit($('cap'), '30000');
    await pass(1000);
    page.server.requests.length = 0;
    edit($('gimp'), '16000');
    await pass(1000);
    expect([$('gimp').value, page.sent()]).toEqual(['16000', []]);
  });

  it('the old number again, after a save whose answer got lost: that is a change, for the new one may be stored', async () => {
    await page.open();
    page.server.on = ({ method }) => (method === 'POST' ? 'unheard' : undefined);
    edit($('cap'), '30000');
    await pass(1000);
    expect(page.server.settings.batteryCapacity_Wh).toBe(30000);
    page.server.on = () => undefined;
    edit($('cap'), '35000');
    await pass(1000);
    expect([page.server.settings.batteryCapacity_Wh, bar()]).toEqual([35000, '']);
  });

  it('a number that is the same as the stored one is shown as that again', async () => {
    await page.open();
    typeIn($('minsoc'), '010');
    leave($('minsoc'));
    await pass(0);
    expect([$('minsoc').value, page.sent()]).toEqual(['10', []]);
  });

  it('a refused number says so when the field is left, not while it is typed', async () => {
    await page.open();
    await typeSlowly($('minsoc'), '95');
    expect([bar(), page.sent()]).toEqual(['', []]);
    leave($('minsoc'));
    await pass(1000);
    expect(bar()).toContain('minSoc_percent (95)');
    expect($('minsoc').value).toBe('95');
    expect(page.sent()).toEqual(['/settings', '/calculate']); // asked once
    // While he types another one the message stays: it is still true.
    typeIn($('minsoc'), '9');
    await pass(1000);
    expect(bar()).toContain('minSoc_percent (95)');
    typeIn($('minsoc'), '10'); // what is stored
    leave($('minsoc'));
    await pass(1000);
    expect([bar(), page.server.settings.minSoc_percent]).toEqual(['', 10]);
  });
});

describe('a number that somebody is typing, and the rest of the page', () => {
  const HALF = '1'; // of 16000

  it('the save and the plan of the field before it go without it, and leave it alone', async () => {
    await page.open();
    page.server.on = () => new Promise((resolve) => { setTimeout(resolve, 400); });
    edit($('cap'), '30000');
    typeIn($('gimp'), HALF);
    await pass(5000);
    expect(page.sent()).toEqual(['/settings', '/calculate']);
    expect(page.server.settings).toMatchObject({ batteryCapacity_Wh: 30000, maxGridImport_W: 18000 });
    expect([$('gimp').value, document.activeElement]).toEqual([HALF, $('gimp')]);
    typeIn($('gimp'), '16000');
    leave($('gimp'));
    await pass(5000);
    expect(page.server.settings).toMatchObject({ batteryCapacity_Wh: 30000, maxGridImport_W: 16000 });
  });

  it('also when both are in one group, and in the CV thresholds', async () => {
    await page.open();
    const { batteryChargeControl: limiter, cvPhase } = page.stored().settings;
    edit($('bcc-stabilization'), '45');
    typeIn($('bcc-reduce'), '3');
    await pass(2000);
    expect(page.server.settings.batteryChargeControl).toEqual({ ...limiter, stabilizationSeconds: 45 });
    typeIn($('bcc-reduce'), '3.45');
    $('cv-threshold1-power').focus(); // which leaves the other one
    await pass(2000);
    expect(page.server.settings.batteryChargeControl).toEqual({ ...limiter, stabilizationSeconds: 45, reduceVoltage: 3.45 });

    typeIn($('cv-threshold1-power'), '9');
    edit($('cv-enabled'), !$('cv-enabled').checked);
    await pass(2000);
    expect(page.server.settings.cvPhase).toEqual({ ...cvPhase, enabled: !cvPhase.enabled });
    typeIn($('cv-threshold1-power'), '9000');
    leave($('cv-threshold1-power'));
    await pass(2000);
    expect(page.server.settings.cvPhase.thresholds[0]).toEqual({ ...cvPhase.thresholds[0], maxChargePower_W: 9000 });
  });

  it('Recompute from the keyboard in the pinned copy counts it; a plan that comes by itself does not', async () => {
    await page.open();
    const copy = $('optimizer-quick-maxGridImport_W');
    typeIn(copy, HALF);
    page.answers['/calculate/last'] = { solverStatus: 'Optimal', computedAtMs: Date.now() + 60_000, summary: {}, rows: [{ timestampMs: Date.now(), dess: {} }] };
    await pass(120_000);
    expect([copy.value, $('gimp').value, document.activeElement, page.sent()]).toEqual([HALF, '18000', copy, []]);
    typeIn(copy, '16000');
    press(copy, 'Enter', { ctrlKey: true });
    await pass(1000);
    expect([page.server.settings.maxGridImport_W, $('gimp').value]).toEqual([16000, '16000']);
  });

  it('the age of the plan goes by the stored interval', async () => {
    page.answers['/calculate/last'] = { solverStatus: 'Optimal', computedAtMs: Date.parse('2026-12-24T08:55:00Z'), summary: {}, rows: [{ timestampMs: 0, dess: {} }] };
    await page.open();
    typeIn($('auto-calc-interval'), '1'); // of 15; older than two minutes, but not than twice five
    await pass(120_000);
    expect($('status').textContent).toContain('Plan loaded');
    expect($('status').className).toContain('emerald');
  });

  it('a save that fails keeps the number for the next one, also when somebody types in that field again', async () => {
    await page.open();
    page.server.on = () => 'lost';
    edit($('cap'), '30000');
    await pass(2000);
    expect([$('cap').value, bar()]).toEqual(['30000', 'Settings not saved: Failed to fetch']);
    page.server.on = () => undefined;
    typeIn($('cap'), '3000');
    edit($('bcc-dry-run'), !$('bcc-dry-run').checked);
    await pass(2000);
    expect(page.server.settings.batteryCapacity_Wh).toBe(35000);
    typeIn($('cap'), '30000');
    leave($('cap'));
    await pass(2000);
    expect([page.server.settings.batteryCapacity_Wh, bar()]).toEqual([30000, '']);
  });
});
