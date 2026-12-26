import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../../server/src/store.js';
import { createApp } from '../../server/src/app.js';
import { main } from '../androtesting.mjs';

const APK = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(1000), Buffer.from('AndroidManifest.xml')]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 9]);
let dir, store, server, env, phone, phoneTimer;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'androtesting-cli-'));
  store = new Store(dir, { file: ':memory:' });
  server = createApp(store, { pollMs: 100, log: () => {} });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  env = { ANDROTESTING_KEY: store.addDeveloper('Dev').key, ANDROTESTING_SERVER: `http://127.0.0.1:${server.address().port}/` };
  phone = store.addPhone('Stand-in', 12);
  writeFileSync(join(dir, 'app.apk'), APK);
  writeFileSync(join(dir, 'ok.txt'), 'open app\nscreenshot\n');
});
afterEach(async () => {
  clearInterval(phoneTimer);
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A phone that takes each test and reports `outcome`. */
function phoneThat(outcome, { after = 0 } = {}) {
  const call = (method, path, body) => fetch(env.ANDROTESTING_SERVER.replace(/\/$/, '') + path, {
    method, headers: { Authorization: `Bearer ${phone.token}` }, body,
  });
  let busy = false;
  phoneTimer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      const res = await call('POST', '/v1/phone/next');
      if (res.status !== 200) return;
      const { job, keep } = await res.json();
      await new Promise((r) => setTimeout(r, after));
      await call('PUT', `/v1/phone/jobs/${job}/screenshots/step002.jpg`, JPEG);
      const failed = outcome === 'FAILED';
      await call('POST', `/v1/phone/jobs/${job}/result`, JSON.stringify({
        outcome, message: failed ? 'line 2: "Hello" is not visible' : 'ok', package: 'a.b', durationMs: 1500, kept: !!keep,
        steps: [{ line: 1, step: 'open app', ok: true, ms: 1000 }, { line: 2, step: 'screenshot', ok: !failed, ms: 500, screenshot: 'step002.jpg', ...(failed && { error: 'not <visible> & "gone"' }) }],
      }));
    } catch { /* the server is closing */ } finally { busy = false; }
  }, 50);
}

async function cli(args, options = {}) {
  let out = '';
  let err = '';
  const code = await main(args, { env, out: { write: (s) => { out += s; } }, err: { write: (s) => { err += s; } }, ...options });
  return { code, out, err };
}
// Tests keep their app for 15 days unless told otherwise; most tests here don't care, so they say --no-keep.
const run = (...more) => cli(['run', '--app', join(dir, 'app.apk'), '--script', join(dir, 'ok.txt'), '--out', join(dir, 'out'),
  ...(more.includes('--keep') || more.includes('--kept') || more.includes('--default-keep') ? more.filter((m) => m !== '--default-keep') : ['--no-keep', ...more])]);

test('a passing test exits 0 and saves its result and screenshots', async () => {
  phoneThat('PASSED');
  const r = await run('--junit', join(dir, 'junit.xml'));
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /pass {2}screenshot/);
  assert.match(r.out, /^PASSED/m);
  const [id] = readdirSync(join(dir, 'out'));
  assert.deepEqual(readFileSync(join(dir, 'out', id, 'step002.jpg')), JPEG);
  assert.equal(JSON.parse(readFileSync(join(dir, 'out', id, 'result.json'))).outcome, 'PASSED');
  assert.match(readFileSync(join(dir, 'junit.xml'), 'utf8'), /tests="2" failures="0" errors="0"/);
});

test('a failing test exits 1, and its JUnit report is valid XML', async () => {
  phoneThat('FAILED');
  const r = await run('--junit', join(dir, 'junit.xml'));
  assert.equal(r.code, 1, r.err);
  assert.match(r.out, /FAIL {2}screenshot/);
  const xml = readFileSync(join(dir, 'junit.xml'), 'utf8');
  assert.match(xml, /failures="1"/);
  assert.match(xml, /not &lt;visible&gt; &amp; &quot;gone&quot;/);
});

test('a test that never gets a phone is cancelled at the time limit and exits 2', async () => {
  const r = await run('--timeout', '3s');
  assert.equal(r.code, 2);
  assert.match(r.err, /No result after 3s: cancelling/);
  assert.match(r.out, /^CANCELLED/m);
  assert.equal(store.get('SELECT outcome FROM runs').outcome, 'CANCELLED');
});

test('stopping the tool cancels its test', async () => {
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 2500);
  const r = await cli(['run', '--app', join(dir, 'app.apk'), '--script', join(dir, 'ok.txt'), '--out', join(dir, 'out'), '--no-keep'], { signal: stop.signal });
  assert.equal(r.code, 2);
  assert.match(r.err, /Stopped/);
  assert.equal(store.get('SELECT outcome FROM runs').outcome, 'CANCELLED');
});

