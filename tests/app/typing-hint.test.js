// @vitest-environment jsdom
// The hint at a number that doesn't count yet, and what happens to that number when the page goes away
// while somebody is still typing. The page is the real one, with all tabs.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { edit, leave, typeIn } from './person.js';
import { $, numberFields, pass, useWholePage } from './whole-page.js';

const page = useWholePage({
  batteryCapacity_Wh: 35000, minSoc_percent: 10, maxSoc_percent: 90, maxGridImport_W: 18000, terminalSocValuation: 'custom', terminalSocCustomPrice_cents_per_kWh: 7,
  evTargetSoc_percent: 80, evTargetSocEntity: 'number.limit', optimizerQuickSettings: ['batteryCapacity_Wh', 'maxGridImport_W'],
});
const hints = () => [...document.querySelectorAll('.typing-hint')];
const spoken = () => $('typing-status').textContent;
/** Where the hint is: next to one field, and nowhere else. */
const isAt = (el) => hints().length === 1 && hints()[0].parentElement === el.parentElement && spoken() === hints()[0].textContent;
const isGone = () => hints().length === 0 && document.querySelector('.has-typing-hint') === null && spoken() === '';
const enter = (el, init) => el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, ...init }));

afterEach(() => { delete window.matchMedia; });

describe('the hint', () => {
  it('stands at every number field from the first key until the number counts, and only while it is another number', async () => {
    await page.open();
    const fields = numberFields();
    expect(fields.length).toBeGreaterThan(75);
    const wrong = [];
    const expected = (id, what, isRight) => { if (!isRight) wrong.push(`${id}: ${what}, ${hints().length} hints, "${spoken()}"`); };
    for (const el of fields) {
      const old = el.value;
      el.focus();
      expected(el.id, 'only clicked', isGone());
      typeIn(el, `${old}1`);
      expected(el.id, 'first key', isAt(el));
      const [first] = hints();
      typeIn(el, `${old}12`);
      expected(el.id, 'next key: still the same one', isAt(el) && hints()[0] === first);
      typeIn(el, '');
      expected(el.id, 'emptied', isGone());
      typeIn(el, old);
      expected(el.id, 'typed back', isGone());
      typeIn(el, `${old}1`);
      leave(el);
      expected(el.id, 'left', isGone());
      typeIn(el, old);
      expected(el.id, 'the old number, while the new one is being saved', isAt(el) || isGone());
      leave(el);
      await pass(300);
    }
    expect(wrong).toEqual([]);
  }, 60_000);

  it('says what to do: on a touch screen there may be no Enter', async () => {
    await page.open();
    typeIn($('cap'), '30000');
    expect([hints()[0].textContent, hints()[0].getAttribute('aria-hidden')]).toEqual(['press Enter to save', 'true']);
    leave($('cap'));
    window.matchMedia = (query) => ({ matches: query === '(pointer: coarse)' });
    typeIn($('gimp'), '17000');
    expect([hints()[0].textContent, spoken()]).toEqual(['tap Done to save', 'tap Done to save']);
  });

  it('is said once, not at every key', async () => {
    await page.open();
    const said = [];
    const observer = new MutationObserver((records) => said.push(...records));
    observer.observe($('typing-status'), { childList: true, characterData: true, subtree: true });
    for (const text of ['3', '30', '300', '3000', '30000']) typeIn($('cap'), text);
    said.push(...observer.takeRecords());
    expect(said).toHaveLength(1);
  });

  it.each([['Enter', () => $('cap').dispatchEvent(new Event('change', { bubbles: true }))], ['Ctrl+Enter', () => enter($('cap'), { ctrlKey: true })],
    ['a step of the arrows', () => { $('cap').stepUp(); $('cap').dispatchEvent(new Event('input', { bubbles: true })); }]])('goes away with %s', async (_what, act) => {
    await page.open();
    typeIn($('cap'), '30000');
    expect(isAt($('cap'))).toBe(true);
    act();
    expect(isGone()).toBe(true);
  });

  it('goes away when the page fills the field, or takes it away', async () => {
    await page.open();
    typeIn($('gimp'), '5');
    const { fillControl } = await import('../../app/src/form-save.js');
    fillControl($('gimp'), 9000);
    expect(isGone()).toBe(true);
    $('gimp').blur();
    await pass(1000);
    expect(page.sent()).toEqual([]); // what the page has put there is nobody's edit

    const copy = $('optimizer-quick-batteryCapacity_Wh');
    typeIn(copy, '3');
    expect(isAt(copy)).toBe(true);
    copy.closest('label').remove();
    expect(hints()).toEqual([]);
    window.dispatchEvent(new PageTransitionEvent('pagehide'));
    expect(isGone()).toBe(true);
  });

  it('compares with what is stored, also in a field with a number that was refused', async () => {
    await page.open();
    edit($('minsoc'), '95');
    await pass(1000);
    expect($('save-status').hidden).toBe(false);
    typeIn($('minsoc'), '9');
    expect(isAt($('minsoc'))).toBe(true);
    typeIn($('minsoc'), '95');
    expect(isAt($('minsoc'))).toBe(true);
    typeIn($('minsoc'), '10');
    expect(isGone()).toBe(true);
  });

  it('is at the next field when somebody goes on there', async () => {
    await page.open();
    typeIn($('cap'), '30000');
    typeIn($('gimp'), '17000');
    expect(isAt($('gimp'))).toBe(true);
  });

  it('has nothing to say in the dialog with its own Save button, which hears every key', async () => {
    await page.open();
    const { fillControl } = await import('../../app/src/form-save.js');
    const watts = $('forecast-adjustment-watts');
    fillControl(watts, 300);
    const heard = vi.fn();
    watts.addEventListener('input', heard);
    typeIn(watts, '4');
    expect([isGone(), heard.mock.calls.length]).toEqual([true, 1]);
  });

  it.each([['in a wide field', 300, 100, 26], ['in the middle of a narrow one', 80, 110, 5]])('stands on the lower edge, %s', async (_what, width, own, left) => {
    await page.open();
    const el = $('cap');
    for (const [name, value] of Object.entries({ offsetTop: 24, offsetHeight: 38, offsetLeft: 20, offsetWidth: width })) Object.defineProperty(el, name, { value });
    vi.spyOn(HTMLSpanElement.prototype, 'offsetWidth', 'get').mockReturnValue(own);
    typeIn(el, '3');
    expect([hints()[0].style.top, hints()[0].style.left]).toEqual(['62px', `${left}px`]);
  });
});

