/** The notification about a car that stopped charging, on a real data directory and the real Home Assistant client. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const NEWS = { title: 'OptiVolt: the car has stopped charging', message: 'It stopped.' };
const ID = { notification_id: 'optivolt_ev_alarm' };
const settings = (over = {}) => ({ haUrl: 'ws://ha:8123/api/websocket', haToken: 'token', planAlarmNotifyService: 'notify.phone', ...over });

let dir;
let calls;   // [service, body]
let answer;  // what Home Assistant does with a call
let updateEvAlarm;

/** A new process on the same data directory. */
async function boot() {
  vi.resetModules();
  ({ updateEvAlarm } = await import('../../../api/services/ev-alarm.ts'));
}
const services = () => calls.map(([service]) => service);

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ev-alarm-'));
  vi.stubEnv('DATA_DIR', dir);
  calls = [];
  answer = () => ({ ok: true });
  vi.stubGlobal('fetch', vi.fn(async (url, { body }) => {
    const service = String(url).replace('http://ha:8123/api/services/', '');
    calls.push([service, JSON.parse(body)]);
    return answer(service);
  }));
  for (const level of ['log', 'warn', 'error']) vi.spyOn(console, level).mockImplementation(() => {});
  await boot();
});

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await fs.rm(dir, { recursive: true, force: true });
});