test('a bad script, file, key or option exits 3 without starting anything', async () => {
  writeFileSync(join(dir, 'bad.txt'), 'open app\npress "Go"\n');
  const bad = await cli(['run', '--app', join(dir, 'app.apk'), '--script', join(dir, 'bad.txt')]);
  assert.equal(bad.code, 3);
  assert.match(bad.err, /Line 2: not a step I know/);
  assert.equal((await cli(['run', '--app', join(dir, 'none.apk'), '--script', join(dir, 'ok.txt')])).code, 3);
  assert.equal((await cli(['run', '--app', join(dir, 'app.apk')])).code, 3);
  assert.equal((await cli(['run', '--bogus'])).code, 3);
  assert.equal((await cli(['run', '--app', join(dir, 'app.apk'), '--script', join(dir, 'ok.txt'), '--timeout', 'soon'])).code, 3);
  env.ANDROTESTING_KEY = 'dev_wrong';
  const key = await run();
  assert.equal(key.code, 3);
  assert.match(key.err, /did not accept the API key/);
  delete env.ANDROTESTING_KEY;
  assert.equal((await run()).code, 3);
  assert.equal(store.get('SELECT count(*) n FROM runs').n, 0);
});

test('a server that cannot be reached exits 2', async () => {
  env.ANDROTESTING_SERVER = 'http://127.0.0.1:9';
  const r = await run();
  assert.equal(r.code, 2);
  assert.match(r.err, /Can't reach/);
});

test('--no-wait prints the id; status and cancel work with it', async () => {
  const started = await run('--no-wait');
  assert.equal(started.code, 0);
  const id = started.out.trim();
  assert.match(id, /^[0-9a-f]{16}$/);
  assert.equal((await cli(['status', id])).code, 2);
  const cancelled = await cli(['cancel', id]);
  assert.match(cancelled.out, /^CANCELLED/m);
  assert.equal((await cli(['status', 'nope'])).code, 3);
});

test('lists phones', async () => {
  const r = await cli(['phones']);
  assert.equal(r.code, 0);
  assert.match(r.out, /Android 12 +Stand-in/);
});

test('--keep leaves the app on a phone that allows it; kept, --kept and uninstall work with it', async () => {
  store.syncPhone(store.phoneByToken(phone.token), true);
  phoneThat('PASSED');
  const first = await run('--keep', '2h');
  assert.equal(first.code, 0, first.err);
  const id = /--kept ([0-9a-f]{16})/.exec(first.out)?.[1];
  assert.ok(id, first.out);
  assert.match((await cli(['kept'])).out, new RegExp(`${id}  app.apk  on Stand-in  kept until`));

  const again = await cli(['run', '--kept', id, '--script', join(dir, 'ok.txt'), '--out', join(dir, 'out')]);
  assert.equal(again.code, 0, again.err);

  assert.match((await cli(['uninstall', id])).out, /app.apk is being removed from Stand-in/);
  assert.match((await cli(['kept'])).out, /being removed/);
});

test('refuses a bad keep time, and --kept with --app', async () => {
  for (const t of ['31d', '0h', '5', 'soon']) assert.equal((await run('--keep', t)).code, 3, t);
  assert.equal((await run('--kept', 'ffffffffffffffff')).code, 3);
  assert.equal((await cli(['uninstall', 'nope'])).code, 3);
});

test('keeps the app for 15 days by default, and --play installs from Google Play', async () => {
  store.syncPhone(store.phoneByToken(phone.token), true, true);
  phoneThat('PASSED');
  const r = await run('--default-keep');
  assert.equal(r.code, 0, r.err);
  const id = /--kept ([0-9a-f]{16})/.exec(r.out)[1];
  const k = store.install(store.developers()[0].id, id);
  assert.equal(k.expires - k.created, 15 * 24 * 3600_000);

  const p = await cli(['run', '--play', 'https://play.google.com/store/apps/details?id=org.wikipedia', '--script', join(dir, 'ok.txt'), '--out', join(dir, 'out'), '--no-keep']);
  assert.equal(p.code, 0, p.err);
  assert.match(p.err, /org.wikipedia: the phone installs it from Google Play/);
  assert.equal((await cli(['run', '--play', 'https://example.com/x', '--script', join(dir, 'ok.txt')])).code, 3);
  assert.equal((await cli(['run', '--play', 'org.wikipedia', '--app', 'x.apk', '--script', join(dir, 'ok.txt')])).code, 3);
});
