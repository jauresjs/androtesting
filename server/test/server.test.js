import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { request } from 'node:http';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createApp } from '../src/app.js';

const APK = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(100_000, 7), Buffer.from('AndroidManifest.xml')]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]);
const SCRIPT = '- open app\n- screenshot';

let dir, store, server, base, clock, dev;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'androtesting-'));
  clock = 0;
  // In memory: creating a database file can take seconds while antivirus checks it.
  store = new Store(dir, { now: () => Date.now() + clock, file: ':memory:' });
  server = createApp(store, { pollMs: 150, sweepMs: 3600_000, log: (...a) => { throw new Error(a.join(' ')); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  dev = store.addDeveloper('Dev').key;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(token, method, path, body, extra = {}) {
  const raw = Buffer.isBuffer(body);
  const res = await fetch(base + path, {
    method, ...extra,
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  const json = res.headers.get('content-type')?.includes('json') ? JSON.parse(bytes) : null;
  return { status: res.status, json, bytes };
}
const joinPhone = async (model = 'S10', android = 12) =>
  store.addPhone(model, android);
let uploads = 0;
const upload = async (key = dev) => (await call(key, 'POST', `/v1/apps?name=app${uploads++}.apk`, APK)).json.id;
const start = async (more = {}, key = dev) => (await call(key, 'POST', '/v1/runs', { app: await upload(key), script: SCRIPT, ...more })).json.id;
const next = (phone) => call(phone.token, 'POST', '/v1/phone/next');
const result = (phone, job, outcome, message = 'm') =>
  call(phone.token, 'POST', `/v1/phone/jobs/${job}/result`, { outcome, message, package: 'a.b', durationMs: 1234, steps: [{ line: 1, step: 'open app', ok: true, ms: 5 }] });
const look = async (id, key = dev) => (await call(key, 'GET', `/v1/runs/${id}`)).json;

test('a test goes from upload to result', async () => {
  const phone = await joinPhone();
  const id = await start();
  assert.equal((await look(id)).status, 'queued');

  const { job, script, app } = (await next(phone)).json;
  assert.equal(script, SCRIPT);
  assert.equal(app.size, APK.length);
  assert.equal((await look(id)).status, 'running');
  assert.equal((await call(dev, 'GET', '/v1/phones')).json[0].status, 'busy');
  assert.deepEqual((await call(phone.token, 'GET', `/v1/phone/jobs/${job}/app`)).bytes, APK);
  assert.equal((await call(phone.token, 'POST', `/v1/phone/jobs/${job}/alive`)).status, 200);
  assert.equal((await call(phone.token, 'PUT', `/v1/phone/jobs/${job}/screenshots/step002.jpg`, JPEG)).status, 200);
  assert.equal((await result(phone, job, 'PASSED')).status, 200);

  const run = await look(id);
  assert.equal(run.status, 'finished');
  assert.equal(run.outcome, 'PASSED');
  assert.equal(run.testMs, 1234);
  assert.equal(run.phone.model, 'S10');
  assert.equal(run.steps.length, 1);
  assert.deepEqual((await call(dev, 'GET', `/v1/runs/${id}/screenshots/step002.jpg`)).bytes, JPEG);
  assert.equal((await result(phone, job, 'FAILED')).status, 409);
});

test('a waiting phone gets a new test at once', async () => {
  const phone = await joinPhone();
  const app = await upload();
  const waiting = next(phone);
  await new Promise((r) => setTimeout(r, 40));
  await call(dev, 'POST', '/v1/runs', { app, script: SCRIPT });
  assert.equal((await waiting).status, 200);
  assert.equal((await next(await joinPhone())).status, 204);
});

test('two phones never get the same test', async () => {
  const phones = await Promise.all([1, 2, 3, 4].map(() => joinPhone()));
  const app = await upload();
  const polls = phones.map(next);
  await new Promise((r) => setTimeout(r, 40));
  await call(dev, 'POST', '/v1/runs', { app, script: SCRIPT });
  assert.deepEqual((await Promise.all(polls)).map((p) => p.status).sort(), [200, 204, 204, 204]);
});

test('a phone that hangs up while waiting is not given a test', async () => {
  const phone = await joinPhone();
  const app = await upload();
  const stop = new AbortController();
  const waiting = call(phone.token, 'POST', '/v1/phone/next', undefined, { signal: stop.signal }).catch(() => 'gone');
  await new Promise((r) => setTimeout(r, 40));
  stop.abort();
  assert.equal(await waiting, 'gone');
  await new Promise((r) => setTimeout(r, 40));
  const id = (await call(dev, 'POST', '/v1/runs', { app, script: SCRIPT })).json.id;
  await new Promise((r) => setTimeout(r, 40));
  assert.equal((await look(id)).status, 'queued');
});

test('a locked phone passes the test on to another', async () => {
  const [a, b] = [await joinPhone('A'), await joinPhone('B')];
  const id = await start();
  const { job } = (await next(a)).json;
  await call(a.token, 'PUT', `/v1/phone/jobs/${job}/screenshots/step001.jpg`, JPEG);
  await result(a, job, 'INTERRUPTED');
  assert.equal((await look(id)).status, 'queued');
  assert.deepEqual(readdirSync(join(dir, 'shots')), []);
  await result(b, (await next(b)).json.job, 'PASSED');
  assert.equal((await look(id)).phone.model, 'B');
});

test('a silent phone loses its test, and its late result is ignored', async () => {
  const [a, b] = [await joinPhone('A'), await joinPhone('B')];
  const id = await start();
  const { job } = (await next(a)).json;
  clock += store.limits.leaseMs + 1000;
  assert.equal((await call(a.token, 'POST', `/v1/phone/jobs/${job}/alive`)).status, 409);
  store.sweep();
  assert.equal((await look(id)).status, 'queued');
  const second = (await next(b)).json.job;
  assert.equal((await result(a, job, 'FAILED')).status, 409);
  await result(b, second, 'PASSED');
  assert.equal((await look(id)).outcome, 'PASSED');
});

test('a phone cannot hold a test forever by staying alive', async () => {
  const phone = await joinPhone();
  await start();
  const { job } = (await next(phone)).json;
  for (let i = 0; i < 14; i++) {
    clock += 60_000;
    assert.equal((await call(phone.token, 'POST', `/v1/phone/jobs/${job}/alive`)).status, 200);
  }
  clock += 61_000;
  assert.equal((await call(phone.token, 'POST', `/v1/phone/jobs/${job}/alive`)).status, 409);
});

test('a phone asking for work has dropped its old test', async () => {
  const phone = await joinPhone();
  const id = await start();
  const first = (await next(phone)).json.job;
  const second = (await next(phone)).json.job;
  assert.notEqual(first, second);
  assert.equal((await call(phone.token, 'GET', `/v1/phone/jobs/${first}/app`)).status, 409);
  await result(phone, second, 'PASSED');
  assert.equal((await look(id)).outcome, 'PASSED');
});

test('a phone that refuses is not asked again, and the host\'s apps stay private', async () => {
  const [a, b] = [await joinPhone('A'), await joinPhone('B')];
  const id = await start();
  await result(a, (await next(a)).json.job, 'REFUSED', 'com.secret.app is already on this phone');
  assert.equal((await next(a)).status, 204);
  assert.equal((await look(id)).status, 'queued');
  await result(b, (await next(b)).json.job, 'REFUSED', 'com.secret.app is already on this phone');
  const run = await look(id);
  assert.equal(run.outcome, 'ERROR');
  assert.ok(!JSON.stringify(run).includes('already'));
});

test('gives up on a test that is always cut off', async () => {
  const phone = await joinPhone();
  const id = await start();
  for (let i = 0; i < store.limits.attempts; i++) await result(phone, (await next(phone)).json.job, 'INTERRUPTED');
  assert.equal((await look(id)).outcome, 'ERROR');
  assert.equal((await next(phone)).status, 204);
});

test('a test nobody takes ends after a day', async () => {
  await joinPhone();
  const id = await start();
  clock += store.limits.queueMs + 1000;
  store.sweep();
  assert.equal((await look(id)).outcome, 'ERROR');
});

test('cancelling stops a waiting and a running test', async () => {
  const phone = await joinPhone();
  const waiting = await start();
  assert.equal((await call(dev, 'POST', `/v1/runs/${waiting}/cancel`)).json.outcome, 'CANCELLED');
  const running = await start();
  const { job } = (await next(phone)).json;
  await call(dev, 'POST', `/v1/runs/${running}/cancel`);
  assert.equal((await call(phone.token, 'POST', `/v1/phone/jobs/${job}/alive`)).status, 409);
  assert.equal((await result(phone, job, 'PASSED')).status, 409);
  assert.equal((await look(running)).outcome, 'CANCELLED');
});

test('tests go only to the phone or Android version asked for', async () => {
  const [old, recent] = [await joinPhone('Old', 10), await joinPhone('New', 14)];
  await start({ android: 14 });
  assert.equal((await next(old)).status, 204);
  await result(recent, (await next(recent)).json.job, 'PASSED');
  await start({ phone: old.id });
  assert.equal((await next(recent)).status, 204);
  assert.equal((await next(old)).status, 200);
  assert.equal((await call(dev, 'POST', '/v1/runs', { app: await upload(), script: SCRIPT, android: 9 })).status, 400);
});

test('developers see only their own apps and tests', async () => {
  const phone = await joinPhone();
  const other = store.addDeveloper('Other').key;
  const id = await start();
  const { job } = (await next(phone)).json;
  await call(phone.token, 'PUT', `/v1/phone/jobs/${job}/screenshots/step001.jpg`, JPEG);
  await result(phone, job, 'PASSED');
  const app = (await call(dev, 'GET', '/v1/apps')).json[0].id;
  assert.equal((await call(other, 'GET', `/v1/runs/${id}`)).status, 404);
  assert.equal((await call(other, 'GET', `/v1/runs/${id}/screenshots/step001.jpg`)).status, 404);
  assert.equal((await call(other, 'POST', `/v1/runs/${id}/cancel`)).status, 404);
  assert.equal((await call(other, 'POST', '/v1/runs', { app, script: SCRIPT })).status, 404);
  assert.deepEqual((await call(other, 'GET', '/v1/runs')).json, []);
});

test('phones and developers cannot use each other\'s access', async () => {
  const [a, b] = [await joinPhone('A'), await joinPhone('B')];
  await start();
  const { job } = (await next(a)).json;
  assert.equal((await call(b.token, 'GET', `/v1/phone/jobs/${job}/app`)).status, 409);
  assert.equal((await call(dev, 'POST', '/v1/phone/next')).status, 401);
  assert.equal((await call(a.token, 'GET', '/v1/runs')).status, 401);
  assert.equal((await call(null, 'GET', '/v1/runs')).status, 401);
  assert.equal((await call('wrong', 'GET', '/v1/runs')).status, 401);
});

test('refuses bad uploads, scripts and requests', async () => {
  await joinPhone();
  assert.equal((await call(dev, 'POST', '/v1/apps', Buffer.alloc(50_000, 1))).status, 400);
  assert.equal((await call(dev, 'POST', '/v1/apps', Buffer.from('PK\x03\x04 just a zip', 'latin1'))).status, 400);
  assert.deepEqual(readdirSync(join(dir, 'apps')), []);
  const bad = await call(dev, 'POST', '/v1/runs', { app: await upload(), script: 'open app\npress "X"' });
  assert.equal(bad.status, 400);
  assert.match(bad.json.error, /^Line 2/);
  assert.equal((await call(dev, 'POST', '/v1/runs', Buffer.from('{'))).status, 400);
  assert.equal((await call(dev, 'POST', '/v1/runs', Buffer.alloc(2 * 1024 * 1024, 32))).status, 413);
  assert.equal((await call(dev, 'GET', '/v1/nothing')).status, 404);
  assert.equal((await call(dev, 'DELETE', '/v1/runs')).status, 405);
});

test('remembers everything after a restart', () => {
  const a = new Store(dir);
  const { id } = a.addDeveloper('Kept');
  a.close();
  const b = new Store(dir);
  assert.equal(b.get('SELECT name FROM developers WHERE id = ?', id).name, 'Kept');
  b.close();
});

// --- the website

const web = (method, path, { cookie, header = true, body } = {}) => fetch(base + path, {
  method, body: body && JSON.stringify(body),
  headers: { ...(cookie && { Cookie: cookie }), ...(header && { 'X-AndroTesting': '1' }) },
});
const EMAIL = 'dev@example.com';
const PASSWORD = 'correct horse battery';
const signIn = async () => {
  if (!store.loginOf(EMAIL)) {
    await web('POST', '/v1/signup', { body: { email: EMAIL, password: PASSWORD } });
    store.approve(EMAIL);
  }
  return (await web('POST', '/v1/session', { body: { email: EMAIL, password: PASSWORD } })).headers.get('set-cookie');
};

test('serves the website, and nothing else from the disk', async () => {
  for (const [path, type] of [['/', 'text/html'], ['/site.js', 'text/javascript'], ['/style.css', 'text/css'], ['/script.js', 'text/javascript']]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.ok(res.headers.get('content-type').startsWith(type), path);
    assert.match(res.headers.get('content-security-policy'), /default-src 'none'/);
  }
  for (const path of ['/store.js', '/src/store.js', '/../package.json', '/%2e%2e/data/androtesting.db', '/data/androtesting.db']) {
    assert.ok((await fetch(base + path)).status >= 400, path);
  }
});

test('signing in gives a cookie that scripts cannot read, and signing out ends it', async () => {
  const set = await signIn();
  assert.equal((await web('POST', '/v1/session', { body: { email: EMAIL, password: 'wrong password' } })).status, 401);
  assert.equal((await web('POST', '/v1/session', { body: { key: dev } })).status, 401); // a key no longer signs in a browser
  assert.match(set, /HttpOnly/);
  assert.match(set, /SameSite=Strict/);
  assert.ok(!set.includes(PASSWORD));
  const cookie = set.split(';')[0];
  assert.deepEqual(await (await web('GET', '/v1/me', { cookie })).json(), { name: 'dev', email: EMAIL, approved: true, admin: false });
  assert.equal((await web('DELETE', '/v1/session', { cookie })).status, 200);
  assert.equal((await web('GET', '/v1/me', { cookie })).status, 401);
});

test('another website cannot act as a signed-in developer', async () => {
  const cookie = (await signIn()).split(';')[0];
  assert.equal((await web('POST', '/v1/runs', { cookie, header: false, body: {} })).status, 401);
  assert.equal((await web('DELETE', '/v1/session', { cookie, header: false })).status, 401);
  assert.equal((await web('GET', '/v1/runs', { cookie })).headers.get('access-control-allow-origin'), null);
});

test('a session ends after a month', async () => {
  const cookie = (await signIn()).split(';')[0];
  clock += store.limits.sessionMs + 1000;
  assert.equal((await web('GET', '/v1/me', { cookie })).status, 401);
});

test('a session is no use as an API key or on the phone side', async () => {
  const cookie = (await signIn()).split(';')[0];
  assert.equal((await call(cookie.split('=')[1], 'GET', '/v1/runs')).status, 401);
  assert.equal((await web('POST', '/v1/phone/next', { cookie })).status, 401);
});

test('the same app uploaded twice is stored once', async () => {
  const first = await call(dev, 'POST', '/v1/apps?name=my.apk', APK);
  const again = await call(dev, 'POST', '/v1/apps?name=my.apk', APK);
  assert.equal(first.status, 201);
  assert.equal(again.status, 200);
  assert.equal(again.json.id, first.json.id);
  assert.equal(readdirSync(join(dir, 'apps')).length, 1);
  const other = store.addDeveloper('Other').key;
  assert.notEqual((await call(other, 'POST', '/v1/apps?name=my.apk', APK)).json.id, first.json.id);
});

test('developers and phones each read only their own usage', async () => {
  const phone = await joinPhone();
  const id = await start();
  await result(phone, (await next(phone)).json.job, 'PASSED');
  void id;
  const mine = (await call(dev, 'GET', '/v1/usage')).json;
  assert.equal(mine.ms, 1000); // the server saw a few milliseconds: never more than that, rounded up
  assert.equal(mine.tests, 1);
  assert.equal((await call(phone.token, 'GET', '/v1/phone/usage')).json.thisMonth.ms, 1000);
  assert.equal((await call(store.addDeveloper('Other').key, 'GET', '/v1/usage')).json.ms, 0);
  assert.equal((await call(dev, 'GET', '/v1/usage?month=2026-13')).status, 400);
  assert.equal((await call(dev, 'GET', '/v1/phone/usage')).status, 401);
  assert.equal((await call(phone.token, 'GET', '/v1/usage')).status, 401);
});

test('the landing page, the developers’ site and the host app download', async () => {
  const landing = await call(null, 'GET', '/');
  assert.equal(landing.status, 200);
  assert.match(landing.bytes.toString(), /For hosts/);
  const page = async (path, lang) => {
    const res = await fetch(base + path, { headers: lang ? { 'Accept-Language': lang } : {} });
    return { lang: res.headers.get('content-language'), vary: res.headers.get('vary'), html: await res.text() };
  };
  const french = await page('/', 'fr-CA,fr;q=0.9,en;q=0.8');
  assert.equal(french.lang, 'fr');
  assert.equal(french.vary, 'Accept-Language');
  assert.match(french.html, /<html lang="fr">/);
  assert.match(french.html, /Devenir hôte/);
  assert.equal((await page('/', 'zh-CN,zh;q=0.9')).lang, 'en');
  assert.equal((await page('/', 'sw, pt;q=0.5')).lang, 'pt');
  for (const lang of ['en', 'fr', 'de', 'es', 'pt']) {
    const chosen = await page(`/${lang}`, 'de');
    assert.equal(chosen.lang, lang);
    assert.match(chosen.html, new RegExp(`href="/${lang}" lang="${lang}" aria-current="page"`));
  }
  assert.equal((await call(null, 'GET', '/it')).status, 404);
  assert.equal((await call(null, 'GET', '/wp-login.php')).status, 404);
  assert.match(french.html, /<link rel="canonical" href="https:\/\/androtesting\.online\/fr">/);
  assert.match((await page('/', 'en')).html, /<link rel="canonical" href="https:\/\/androtesting\.online\/">/);
  const robots = await fetch(`${base}/robots.txt`);
  assert.match(robots.headers.get('content-type'), /^text\/plain/);
  assert.match(await robots.text(), /Disallow: \/v1\/\nDisallow: \/download\/[\s\S]*Sitemap: https:\/\/androtesting\.online\/sitemap\.xml/);
  const sitemap = await (await fetch(`${base}/sitemap.xml`)).text();
  for (const path of ['/', '/fr', '/de', '/es', '/pt']) assert.match(sitemap, new RegExp(`<loc>https://androtesting\\.online${path}</loc>`));
  for (const [path, type] of [['/favicon.svg', 'image/svg+xml'], ['/favicon.ico', 'image/x-icon'], ['/apple-touch-icon.png', 'image/png'], ['/og.png', 'image/png']]) {
    const res = await fetch(base + path);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get('content-type').split(';')[0], type);
  }
  assert.match((await call(null, 'GET', '/app')).bytes.toString(), /<meta name="robots" content="noindex">/);
});

test('with a main address, the landing pages move there; the API and the app stay at the old one', async () => {
  const other = createApp(store, { pollMs: 100, sweepMs: 3600_000, siteHost: 'androtesting.online', log: () => {} });
  await new Promise((r) => other.listen(0, '127.0.0.1', r));
  const at = `http://127.0.0.1:${other.address().port}`;
  try {
    // fetch() sets Host from the address, so a plain request stands in for a visitor at another domain.
    const get = (path, host) => new Promise((resolve, reject) => {
      request(at + path, { headers: { Host: host } }, (res) => {
        res.resume();
        resolve({ status: res.statusCode, headers: { get: (name) => res.headers[name] } });
      }).on('error', reject).end();
    });
    for (const path of ['/', '/fr', '/pt', '/robots.txt', '/sitemap.xml', '/?ref=reddit']) {
      const res = await get(path, 'www.smartdataset.online');
      assert.equal(res.status, 301, path);
      assert.equal(res.headers.get('location'), `https://androtesting.online${path}`);
    }
    assert.equal((await get('/fr', 'androtesting.online')).status, 200);
    assert.equal((await get('/robots.txt', 'AndroTesting.online')).status, 200);
    assert.equal((await get('/', 'androtesting.online:443')).status, 200);
    for (const path of ['/app', '/landing.css', '/og.png', '/v1/phone/signin/start']) {
      assert.notEqual((await get(path, 'www.smartdataset.online')).status, 301, path);
    }
  } finally {
    other.closeAllConnections();
    await new Promise((r) => other.close(r));
  }
  assert.match((await call(null, 'GET', '/app')).bytes.toString(), /site\.js/);
  assert.equal((await call(null, 'GET', '/landing.css')).status, 200);
  assert.equal((await call(null, 'GET', '/download/AndroTesting.apk')).status, 404);
  mkdirSync(join(dir, 'downloads'));
  writeFileSync(join(dir, 'downloads', 'AndroTesting.apk'), APK);
  const apk = await call(null, 'GET', '/download/AndroTesting.apk');
  assert.equal(apk.status, 200);
  assert.equal(apk.bytes.length, APK.length);
});