describe('the car alarm', () => {
  it('tells the owner once, in Home Assistant and on the phone, and takes the notification away', async () => {
    for (let i = 0; i < 5; i++) await updateEvAlarm(settings(), NEWS);
    await updateEvAlarm(settings(), null);
    expect(calls).toEqual([
      ['persistent_notification/create', { ...NEWS, ...ID }],
      ['notify/phone', NEWS],
    ]);
    await updateEvAlarm(settings(), 'over');
    await updateEvAlarm(settings(), 'over');
    expect(calls.slice(2)).toEqual([['persistent_notification/dismiss', ID]]);
  });

  it('tells it again for the next incident', async () => {
    await updateEvAlarm(settings(), NEWS);
    await updateEvAlarm(settings(), 'over');
    await updateEvAlarm(settings(), NEWS);
    expect(services()).toEqual(['persistent_notification/create', 'notify/phone', 'persistent_notification/dismiss', 'persistent_notification/create', 'notify/phone']);
  });

  describe('when it turns out to be the other case', () => {
    const OTHER = { title: 'OptiVolt: the car does not start charging', message: 'It refuses.' };

    it('the notification gets the other text, once, and the phone does not buzz again', async () => {
      for (const news of [NEWS, NEWS, OTHER, OTHER, null, OTHER, NEWS, null, NEWS]) await updateEvAlarm(settings(), news);
      expect(calls).toEqual([
        ['persistent_notification/create', { ...NEWS, ...ID }],
        ['notify/phone', NEWS],
        ['persistent_notification/create', { ...OTHER, ...ID }],
        ['persistent_notification/create', { ...NEWS, ...ID }],
      ]);
      await updateEvAlarm(settings(), 'over');
      expect(calls.slice(4)).toEqual([['persistent_notification/dismiss', ID]]);
    });

    it('other numbers in the same case are no reason for a new text', async () => {
      await updateEvAlarm(settings(), NEWS);
      await updateEvAlarm(settings(), { ...NEWS, message: 'It stopped, at 41 %.' });
      expect(calls.length).toBe(2);
    });

    it('the phone gets the text of now when its message had not been sent yet', async () => {
      answer = (service) => { if (service === 'notify/phone') throw new TypeError('fetch failed'); return { ok: true }; };
      await updateEvAlarm(settings(), NEWS);
      answer = () => ({ ok: true });
      calls = [];
      for (let i = 0; i < 3; i++) await updateEvAlarm(settings(), OTHER);
      expect(calls).toEqual([['persistent_notification/create', { ...OTHER, ...ID }], ['notify/phone', OTHER]]);
    });

    it('while Home Assistant is still busy with the first: that text is not sent to the phone any more', async () => {
      let create;
      answer = (service) => (service.endsWith('create') && !create ? new Promise((resolve) => { create = () => resolve({ ok: true }); }) : { ok: true });
      const running = updateEvAlarm(settings(), NEWS);
      await vi.waitFor(() => expect(create).toBeDefined());
      await updateEvAlarm(settings(), OTHER);
      create();
      await running;
      calls = [];
      for (let i = 0; i < 3; i++) await updateEvAlarm(settings(), OTHER);
      expect(calls).toEqual([['persistent_notification/create', { ...OTHER, ...ID }], ['notify/phone', OTHER]]);
    });

    it('the phone does not buzz again after a restart either', async () => {
      await updateEvAlarm(settings(), NEWS);
      await boot();
      await updateEvAlarm(settings(), OTHER);
      expect(services().slice(2)).toEqual(['persistent_notification/create']);
    });
  });

  it('needs no phone', async () => {
    await updateEvAlarm(settings({ planAlarmNotifyService: '' }), NEWS);
    expect(services()).toEqual(['persistent_notification/create']);
  });

  it('calls nothing and writes nothing as long as there is nothing to tell', async () => {
    await updateEvAlarm(settings(), null);
    await updateEvAlarm(settings(), 'over');
    expect(calls).toEqual([]);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('tries again when Home Assistant does not answer, but does not buzz a slow phone twice', async () => {
    answer = () => { throw new TypeError('fetch failed'); };
    await updateEvAlarm(settings(), NEWS);
    await updateEvAlarm(settings(), null);
    expect(services()).toEqual(['persistent_notification/create', 'persistent_notification/create']);
    answer = (service) => {
      if (service === 'notify/phone') throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
      return { ok: true };
    };
    for (let i = 0; i < 3; i++) await updateEvAlarm(settings(), NEWS);
    expect(services().slice(2)).toEqual(['persistent_notification/create', 'notify/phone']);
    answer = () => ({ ok: false, status: 500 });
    await updateEvAlarm(settings(), 'over');
    answer = () => ({ ok: true });
    await updateEvAlarm(settings(), 'over');
    await updateEvAlarm(settings(), 'over');
    expect(services().slice(4)).toEqual(['persistent_notification/dismiss', 'persistent_notification/dismiss']);
  });

  it('takes it away after a restart too, once the car charges, and not before', async () => {
    await updateEvAlarm(settings(), NEWS);
    await boot();
    await updateEvAlarm(settings(), null);
    expect(services().slice(2)).toEqual([]);
    await updateEvAlarm(settings(), 'over');
    expect(services().slice(2)).toEqual(['persistent_notification/dismiss']);
    await boot();
    await updateEvAlarm(settings(), 'over');
    expect(calls.length).toBe(3);
  });

  describe('after a restart during the incident', () => {
    it('the notification is put up again, but the phone does not buzz a second time', async () => {
      await updateEvAlarm(settings(), NEWS);
      await boot();
      await updateEvAlarm(settings(), null);
      await updateEvAlarm(settings(), { ...NEWS, message: 'Still.' });
      await updateEvAlarm(settings(), null);
      expect(calls.slice(2)).toEqual([['persistent_notification/create', { ...NEWS, message: 'Still.', ...ID }]]);
    });

    it.each([
      ['Home Assistant had not got the notification', (service) => service.endsWith('create')],
      ['the phone message had not been sent', (service) => service === 'notify/phone'],
    ])('the phone still gets its message when %s', async (_what, fails) => {
      answer = (service) => { if (fails(service)) throw new TypeError('fetch failed'); return { ok: true }; };
      await updateEvAlarm(settings(), NEWS);
      answer = () => ({ ok: true });
      await boot();
      calls = [];
      await updateEvAlarm(settings(), NEWS);
      expect(services()).toEqual(['persistent_notification/create', 'notify/phone']);
    });

    it('the next incident is a new one, also when the notification could not be taken away', async () => {
      await updateEvAlarm(settings(), NEWS);
      await boot();
      answer = () => ({ ok: false, status: 500 });
      await updateEvAlarm(settings(), 'over');
      answer = () => ({ ok: true });
      await boot();
      calls = [];
      await updateEvAlarm(settings(), NEWS);
      expect(services()).toEqual(['persistent_notification/create', 'notify/phone']);
    });
  });

  it('also when the answer to the notification never came', async () => {
    answer = () => { throw new TypeError('fetch failed'); };
    await updateEvAlarm(settings(), NEWS);
    answer = () => ({ ok: true });
    await boot();
    await updateEvAlarm(settings(), 'over');
    expect(services().at(-1)).toBe('persistent_notification/dismiss');
  });

  it.each([['{"isSh', 1], ['null', 0], ['{"isShown":false}', 0]])('a stored %s gives %i removals', async (text, removals) => {
    await fs.writeFile(path.join(dir, 'ev-alarm.json'), text);
    await updateEvAlarm(settings(), 'over');
    expect(calls.length).toBe(removals);
  });

  it('does its work when the data directory cannot be written', async () => {
    await fs.mkdir(path.join(dir, 'ev-alarm.json')); // a directory where the file should be
    await updateEvAlarm(settings(), NEWS);
    await updateEvAlarm(settings(), 'over');
    expect(services()).toEqual(['persistent_notification/create', 'notify/phone', 'persistent_notification/dismiss']);
  });

  it('is over while Home Assistant is still busy with it: no phone message, and it is taken away', async () => {
    let create;
    answer = (service) => (service.endsWith('create') ? new Promise((resolve) => { create = () => resolve({ ok: true }); }) : { ok: true });
    const running = updateEvAlarm(settings(), NEWS);
    await vi.waitFor(() => expect(create).toBeDefined());
    await updateEvAlarm(settings(), 'over'); // the next tick does not wait for it
    expect(services()).toEqual(['persistent_notification/create']); // a removal now could arrive before it
    create();
    await running;
    await updateEvAlarm(settings(), 'over');
    expect(services()).toEqual(['persistent_notification/create', 'persistent_notification/dismiss']);
  });
});