describe('the page goes away while somebody is typing', () => {
  const goAway = () => window.dispatchEvent(new PageTransitionEvent('pagehide'));
  const posts = () => page.server.requests.filter(({ method, path }) => method === 'POST' && path === '/settings').map(({ body }) => body);

  it('a setting of its own is sent at once, and the request outlives the page', async () => {
    await page.open();
    typeIn($('gimp'), '17000');
    goAway();
    await Promise.resolve();
    expect(isGone()).toBe(true);
    await pass(0);
    expect(page.server.settings.maxGridImport_W).toBe(17000);
    expect(page.outliving).toEqual([{ maxGridImport_W: 17000 }]);
  });

  it.each([['bcc-reduce', '3.45', { batteryChargeControl: { reduceVoltage: 3.45 } }], ['autosel-window-days', '21', { predictionAutoSelect: { windowDays: 21 } }]])(
    '%s, in a group: only that field is sent, without waiting for a read, and a change from elsewhere stays', async (id, text, sent) => {
      await page.open();
      page.server.on = ({ method }) => (method === 'GET' ? new Promise(() => {}) : undefined); // no answer comes any more
      page.server.elsewhere('batteryChargeControl', { stabilizationSeconds: 60 });
      page.server.elsewhere('predictionAutoSelect', { minImprovement_percent: 22 });
      typeIn($(id), text);
      goAway();
      await pass(0);
      expect(page.outliving).toEqual([sent]);
      const [[key, block]] = Object.entries(sent);
      expect(page.server.settings[key]).toMatchObject(block);
      expect(page.server.settings.batteryChargeControl.stabilizationSeconds).toBe(60);
      expect(page.server.settings.predictionAutoSelect.minImprovement_percent).toBe(22);
    },
  );

  it('also when the field was left just before, and the group is still being read', async () => {
    await page.open();
    page.server.on = ({ method }) => (method === 'GET' ? new Promise(() => {}) : undefined);
    edit($('bcc-reduce'), '3.45');
    await pass(0);
    expect(posts()).toEqual([]);
    goAway();
    await pass(0);
    expect(posts()).toEqual([{ batteryChargeControl: { reduceVoltage: 3.45 } }]);
    expect(page.outliving).toHaveLength(1);
  });

  it.each([
    ['nothing was typed', () => $('gimp').focus()],
    ['the field was emptied', () => typeIn($('gimp'), '')],
    ['a level can not be read', () => typeIn($('bcc-levels'), '400, 18o')],
    ['two thresholds are in the wrong order, where the server would move the other one', () => typeIn($('bbc-top-start'), '3.9')],
  ])('nothing is stored when %s', async (_why, act) => {
    await page.open();
    const before = page.stored();
    act();
    goAway();
    await pass(1000);
    expect([posts(), page.stored()]).toEqual([[], before]);
  });

  it('an ordinary save has nothing to outlive', async () => {
    await page.open();
    edit($('gimp'), '17000');
    await pass(1000);
    edit($('bcc-reduce'), '3.45');
    await pass(1000);
    expect([posts().length, page.outliving]).toEqual([2, []]);
  });

  it('a page that comes back from the cache of the browser is loaded anew', async () => {
    await page.open();
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: false }));
    expect(reload).not.toHaveBeenCalled();
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    expect(reload).toHaveBeenCalled();
  });
});
