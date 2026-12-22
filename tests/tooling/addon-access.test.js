import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile, spawn } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';

// The token on its way into and out of the server: the add-on option, the s6
// run script, the startup log and the script that reads a running add-on.
const root = path.resolve(import.meta.dirname, '../..');
const read = (rel) => readFileSync(path.join(root, rel), 'utf8');

let dir;
beforeAll(() => { dir = mkdtempSync(path.join(tmpdir(), 'optivolt-addon-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

const run = (file, args, options) => new Promise((resolve) => {
  execFile(file, args, { encoding: 'utf8', ...options }, (error, stdout, stderr) => {
    resolve({ status: error ? error.code : 0, stdout, stderr });
  });
});

const freePort = () => new Promise((resolve) => {
  const probe = http.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

describe('add-on manifest', () => {
  const config = read('optivolt/config.yaml');
  const block = (name) => config.match(new RegExp(`^${name}:\\n((?: {2}.*\\n?)+)`, 'm'))[1];

  it('offers api_token as an optional password, so an update without it stays valid', () => {
    expect(block('schema')).toMatch(/^ {2}api_token: password\?$/m);
    expect(block('options')).not.toMatch(/api_token/);
    expect(read('optivolt/translations/en.yaml')).toMatch(/^ {2}api_token:\n {4}name: .+\n {4}description: >\n {6}\S/m);
  });

  it('maps no port by default', () => {
    expect(block('ports')).toMatch(/^ {2}"3000\/tcp": null$/m);
  });
});

describe('s6 run script', () => {
  // bashio 0.20: config prints "null" for an option that is not set, has_value is false then.
  const BASHIO = `
    bashio::config() { local name="OPT_$1"; if [[ -v $name ]]; then printf '%s' "\${!name}"; else echo null; fi; }
    bashio::config.has_value() { local value; value="$(bashio::config "$1")"; [[ "$value" != null && -n "$value" ]]; }
    bashio::log.warning() { echo "$*" >&2; }
    bashio::log.fatal() { echo "$*" >&2; }
    cd() { :; }
  `;
  const start = async (options) => {
    const bin = mkdtempSync(path.join(dir, 'bin-'));
    // Stands in for node: passes the type stripping check, then prints what the server would get.
    writeFileSync(path.join(bin, 'node'), '#!/bin/sh\n[ "$1" = -e ] && exit 0\nprintf "started API_TOKEN=[%s] MQTT_HOST=[%s]" "$API_TOKEN" "$MQTT_HOST"\n');
    chmodSync(path.join(bin, 'node'), 0o755);
    const env = { PATH: `${bin}:${process.env.PATH}` };
    for (const [key, value] of Object.entries({ site_id: '', vrm_token: '', mqtt_host: 'venus.local', ...options })) env[`OPT_${key}`] = value;
    return run('bash', ['-c', `${BASHIO}\nsource "$1"`, 'run', path.join(root, 'optivolt/rootfs/etc/services.d/optivolt/run')], { env });
  };

  it('starts an installation that has no api_token, without inventing one', async () => {
    const res = await start({});
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toBe('started API_TOKEN=[] MQTT_HOST=[venus.local]');
    expect((await start({ api_token: '' })).stdout).toMatch(/API_TOKEN=\[\]/);
  });

  it('passes the token on exactly and keeps it out of the log', async () => {
    const token = 'a "b" $HOME `c` \\d é*';
    const res = await start({ api_token: token });
    expect(res.stdout).toBe(`started API_TOKEN=[${token}] MQTT_HOST=[venus.local]`);
    expect(res.stderr).not.toContain(token);
  });
});

describe('server start', () => {
  const boot = async (env) => {
    const port = await freePort();
    const child = spawn(process.execPath, [path.join(root, 'api/index.ts')], {
      env: { PATH: process.env.PATH, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: mkdtempSync(path.join(dir, 'data-')), MQTT_HOST: '127.0.0.1', ...env },
    });
    let log = '';
    child.stdout.on('data', c => { log += c; });
    child.stderr.on('data', c => { log += c; });
    try {
      let health;
      for (let i = 0; i < 100 && !health; i++) {
        health = await fetch(`http://127.0.0.1:${port}/health`).catch(() => new Promise((r) => { setTimeout(r, 100); }));
      }
      expect(health, log).toBeDefined();
      const settings = await fetch(`http://127.0.0.1:${port}/settings`);
      return { health: health.status, settings: settings.status, warnings: log.match(/^\[access\].*$/gm) ?? [], log };
    } finally {
      const closed = new Promise((resolve) => { child.on('close', resolve); });
      child.kill('SIGTERM');
      await closed;
    }
  };

  it('warns once when it runs open, and is silent about the token when one is set', async () => {
    const [open, addon, locked] = await Promise.all([boot({}), boot({ SUPERVISOR_TOKEN: 'supervisor' }), boot({ API_TOKEN: 'my-secret' })]);

    expect(open).toMatchObject({ health: 200, settings: 200 });
    expect(open.warnings).toHaveLength(1);
    expect(open.warnings[0]).toMatch(/API_TOKEN is not set/);

    expect(addon).toMatchObject({ health: 200, settings: 401 });
    expect(addon.warnings).toHaveLength(1);

    expect(locked).toMatchObject({ health: 200, settings: 401, warnings: [] });
    expect(locked.log).not.toContain('my-secret');
  });
});

describe('scripts/prod-solver-gate.sh against a running add-on', () => {
  const TOKEN = 'gate-secret';
  let server;
  let seen;

  beforeAll(async () => {
    const files = {
      '/data': read('api/defaults/default-data.json'),
      '/settings': read('api/defaults/default-settings.json'),
      '/plan-accuracy/calibration': '{"calibration":null,"evCalibration":null}',
    };
    server = http.createServer((req, res) => {
      seen.push([req.url, req.headers.authorization]);
      const ok = req.headers.authorization === `Bearer ${TOKEN}`;
      res.statusCode = ok ? 200 : 401;
      res.end(ok ? files[req.url] : '{"error":"Unauthorized"}');
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  });
  afterAll(() => new Promise((resolve) => { server.close(resolve); }));

  // curl is wrapped to record its arguments, which every user of the machine can read in ps.
  const gate = async (env) => {
    seen = [];
    const bin = mkdtempSync(path.join(dir, 'gate-'));
    mkdirSync(path.join(bin, 'tmp'));
    const { stdout: curl } = await run('bash', ['-c', 'command -v curl']);
    writeFileSync(path.join(bin, 'curl'), `#!/bin/bash\nprintf '%s\\n' "$*" >> '${bin}/args'\nexec '${curl.trim()}' "$@"\n`);
    chmodSync(path.join(bin, 'curl'), 0o755);
    const res = await run('bash', [path.join(root, 'scripts/prod-solver-gate.sh'), `127.0.0.1:${server.address().port}`], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, TMPDIR: path.join(bin, 'tmp'), REF: 'HEAD', FORCE_COLOR: '0', ...env },
    });
    return { ...res, args: readFileSync(path.join(bin, 'args'), 'utf8') };
  };

  it('sends the token from the environment, never on a command line or in the output', async () => {
    const res = await gate({ OPTIVOLT_API_TOKEN: TOKEN });
    expect(seen).toEqual([
      ['/data', `Bearer ${TOKEN}`], ['/settings', `Bearer ${TOKEN}`], ['/plan-accuracy/calibration', `Bearer ${TOKEN}`],
    ]);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout).toMatch(/OK \(identical plan\)/);
    expect(res.args).not.toContain(TOKEN);
    expect(res.stdout + res.stderr).not.toContain(TOKEN);
  });

  it('stops with a hint when the add-on refuses it', async () => {
    for (const env of [{}, { OPTIVOLT_API_TOKEN: 'wrong-guess' }]) {
      const res = await gate({ OPTIVOLT_API_TOKEN: '', ...env });
      expect(res.status).not.toBe(0);
      expect(res.stderr).toMatch(/OPTIVOLT_API_TOKEN/);
      expect(res.stdout + res.stderr).not.toContain('wrong-guess');
      expect(seen).toHaveLength(1);
    }
  });
});
