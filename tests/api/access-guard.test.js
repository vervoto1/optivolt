import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';

// The real app behind a real HTTP server. Loopback requests arrive over real
// sockets; for a caller that cannot exist on a test machine (the ingress proxy,
// a device on the LAN) the connection is real and only the address the kernel
// would report for it is replaced, on the socket itself.
const TOKEN = 'S3cret:with-colon/é';
const INGRESS = '172.30.32.2';
const LAN = '192.168.1.50';
const NO_TOKEN_HINT = /api_token/;

let app;
let accessGuard;
let accessWarning;
let dataDir;
let server;
let port;
let peer; // null = leave the socket's own address alone

const hasIpv6 = Object.values(os.networkInterfaces()).flat().some(i => i.address === '::1');

const basic = (password, user = 'anyone') => `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
// Header values travel as bytes: send the UTF-8 bytes, like aiohttp and curl do.
const bearer = (token) => `Bearer ${Buffer.from(token).toString('latin1')}`;

function request(url, { method = 'GET', headers = {}, body, host = '127.0.0.1' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port, path: url, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject);
    // A Buffer: with a string body Node writes the headers as UTF-8 along with it.
    req.end(body === undefined ? undefined : Buffer.from(body));
  });
}

const postJson = (url, body, headers = {}) => request(url, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: typeof body === 'string' ? body : JSON.stringify(body),
});

const savedSettings = async () => fs.readFile(path.join(dataDir, 'settings.json'), 'utf8').then(JSON.parse, () => null);

beforeAll(async () => {
  dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'optivolt-access-'));
  process.env.DATA_DIR = dataDir; // several stores read it when they are imported
  app = (await import('../../api/app.ts')).default;
  ({ accessGuard, accessWarning } = await import('../../api/access-guard.ts'));
  server = http.createServer(app);
  server.on('connection', (socket) => {
    if (peer !== null) Object.defineProperty(socket, 'remoteAddress', { value: peer.address });
  });
  await new Promise(resolve => server.listen(0, hasIpv6 ? '::' : '127.0.0.1', resolve));
  port = server.address().port;
});

afterAll(async () => {
  await new Promise(resolve => server.close(resolve));
  delete process.env.DATA_DIR;
  await fs.rm(dataDir, { recursive: true, force: true });
});

const from = (address) => { peer = { address }; };

beforeEach(async () => {
  peer = null;
  await fs.rm(path.join(dataDir, 'settings.json'), { force: true });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function expectRefused(res) {
  expect(res.status).toBe(401);
  expect(res.headers['www-authenticate']).toMatch(/^Basic realm="/);
  expect(JSON.parse(res.text)).toEqual({ error: 'Unauthorized' });
  // Nothing about the system: no name, version or hint in the body or the headers.
  expect(`${res.text}${JSON.stringify(res.headers)}`).not.toMatch(/optivolt|victron|express|node|home assistant|api_token/i);
}

describe('add-on with a token', () => {
  beforeEach(() => {
    vi.stubEnv('SUPERVISOR_TOKEN', 'supervisor');
    vi.stubEnv('API_TOKEN', TOKEN);
  });

  it.each([INGRESS, `::ffff:${INGRESS}`])('serves the ingress proxy (%s) without a token: page, settings and a save', async (address) => {
    from(address);
    const page = await request('/');
    expect(page.status).toBe(200);
    expect(page.text).toMatch(/<html/i);
    expect((await request('/main.js')).status).toBe(200);
    expect((await request('/settings')).status).toBe(200);

    // The page in the ingress iframe sends Home Assistant's own origin.
    const save = await postJson('/settings', { minSoc_percent: 23 }, { origin: 'https://ha.example', 'sec-fetch-site': 'same-origin' });
    expect(save.status).toBe(200);
    expect(await savedSettings()).toMatchObject({ minSoc_percent: 23 });
    expect(JSON.parse((await request('/settings')).text).minSoc_percent).toBe(23);
  });

  it.each([
    '172.30.32.1', // Home Assistant itself and mapped ports arrive from the gateway
    '172.30.32.20', '172.30.32.3', '172.30.33.5', LAN, `::ffff:${LAN}`,
    'fe80::1', '::ffff:0:172.30.32.2', '64:ff9b::172.30.32.2', undefined,
  ])('refuses %s without a token', async (address) => {
    from(address);
    expectRefused(await request('/settings'));
    expectRefused(await request('/health'));
  });

  it('does not let any header stand in for the socket address', async () => {
    from(LAN);
    for (const value of [INGRESS, '127.0.0.1']) {
      expectRefused(await request('/settings', {
        headers: {
          'x-forwarded-for': value, 'x-real-ip': value, 'x-client-ip': value, forwarded: `for=${value}`,
          'x-ingress-path': '/api/hassio_ingress/x', 'x-remote-user-id': 'owner', host: `${value}:3000`,
        },
      }));
    }
    from(INGRESS);
    expect((await request('/settings', { headers: { 'x-forwarded-for': LAN } })).status).toBe(200);
  });

  // Real loopback sockets, no replaced address. 127.0.0.1 on a dual-stack
  // server is reported as ::ffff:127.0.0.1.
  it.each(['127.0.0.1', '127.0.0.9', ...(hasIpv6 ? ['::1'] : [])])('serves loopback %s only GET /health', async (host) => {
    const health = await request('/health', { host });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.text).message).toBe('Optivolt API is running.');

    expectRefused(await request('/health', { host, method: 'POST' }));
    expectRefused(await request('/health/../settings', { host }));
    expectRefused(await request('/healthy', { host }));
    expectRefused(await request('/settings', { host }));
    expectRefused(await request('/settings?x=/health', { host }));
    expectRefused(await request('/', { host }));
  });

  it('covers the static page, every API route, unknown paths and undecodable ones alike', async () => {
    for (const url of ['/', '/index.html', '/main.js', '/vendor/tailwind.css', '/settings', '/data', '/calculate/last',
      '/predictions/config', '/plan-accuracy', '/ha/entity/sensor.x', '/ev/current', '/ess/state', '/shore-optimizer/status',
      '/battery', '/vrm', '/timezone', '/status', '/no-such-path', '/%E0%A4%A']) {
      expectRefused(await request(url));
    }
    for (const method of ['OPTIONS', 'PUT', 'PATCH', 'DELETE']) expectRefused(await request('/settings', { method }));
    expect((await request('/settings', { method: 'HEAD' })).status).toBe(401);
  });

  // So a router or route added later is behind it too, without being listed above.
  it('is the first thing in the app, before the body parser and every route', () => {
    expect(app.router.stack[0].handle).toBe(accessGuard);
  });

  it('answers GET /status, with the last error and the alarm, only to who may use the API', async () => {
    from(LAN);
    expectRefused(await request('/status'));
    const allowed = await request('/status', { headers: { authorization: bearer(TOKEN) } });
    expect(allowed.status).toBe(200);
    expect(JSON.parse(allowed.text)).toHaveProperty('lastPlanAtMs');
    from(INGRESS);
    expect((await request('/status')).status).toBe(200);
  });

  it('accepts the token as Bearer, from any address', async () => {
    for (const address of [LAN, '172.30.32.1', '2001:db8::5']) {
      from(address);
      expect((await request('/settings', { headers: { authorization: bearer(TOKEN) } })).status).toBe(200);
      expect((await request('/settings', { headers: { authorization: bearer(TOKEN).replace('Bearer', 'bearer') } })).status).toBe(200);
      expect((await request('/', { headers: { authorization: bearer(TOKEN) } })).status).toBe(200);
    }
    const save = await postJson('/settings', { minSoc_percent: 24 }, { authorization: bearer(TOKEN) });
    expect(save.status).toBe(200);
    expect(await savedSettings()).toMatchObject({ minSoc_percent: 24 });
  });

  it('accepts the token as the Basic password with any user name, or none', async () => {
    from(LAN);
    for (const user of ['anyone', 'admin', '']) {
      expect((await request('/', { headers: { authorization: basic(TOKEN, user) } })).status).toBe(200);
      expect((await request('/settings', { headers: { authorization: basic(TOKEN, user) } })).status).toBe(200);
    }
  });

  it('refuses wrong tokens of equal and of different length', async () => {
    from(LAN);
    const equalLength = [`X${TOKEN.slice(1)}`, `${TOKEN.slice(0, -1)}è`];
    for (const wrong of equalLength) expect(Buffer.byteLength(wrong)).toBe(Buffer.byteLength(TOKEN));
    for (const wrong of [...equalLength, TOKEN.slice(0, -1), `${TOKEN}x`, TOKEN.toUpperCase(), 'x', '', ' ', 'null', 'undefined', 'supervisor']) {
      expectRefused(await request('/settings', { headers: { authorization: bearer(wrong) } }));
      expectRefused(await request('/settings', { headers: { authorization: basic(wrong) } }));
    }
  });

  it('refuses the right token in any other place or shape', async () => {
    from(LAN);
    const ascii = 'plain-token';
    vi.stubEnv('API_TOKEN', ascii);
    expect((await request('/settings', { headers: { authorization: `Bearer ${ascii}` } })).status).toBe(200);
    for (const authorization of [
      ascii, `Token ${ascii}`, `Digest ${ascii}`, `Bearer${ascii}`, `Basic ${ascii}`, 'Bearer', 'Basic', 'Basic !!!',
      basic('', ascii), // as the user name
      `Basic ${Buffer.from(ascii).toString('base64')}`, // no user:password separator
    ]) {
      expectRefused(await request('/settings', { headers: { authorization } }));
    }
    expectRefused(await request(`/settings?api_token=${ascii}`));
    expectRefused(await request('/settings', { headers: { 'x-api-key': ascii, cookie: `token=${ascii}` } }));
  });

  it('answers a body without the right token with 401 before it reaches JSON.parse', async () => {
    from(LAN);
    const parse = vi.spyOn(JSON, 'parse');
    const bodies = ['{"minSoc_percent": 99, "marker-body": ', '{"minSoc_percent": 99, "marker-body": 1}'];
    const answers = [];
    for (const body of bodies) {
      for (const url of ['/settings', '/no-such-path']) {
        answers.push(await postJson(url, body));
        answers.push(await postJson(url, body, { authorization: bearer('wrong') }));
        answers.push(await postJson(url, body, { authorization: basic('wrong') }));
      }
    }
    const parsed = parse.mock.calls.filter(([text]) => String(text).includes('marker-body'));
    parse.mockRestore();
    expect(parsed).toEqual([]);
    for (const res of answers) expectRefused(res);
    expect(await savedSettings()).toBeNull();

    // The same malformed body with the token does reach the parser.
    expect((await postJson('/settings', bodies[0], { authorization: bearer(TOKEN) })).status).toBeGreaterThanOrEqual(400);
    expect((await postJson('/settings', bodies[0], { authorization: bearer(TOKEN) })).status).not.toBe(401);
  });

  it('never logs a token, right or wrong', async () => {
    from(LAN);
    const logged = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
      vi.spyOn(console, level).mockImplementation((...args) => logged.push(args.map(String).join(' ')));
    }
    await request('/settings', { headers: { authorization: bearer('wrong-guess') } });
    await request('/settings', { headers: { authorization: basic('wrong-guess') } });
    await postJson('/settings', '{', { authorization: bearer(TOKEN) });
    accessWarning();
    expect(logged.join('\n')).not.toContain('wrong-guess');
    expect(logged.join('\n')).not.toContain(TOKEN);
    expect(accessWarning()).toBeNull();
  });
});

describe('state-changing requests a browser sends for another site', () => {
  const saves = async (headers) => {
    await fs.rm(path.join(dataDir, 'settings.json'), { force: true });
    const res = await postJson('/settings', { minSoc_percent: 31 }, { host: 'house.example:3070', ...headers });
    return { status: res.status, text: res.text, saved: await savedSettings() };
  };

  beforeEach(() => {
    vi.stubEnv('SUPERVISOR_TOKEN', 'supervisor');
    vi.stubEnv('API_TOKEN', TOKEN);
    from(LAN);
  });

  it.each([
    ['another origin', { origin: 'http://evil.example' }],
    ['another port on the same host', { origin: 'http://house.example:8123' }],
    ['an opaque origin', { origin: 'null' }],
    ['an unreadable origin', { origin: 'nonsense' }],
    ['cross-site', { 'sec-fetch-site': 'cross-site' }],
    ['same-site, which is still another origin', { 'sec-fetch-site': 'same-site' }],
    ['cross-site with a matching Origin', { 'sec-fetch-site': 'cross-site', origin: 'http://house.example:3070' }],
  ])('refuses Basic from %s and saves nothing', async (_name, headers) => {
    const res = await saves({ authorization: basic(TOKEN), ...headers });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.text)).toEqual({ error: 'Cross-site request refused' });
    expect(res.saved).toBeNull();
  });

  it('refuses a cross-site form post, PATCH and DELETE too', async () => {
    const headers = { authorization: basic(TOKEN), host: 'house.example:3070', origin: 'http://evil.example' };
    const form = await request('/plan-accuracy/reset-all', {
      method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, body: 'a=b',
    });
    expect(form.status).toBe(403);
    for (const method of ['PATCH', 'DELETE']) {
      expect((await request('/predictions/adjustments/x', { method, headers })).status).toBe(403);
    }
  });

  it.each([
    ['the page itself over http', { origin: 'http://house.example:3070' }],
    ['the page itself over https', { origin: 'https://house.example', 'sec-fetch-site': 'same-origin' }],
    ['a request the user started', { 'sec-fetch-site': 'none' }],
    ['a client that sends neither header (Home Assistant, curl)', {}],
  ])('accepts Basic from %s', async (_name, headers) => {
    const res = await saves({ authorization: basic(TOKEN), ...headers });
    expect(res.status).toBe(200);
    expect(res.saved).toMatchObject({ minSoc_percent: 31 });
  });

  it('leaves Bearer alone (no browser sends it by itself) and lets a link open the page', async () => {
    expect((await saves({ authorization: bearer(TOKEN), origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' })).status).toBe(200);
    const link = await request('/', { headers: { authorization: basic(TOKEN), 'sec-fetch-site': 'cross-site' } });
    expect(link.status).toBe(200);
  });

  it('answers a wrong password with 401, whatever site it comes from', async () => {
    expect((await saves({ authorization: basic('wrong'), origin: 'http://evil.example' })).status).toBe(401);
  });
});

describe('add-on without a token', () => {
  beforeEach(() => vi.stubEnv('SUPERVISOR_TOKEN', 'supervisor'));

  // "null" is what bashio prints for an option that is not set; the run script
  // must not pass it on, and an empty or blank option means the same.
  it.each([undefined, '', '   ', '\t\n'])('refuses direct access and says where to set the token (API_TOKEN=%j)', async (value) => {
    vi.stubEnv('API_TOKEN', value);
    from(LAN);
    for (const headers of [{}, { authorization: 'Bearer ' }, { authorization: bearer('undefined') }, { authorization: basic('') }, { authorization: basic(value ?? '') }]) {
      const res = await request('/settings', { headers });
      expect(res.status).toBe(401);
      expect(res.headers['www-authenticate']).toMatch(/^Basic /);
      expect(JSON.parse(res.text).error).toMatch(NO_TOKEN_HINT);
      expect(JSON.parse(res.text).error.length).toBeLessThan(120);
    }
    const malformed = await postJson('/settings', '{');
    expect(malformed.status).toBe(401);
  });

  it('keeps ingress and the container health check working', async () => {
    expect((await request('/health')).status).toBe(200);
    expect((await request('/settings')).status).toBe(401);
    from(INGRESS);
    expect((await request('/')).status).toBe(200);
    expect((await postJson('/settings', { minSoc_percent: 26 })).status).toBe(200);
    expect(await savedSettings()).toMatchObject({ minSoc_percent: 26 });
  });

  it('notes at startup that only ingress is served', () => {
    expect(accessWarning()).toMatch(/api_token/);
    expect(accessWarning()).toMatch(/ingress/i);
  });
});

describe('outside Home Assistant', () => {
  it('stays open without a token, and warns once at startup how to close it', async () => {
    from(LAN);
    for (const value of [undefined, '', '  ']) {
      vi.stubEnv('API_TOKEN', value);
      expect((await request('/')).status).toBe(200);
      expect((await postJson('/settings', { minSoc_percent: 27 }, { origin: 'http://other.example' })).status).toBe(200);
      expect(accessWarning()).toMatch(/API_TOKEN/);
    }
  });

  it('asks everyone for a configured token', async () => {
    vi.stubEnv('API_TOKEN', TOKEN);
    expect((await request('/health')).status).toBe(200); // loopback
    expectRefused(await request('/settings'));
    from(LAN);
    expectRefused(await request('/health'));
    expect((await request('/settings', { headers: { authorization: bearer(TOKEN) } })).status).toBe(200);
    expect(accessWarning()).toBeNull();
  });

  it('ignores white space around the configured token', async () => {
    vi.stubEnv('API_TOKEN', ' padded-token \n');
    from(LAN);
    expect((await request('/settings', { headers: { authorization: 'Bearer padded-token' } })).status).toBe(200);
    expect((await request('/settings', { headers: { authorization: basic(' padded-token ') } })).status).toBe(200);
  });
});
