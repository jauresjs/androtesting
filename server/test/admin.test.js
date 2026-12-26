import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createApp } from '../src/app.js';

const APK = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(1000, 3), Buffer.from('AndroidManifest.xml')]);
const SCRIPT = 'open app';

let dir, store, server, base, admin, alice, bob;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'androtesting-admin-'));
  store = new Store(dir, { file: ':memory:' });
  server = createApp(store, { pollMs: 100, sweepMs: 3600_000, log: (...a) => { throw new Error(a.join(' ')); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  admin = await signUp('boss@example.com');
  store.makeAdmin('boss@example.com');
  alice = store.addDeveloper('Alice');
  bob = store.addDeveloper('Bob');
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(auth, method, path, body) {
  const headers = {};
  if (auth?.cookie) Object.assign(headers, { Cookie: auth.cookie, 'X-AndroTesting': '1' });
  else if (auth) headers.Authorization = `Bearer ${auth}`;
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
async function signUp(email) {
  const res = await fetch(`${base}/v1/signup`, { method: 'POST', headers: { 'X-AndroTesting': '1' }, body: JSON.stringify({ email, password: 'a long enough password' }) });
  return { cookie: res.headers.get('set-cookie').split(';')[0] };
}
const joinPhone = async (model) => store.addPhone(model, 12);
const next = async (phone) => (await call(phone.token, 'POST', '/v1/phone/next')).json;
const upload = async (key) => (await call(key, 'POST', '/v1/apps?name=a.apk', APK)).json.id;
const developerId = (name) => store.developers().find((d) => d.name === name).id;

test('only an admin signed in on the website opens admin routes', async () => {
  assert.equal((await call(admin, 'GET', '/v1/admin/developers')).status, 200);
  assert.equal((await call(alice.key, 'GET', '/v1/admin/developers')).status, 403);
  assert.equal((await call(await signUp('someone@example.com'), 'GET', '/v1/admin/phones')).status, 403);
  // An admin's API key does not open them either: keys sit on build servers.
  const key = store.addKey(store.loginOf('boss@example.com').id, 'ci').key;
  assert.equal((await call(key, 'GET', '/v1/admin/developers')).status, 403);
  assert.equal((await call(null, 'GET', '/v1/admin/developers')).status, 401);
  assert.equal((await call(admin, 'GET', '/v1/me')).json.admin, true);
});

test('approves and suspends developers, and resets a password', async () => {
  const carol = await signUp('carol@example.com');
  const id = store.loginOf('carol@example.com').id;
  const list = (await call(admin, 'GET', '/v1/admin/developers')).json;
  assert.equal(list[0].email, 'carol@example.com'); // waiting accounts come first
  assert.equal(list[0].approved, false);
  assert.equal((await call(carol, 'POST', '/v1/apps?name=a.apk', APK)).status, 403);

  assert.equal((await call(admin, 'PUT', `/v1/admin/developers/${id}/approved`, { approved: true })).status, 200);
  assert.equal((await call(carol, 'POST', '/v1/apps?name=a.apk', APK)).status, 201);
  await call(admin, 'PUT', `/v1/admin/developers/${id}/approved`, { approved: false });
  assert.equal((await call(carol, 'POST', '/v1/apps?name=b.apk', APK)).status, 403);

  const { password } = (await call(admin, 'POST', `/v1/admin/developers/${id}/password`)).json;
  assert.equal((await call(carol, 'GET', '/v1/me')).status, 401); // signed out everywhere
  const res = await fetch(`${base}/v1/session`, { method: 'POST', headers: { 'X-AndroTesting': '1' }, body: JSON.stringify({ email: 'carol@example.com', password }) });
  assert.equal(res.status, 200);
  assert.equal((await call(admin, 'POST', `/v1/admin/developers/${developerId('Alice')}/password`)).status, 400); // key-only account
});

test('a reserved phone takes only its developer’s tests, and that developer uses only reserved phones', async () => {
  const one = await joinPhone('One');
  const two = await joinPhone('Two');
  assert.equal((await call(admin, 'PUT', `/v1/admin/phones/${one.id}/reservation`, { developer: developerId('Alice') })).status, 200);

  assert.deepEqual((await call(alice.key, 'GET', '/v1/phones')).json.map((p) => p.model), ['One']);
  assert.deepEqual((await call(bob.key, 'GET', '/v1/phones')).json.map((p) => p.model), ['Two']);
  const bobApp = await upload(bob.key);
  assert.equal((await call(bob.key, 'POST', '/v1/runs', { app: bobApp, script: SCRIPT, phone: one.id })).status, 400);

  const aliceRun = (await call(alice.key, 'POST', '/v1/runs', { app: await upload(alice.key), script: SCRIPT })).json;
  const bobRun = (await call(bob.key, 'POST', '/v1/runs', { app: bobApp, script: SCRIPT })).json;
  // Alice's test is older, but phone two is not hers; phone one is not Bob's.
  assert.equal((await call(two.token, 'POST', '/v1/phone/next')).status, 200);
  assert.equal(store.runFor(developerId('Bob'), bobRun.id).status, 'running');
  await next(one);
  assert.equal(store.runFor(developerId('Alice'), aliceRun.id).status, 'running');

  const phones = (await call(admin, 'GET', '/v1/admin/phones')).json;
  assert.equal(phones.find((p) => p.id === one.id).reservedFor.name, 'Alice');
  await call(admin, 'PUT', `/v1/admin/phones/${one.id}/reservation`, { developer: null });
  assert.equal((await call(bob.key, 'GET', '/v1/phones')).json.length, 2);
  assert.equal((await call(admin, 'PUT', `/v1/admin/phones/${one.id}/reservation`, { developer: 'ffffffffffffffff' })).status, 404);
});

test('an admin starts a test of any app on the phone they pick, reservations aside', async () => {
  const one = await joinPhone('One');
  await call(admin, 'PUT', `/v1/admin/phones/${one.id}/reservation`, { developer: developerId('Alice') });
  const bobApp = await upload(bob.key);
  const apps = (await call(admin, 'GET', `/v1/admin/developers/${developerId('Bob')}/apps`)).json;
  assert.deepEqual(apps.map((a) => a.id), [bobApp]);

  const r = await call(admin, 'POST', '/v1/admin/runs', { developer: developerId('Bob'), app: bobApp, script: SCRIPT, phone: one.id });
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.equal(r.json.developer.name, 'Bob');
  const job = await next(one);
  assert.ok(job.job);
  await call(one.token, 'POST', `/v1/phone/jobs/${job.job}/result`, { outcome: 'PASSED', message: 'ok', durationMs: 1000, steps: [] });
  assert.equal((await call(admin, 'GET', `/v1/admin/runs/${r.json.id}`)).json.outcome, 'PASSED');
  assert.equal((await call(bob.key, 'GET', `/v1/runs/${r.json.id}`)).json.outcome, 'PASSED'); // Bob sees it too
  const all = (await call(admin, 'GET', '/v1/admin/runs')).json;
  assert.equal(all[0].byAdmin, true);

  assert.equal((await call(admin, 'POST', '/v1/admin/runs', { developer: developerId('Bob'), app: 'ffffffffffffffff', script: SCRIPT })).status, 404);
  assert.equal((await call(admin, 'POST', '/v1/admin/runs', { developer: 'ffffffffffffffff', app: bobApp, script: SCRIPT })).status, 404);
});

test('shows the month’s usage', async () => {
  const u = (await call(admin, 'GET', '/v1/admin/usage')).json;
  assert.deepEqual([u.developers, u.phones], [[], []]);
  assert.equal((await call(admin, 'GET', '/v1/admin/usage?month=nope')).status, 400);
});

test('gives the setup bonus once, and refuses a cash-out under $5', async () => {
  const one = await joinPhone('One');
  const earnings = async () => (await call(one.token, 'GET', '/v1/phone/earnings')).json;
  assert.equal((await earnings()).balance, 0);
  assert.equal((await call(one.token, 'POST', '/v1/phone/setup-done', {})).status, 400); // terms not accepted
  assert.deepEqual((await call(one.token, 'POST', '/v1/phone/setup-done', { terms: 1 })).json, { bonus: 100, balance: 100 });
  assert.equal((await call(one.token, 'POST', '/v1/phone/setup-done', { terms: 1 })).json.balance, 100);
  assert.equal((await earnings()).minCashout, 500);

  const refused = await call(one.token, 'POST', '/v1/phone/cashout');
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /\$5/);
  store.run("INSERT INTO credits VALUES ('x', ?, 'other', 450, 0)", one.id);
  assert.equal((await call(one.token, 'POST', '/v1/phone/cashout')).status, 200);
  assert.ok((await call(admin, 'GET', `/v1/admin/phones/${one.id}`)).json.cashoutAsked);

  // paying a month's work leaves the balance alone; paying the balance out clears the request
  await call(admin, 'POST', `/v1/admin/phones/${one.id}/payouts`, { amount: '3', currency: 'USD', month: '2026-11' });
  assert.equal((await earnings()).balance, 550);
  await call(admin, 'POST', `/v1/admin/phones/${one.id}/payouts`, { amount: '5.50', currency: 'USD' });
  const after = await earnings();
  assert.deepEqual([after.balance, after.cashoutAsked], [0, null]);
});

test('records payments to a host by hand, and the host sees them with their work', async () => {
  const one = await joinPhone('One');
  assert.equal((await call(admin, 'PUT', `/v1/admin/phones/${one.id}/label`, { label: 'Awa, Dakar, mobile money' })).status, 200);
  const pay = await call(admin, 'POST', `/v1/admin/phones/${one.id}/payouts`, { amount: '12,50', currency: 'usd', month: '2026-11', note: 'November, thank you' });
  assert.equal(pay.status, 201, JSON.stringify(pay.json));
  assert.deepEqual([pay.json.amount, pay.json.currency, pay.json.month], [1250, 'USD', '2026-11']);
  await call(admin, 'POST', `/v1/admin/phones/${one.id}/payouts`, { amount: '3', currency: 'USD' });
  for (const bad of [{ amount: '0', currency: 'USD' }, { amount: '-1', currency: 'USD' }, { amount: '5', currency: 'dollars' }, { amount: 5, currency: 'USD' }, { amount: '5', currency: 'USD', month: 'soon' }]) {
    assert.equal((await call(admin, 'POST', `/v1/admin/phones/${one.id}/payouts`, bad)).status, 400, JSON.stringify(bad));
  }

  const page = (await call(admin, 'GET', `/v1/admin/phones/${one.id}`)).json;
  assert.equal(page.label, 'Awa, Dakar, mobile money');
  assert.deepEqual(page.paid, [{ currency: 'USD', amount: 1550, payments: 2 }]);
  assert.equal(page.months.length, 12);
  assert.equal(page.payouts.length, 2);

  const mine = (await call(one.token, 'GET', '/v1/phone/earnings')).json;
  assert.deepEqual(mine.paid, [{ currency: 'USD', amount: 1550, payments: 2 }]);
  assert.equal(mine.payouts.find((p) => p.month === '2026-11').note, 'November, thank you');
  assert.equal(mine.days.length, 30);
  assert.ok(mine.thisMonth && mine.allTime);
  assert.equal(mine.label, undefined); // the admin's note stays with the admin

  assert.equal((await call(admin, 'DELETE', `/v1/admin/payouts/${page.payouts[0].id}`)).status, 200);
  assert.equal((await call(one.token, 'GET', '/v1/phone/earnings')).json.payouts.length, 1);
  assert.equal((await call(alice.key, 'GET', `/v1/admin/phones/${one.id}`)).status, 403);
});

test('a new host gets only Google Play apps, until an admin allows private apps', async () => {
  store.run("INSERT INTO hosts (id, google, email, name, approved, created) VALUES ('aaaaaaaaaaaaaaaa', 'g1', 'host@example.com', 'Host', 1, 0)");
  const phone = store.addPhone('A14', 12, 'aaaaaaaaaaaaaaaa');
  await call(phone.token, 'POST', '/v1/phone/sync', { allowKeep: false, play: true });
  const app = await upload(alice.key);
  const refused = await call(alice.key, 'POST', '/v1/runs', { app, script: SCRIPT });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /only apps from Google Play/);
  const play = (await call(alice.key, 'POST', '/v1/apps/play', { link: 'org.wikipedia' })).json.id;
  assert.equal((await call(alice.key, 'POST', '/v1/runs', { app: play, script: SCRIPT })).status, 201);
  assert.deepEqual((await next(phone)).play, { package: 'org.wikipedia' });

  let host = (await call(admin, 'GET', '/v1/admin/hosts')).json[0];
  assert.equal(host.privateApps, false);
  assert.equal((await call(alice.key, 'PUT', '/v1/admin/hosts/aaaaaaaaaaaaaaaa/private-apps', { allowed: true })).status, 403);
  assert.equal((await call(admin, 'PUT', '/v1/admin/hosts/aaaaaaaaaaaaaaaa/private-apps', { allowed: 'yes' })).status, 400);
  assert.equal((await call(admin, 'PUT', '/v1/admin/hosts/bbbbbbbbbbbbbbbb/private-apps', { allowed: true })).status, 404);
  assert.equal((await call(admin, 'PUT', '/v1/admin/hosts/aaaaaaaaaaaaaaaa/private-apps', { allowed: true })).status, 200);
  host = (await call(admin, 'GET', '/v1/admin/hosts')).json[0];
  assert.equal(host.privateApps, true);
  assert.equal((await call(admin, 'GET', '/v1/admin/phones')).json[0].onlyPlayApps, false);
  assert.equal((await call(alice.key, 'POST', '/v1/runs', { app, script: SCRIPT })).status, 201);

  // Back to Google Play only: a queued uploaded app is no longer handed to that phone.
  assert.equal((await call(admin, 'PUT', '/v1/admin/hosts/aaaaaaaaaaaaaaaa/private-apps', { allowed: false })).status, 200);
  const job = await call(phone.token, 'POST', '/v1/phone/next');
  assert.ok(job.status === 204 || job.json?.app === undefined);

  // A phone from before Google sign-in, with no host, still takes uploaded apps.
  const old = await joinPhone('S10');
  assert.ok((await next(old)).app);
});
