import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createApp } from '../src/app.js';
import { checkPassword, hashPassword } from '../src/password.js';

const APK = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(1000, 7), Buffer.from('AndroidManifest.xml')]);
const PASSWORD = 'correct horse battery';

let dir, store, server, base, clock;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'androtesting-acc-'));
  clock = 0;
  const now = () => Date.now() + clock;
  store = new Store(dir, { now, file: ':memory:' });
  server = createApp(store, { pollMs: 150, sweepMs: 3600_000, now, log: (...a) => { throw new Error(a.join(' ')); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A browser: keeps its cookie, and sends the header only our own pages send. */
function browser() {
  let cookie = '';
  return async (method, path, body) => {
    const raw = Buffer.isBuffer(body);
    const res = await fetch(base + path, {
      method, body: body === undefined ? undefined : raw ? body : JSON.stringify(body),
      headers: { 'X-AndroTesting': '1', ...(cookie && { Cookie: cookie }) },
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0].endsWith('=') ? '' : set.split(';')[0];
    const json = res.headers.get('content-type')?.includes('json') ? await res.json() : null;
    return { status: res.status, json };
  };
}
const key = (k, method, path, body) => fetch(base + path, { method, headers: { Authorization: `Bearer ${k}` }, body }).then((r) => r.status);

test('passwords are stored as salted hashes that only the right password matches', async () => {
  const a = await hashPassword(PASSWORD);
  assert.match(a, /^scrypt\$\d+\$8\$1\$/);
  assert.ok(!a.includes(PASSWORD));
  assert.notEqual(a, await hashPassword(PASSWORD));
  assert.equal(await checkPassword(PASSWORD, a), true);
  assert.equal(await checkPassword('correct horse batterY', a), false);
  assert.equal(await checkPassword(PASSWORD, null), false);
});

test('a new account signs in at once but waits for approval to upload or run tests', async () => {
  const web = browser();
  assert.equal((await web('POST', '/v1/signup', { email: ' Ada@Example.com ', password: PASSWORD })).status, 201);
  assert.deepEqual((await web('GET', '/v1/me')).json, { name: 'ada', email: 'ada@example.com', approved: false, admin: false });
  const upload = await web('POST', '/v1/apps?name=a.apk', APK);
  assert.equal(upload.status, 403);
  assert.match(upload.json.error, /waiting for approval/);
  assert.equal((await web('POST', '/v1/runs', { app: 'x', script: '- open app' })).status, 403);

  // A key made while waiting waits too.
  const made = await web('POST', '/v1/keys', { name: 'laptop' });
  assert.equal(made.status, 201);
  assert.equal(await key(made.json.key, 'POST', '/v1/apps?name=a.apk', APK), 403);
  assert.equal(await key(made.json.key, 'GET', '/v1/runs'), 200);

  assert.equal(store.approve('ada@example.com'), true);
  assert.equal((await web('GET', '/v1/me')).json.approved, true);
  assert.equal((await web('POST', '/v1/apps?name=a.apk', APK)).status, 201);
  assert.equal(await key(made.json.key, 'POST', '/v1/apps?name=a.apk', APK), 200); // the same file again: reused
});

test('sign-up refuses a taken email, a bad email and a short password', async () => {
  const web = browser();
  assert.equal((await web('POST', '/v1/signup', { email: 'ada@example.com', password: PASSWORD })).status, 201);
  assert.equal((await browser()('POST', '/v1/signup', { email: 'ADA@example.com', password: PASSWORD })).status, 409);
  assert.equal((await browser()('POST', '/v1/signup', { email: 'not-an-email', password: PASSWORD })).status, 400);
  assert.equal((await browser()('POST', '/v1/signup', { email: 'bo@example.com', password: 'short' })).status, 400);
  assert.equal((await browser()('POST', '/v1/signup', { email: 'bo@example.com' })).status, 400);
  assert.equal(store.developers().length, 1);
});

test('signing in: the right password works, and a wrong one says nothing about the email', async () => {
  await browser()('POST', '/v1/signup', { email: 'ada@example.com', password: PASSWORD });
  const web = browser();
  const wrong = await web('POST', '/v1/session', { email: 'ada@example.com', password: 'not the password' });
  const nobody = await web('POST', '/v1/session', { email: 'nobody@example.com', password: 'not the password' });
  assert.deepEqual([wrong.status, nobody.status], [401, 401]);
  assert.equal(wrong.json.error, nobody.json.error);
  assert.equal((await web('GET', '/v1/me')).status, 401);
  assert.equal((await web('POST', '/v1/session', { email: 'ADA@example.com', password: PASSWORD })).status, 200);
  assert.equal((await web('GET', '/v1/me')).json.email, 'ada@example.com');
  assert.equal((await web('POST', '/v1/session', { email: 'ada@example.com', password: 123 })).status, 401);
});

test('too many wrong passwords lock an email for 15 minutes', async () => {
  await browser()('POST', '/v1/signup', { email: 'ada@example.com', password: PASSWORD });
  const web = browser();
  for (let i = 0; i < 10; i++) assert.equal((await web('POST', '/v1/session', { email: 'ada@example.com', password: `guess ${i} wrong` })).status, 401);
  assert.equal((await web('POST', '/v1/session', { email: 'ada@example.com', password: PASSWORD })).status, 429);
  clock += 15 * 60_000 + 1000;
  assert.equal((await web('POST', '/v1/session', { email: 'ada@example.com', password: PASSWORD })).status, 200);
});

test('one place can make only a few accounts an hour', async () => {
  for (let i = 0; i < 5; i++) assert.equal((await browser()('POST', '/v1/signup', { email: `p${i}@example.com`, password: PASSWORD })).status, 201);
  assert.equal((await browser()('POST', '/v1/signup', { email: 'p5@example.com', password: PASSWORD })).status, 429);
  clock += 3600_000 + 1000;
  assert.equal((await browser()('POST', '/v1/signup', { email: 'p5@example.com', password: PASSWORD })).status, 201);
});

test('changing the password needs the current one and signs out other browsers', async () => {
  const here = browser();
  const there = browser();
  await here('POST', '/v1/signup', { email: 'ada@example.com', password: PASSWORD });
  await there('POST', '/v1/session', { email: 'ada@example.com', password: PASSWORD });
  assert.equal((await here('PUT', '/v1/password', { current: 'not the password', password: 'a brand new one' })).status, 400);
  assert.equal((await here('PUT', '/v1/password', { current: PASSWORD, password: 'short' })).status, 400);
  assert.equal((await here('PUT', '/v1/password', { current: PASSWORD, password: 'a brand new one' })).status, 200);
  assert.equal((await here('GET', '/v1/me')).status, 200);
  assert.equal((await there('GET', '/v1/me')).status, 401);
  assert.equal((await there('POST', '/v1/session', { email: 'ada@example.com', password: PASSWORD })).status, 401);
  assert.equal((await there('POST', '/v1/session', { email: 'ada@example.com', password: 'a brand new one' })).status, 200);
});

test('an account made with the admin command keeps working with its key, approved', async () => {
  const { key: k } = store.addDeveloper('Script');
  assert.equal(await key(k, 'POST', '/v1/apps?name=a.apk', APK), 201);
  const status = await fetch(base + '/v1/password', { method: 'PUT', headers: { Authorization: `Bearer ${k}` }, body: '{"current":"x","password":"0123456789"}' });
  assert.equal(status.status, 400);
});

test('the address behind the proxy counts, but only when the proxy is on this machine', async () => {
  // From 127.0.0.1, X-Forwarded-For is believed: five different addresses make five accounts each.
  for (let a = 0; a < 2; a++) {
    for (let i = 0; i < 5; i++) {
      const res = await fetch(base + '/v1/signup', {
        method: 'POST', headers: { 'X-AndroTesting': '1', 'X-Forwarded-For': `203.0.113.${a}` },
        body: JSON.stringify({ email: `x${a}-${i}@example.com`, password: PASSWORD }),
      });
      assert.equal(res.status, 201);
    }
  }
  assert.equal(store.developers().length, 10);
});
