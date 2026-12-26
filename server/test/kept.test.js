import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createApp } from '../src/app.js';

const APK = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(1000, 7), Buffer.from('AndroidManifest.xml')]);
const SCRIPT = '- open app';
const HOUR = 3600_000;

let dir, store, server, base, clock, dev, app;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'androtesting-kept-'));
  clock = 0;
  const now = () => Date.now() + clock;
  store = new Store(dir, { now, file: ':memory:' });
  server = createApp(store, { pollMs: 100, sweepMs: 3600_000, now, log: (...a) => { throw new Error(a.join(' ')); } });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
  dev = store.addDeveloper('Dev').key;
  app = (await call(dev, 'POST', '/v1/apps?name=steps.apk', APK)).json.id;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(token, method, path, body) {
  const res = await fetch(base + path, {
    method, headers: token ? { Authorization: `Bearer ${token}` } : {},
    body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const joinPhone = async (allowKeep) => {
  const p = store.addPhone('S10', 12);
  await sync(p, { allowKeep });
  return p;
};
const sync = async (phone, body = {}) => (await call(phone.token, 'POST', '/v1/phone/sync', { allowKeep: true, ...body })).json.installs;
const next = async (phone) => (await call(phone.token, 'POST', '/v1/phone/next')).json;
const start = async (more) => (await call(dev, 'POST', '/v1/runs', { app, script: SCRIPT, ...more }));
const finish = (phone, job, outcome = 'PASSED', kept = true) => call(phone.token, 'POST', `/v1/phone/jobs/${job}/result`,
  { outcome, message: 'm', package: 'com.example.steps', durationMs: 1000, steps: [], kept });
const kept = async (id) => (await call(dev, 'GET', `/v1/installs/${id}`)).json;

/** Runs a keep test to the end on `phone`, and returns the kept app's id. */
async function keepOn(phone, minutes = 60, outcome = 'PASSED') {
  const run = (await start({ keepMinutes: minutes })).json;
  const job = await next(phone);
  assert.deepEqual(job.keep, { id: run.id, ms: minutes * 60_000 });
  await finish(phone, job.job, outcome);
  return run.id;
}

test('a kept app stays on the phone it ran on, for the time asked', async () => {
  const phone = await joinPhone(true);
  const id = await keepOn(phone, 90);
  const k = await kept(id);
  assert.equal(k.status, 'kept');
  assert.equal(k.package, 'com.example.steps');
  assert.equal(k.phone.id, phone.id);
  assert.equal(k.expires - k.created, 90 * 60_000);
  assert.deepEqual((await sync(phone)).map((i) => i.id), [id]);
  assert.equal((await call(dev, 'GET', `/v1/runs/${id}`)).json.kept.status, 'kept');
  assert.deepEqual((await call(dev, 'GET', '/v1/installs')).json.map((i) => i.id), [id]);
});

test('a failed test keeps its app too, but a test cut off does not', async () => {
  const phone = await joinPhone(true);
  assert.equal((await kept(await keepOn(phone, 60, 'FAILED'))).status, 'kept');

  const run = (await start({ keepMinutes: 60 })).json;
  await finish(phone, (await next(phone)).job, 'INTERRUPTED', false);
  assert.equal((await call(dev, 'GET', `/v1/installs/${run.id}`)).status, 404);
  assert.equal((await sync(phone)).length, 1);
});

test('keep tests go only to phones whose host lets apps stay, and only while they have room', async () => {
  const no = await joinPhone(false);
  const yes = await joinPhone(true);
  await start({ keepMinutes: 60 });
  assert.equal(await next(no), null);
  assert.ok((await next(yes)).keep);

  // The host turns it off: no keep test reaches that phone, and none can start.
  await sync(yes, { allowKeep: false });
  await sync(no, { allowKeep: false });
  assert.equal((await start({ keepMinutes: 60 })).status, 400);

  const full = await joinPhone(true);
  for (let i = 0; i < store.limits.keptPerPhone; i++) await keepOn(full);
  await start({ keepMinutes: 60 });
  assert.equal(await next(full), null);
  assert.ok((await next(await joinPhone(true))).keep);
});

test('a follow-up test runs on the kept copy, on its phone only', async () => {
  const phone = await joinPhone(true);
  const other = await joinPhone(true);
  const id = await keepOn(phone);
  const run = await start({ app: undefined, install: id, script: '- open app\n- check "Steps" is visible' });
  assert.equal(run.status, 201);
  assert.equal(run.json.install, id);
  assert.equal(run.json.keepMs, 0);
  assert.equal(await next(other), null);
  const job = await next(phone);
  assert.deepEqual(job.reuse, { id, package: 'com.example.steps' });
  assert.equal(job.keep, undefined);
  await finish(phone, job.job, 'PASSED', false);
  assert.equal((await kept(id)).status, 'kept'); // still there after the follow-up
});

test('the developer can uninstall a kept app at any time', async () => {
  const phone = await joinPhone(true);
  const id = await keepOn(phone);
  assert.equal((await call(dev, 'DELETE', `/v1/installs/${id}`)).json.status, 'removing');
  assert.deepEqual(await sync(phone), []);
  assert.equal((await start({ install: id })).status, 409);
  await sync(phone, { removed: [{ id }] });
  const k = await kept(id);
  assert.deepEqual([k.status, k.removedBy], ['removed', 'developer']);
});

test('a kept app goes when its time is up', async () => {
  const phone = await joinPhone(true);
  const id = await keepOn(phone, 60);
  clock += HOUR + 1000;
  assert.deepEqual(await sync(phone), []);
  assert.equal((await kept(id)).status, 'removing');
  await sync(phone, { removed: [{ id }] });
  assert.equal((await kept(id)).removedBy, 'expired');
});

test('the host can remove a kept app, and a follow-up waiting for it then ends', async () => {
  const phone = await joinPhone(true);
  const id = await keepOn(phone);
  const run = (await start({ install: id })).json;
  await sync(phone, { removed: [{ id, byHost: true }] });
  assert.equal((await kept(id)).removedBy, 'host');
  assert.equal(await next(phone), null);
  const r = (await call(dev, 'GET', `/v1/runs/${run.id}`)).json;
  assert.deepEqual([r.outcome, r.message], ['ERROR', 'the kept app is no longer on that phone']);
});

test('a phone cannot remove another phone\'s kept app, and a developer cannot see or remove another\'s', async () => {
  const phone = await joinPhone(true);
  const other = await joinPhone(true);
  const id = await keepOn(phone);
  await sync(other, { removed: [{ id, byHost: true }] });
  assert.equal((await kept(id)).status, 'kept');
  const stranger = store.addDeveloper('Stranger').key;
  assert.equal((await call(stranger, 'GET', `/v1/installs/${id}`)).status, 404);
  assert.equal((await call(stranger, 'DELETE', `/v1/installs/${id}`)).status, 404);
  assert.equal((await call(stranger, 'POST', '/v1/runs', { install: id, script: SCRIPT })).status, 404);
});

test('refuses keep times outside 1 minute to 30 days, and keep with a kept app', async () => {
  await joinPhone(true);
  for (const keepMinutes of [0, -5, 1.5, 30 * 24 * 60 + 1, '60']) assert.equal((await start({ keepMinutes })).status, 400, String(keepMinutes));
  assert.equal((await start({ keepMinutes: 30 * 24 * 60 })).status, 201);
  assert.equal((await start({ install: 'ffffffffffffffff', keepMinutes: 5 })).status, 400);
});

test('time kept on a phone is recorded apart from testing time, for both sides', async () => {
  const phone = await joinPhone(true);
  const id = await keepOn(phone, 600);
  clock += 2 * HOUR;
  await call(dev, 'DELETE', `/v1/installs/${id}`);
  clock += HOUR; // asking ends the count, even before the phone has removed it
  const usage = (await call(dev, 'GET', '/v1/usage')).json;
  assert.ok(Math.abs(usage.keptMs - 2 * HOUR) < 5000, String(usage.keptMs));
  assert.ok(Math.abs(store.phoneUsage(phone.id).thisMonth.keptMs - 2 * HOUR) < 5000);
  const report = store.monthReport(usage.month);
  assert.equal(report.developers[0].keptMs, usage.keptMs);
});
