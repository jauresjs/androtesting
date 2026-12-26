import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createApp, playPackage } from '../src/app.js';

let dir, store, server, base, dev;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'androtesting-play-'));
  store = new Store(dir, { file: ':memory:' });
  server = createApp(store, { pollMs: 100, sweepMs: 3600_000, log: (...a) => { throw new Error(a.join(' ')); } });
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

async function call(token, method, path, body) {
  const res = await fetch(base + path, { method, headers: token ? { Authorization: `Bearer ${token}` } : {}, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
const joinPhone = async (sync) => {
  const p = store.addPhone('S10', 12);
  if (sync) await call(p.token, 'POST', '/v1/phone/sync', sync);
  return p;
};

test('reads the package from Play links, and nothing else', () => {
  const id = 'com.whatsapp';
  assert.equal(playPackage(`https://play.google.com/store/apps/details?id=${id}`), id);
  assert.equal(playPackage(`https://play.google.com/store/apps/details?id=${id}&hl=fr&gl=SN`), id);
  assert.equal(playPackage(` http://play.google.com/store/apps/details/?hl=en&id=${id} `), id);
  assert.equal(playPackage(`market://details?id=${id}`), id);
  assert.equal(playPackage(id), id);
  for (const bad of ['https://evil.example/store/apps/details?id=com.a', 'https://play.google.com/store/apps/dev?id=123',
    'https://play.google.com/store/apps/details?id=nodots', 'com.a b', '', 'javascript:alert(1)', 42, null, 'a'.repeat(600)]) {
    assert.equal(playPackage(bad), null, String(bad));
  }
});

test('a Play app goes only to phones that install from Google Play, with no file to download', async () => {
  const add = await call(dev, 'POST', '/v1/apps/play', { link: 'https://play.google.com/store/apps/details?id=org.wikipedia&hl=en' });
  assert.equal(add.status, 201);
  assert.equal(add.json.play, 'org.wikipedia');
  assert.equal(add.json.name, 'org.wikipedia');
  assert.equal((await call(dev, 'POST', '/v1/apps/play', { link: 'org.wikipedia' })).status, 200); // the same app again
  assert.equal((await call(dev, 'GET', '/v1/apps')).json.length, 1);
  assert.equal((await call(dev, 'POST', '/v1/apps/play', { link: 'https://example.com' })).status, 400);

  const old = await joinPhone({ allowKeep: false }); // an older phone app: says nothing about Play
  assert.equal((await call(dev, 'POST', '/v1/runs', { app: add.json.id, script: 'open app' })).status, 400);
  const plays = await joinPhone({ allowKeep: false, play: true });
  const run = await call(dev, 'POST', '/v1/runs', { app: add.json.id, script: 'open app' });
  assert.equal(run.status, 201);

  assert.equal((await call(old.token, 'POST', '/v1/phone/next')).status, 204);
  const job = (await call(plays.token, 'POST', '/v1/phone/next')).json;
  assert.deepEqual(job.play, { package: 'org.wikipedia' });
  assert.equal(job.app, undefined);
  assert.equal((await call(plays.token, 'GET', `/v1/phone/jobs/${job.job}/app`)).status, 404);
  assert.equal((await call(dev, 'GET', '/v1/phones')).json.find((p) => p.id === plays.id).installsFromPlay, true);
});

test('keeping a Play app needs a phone that does both', async () => {
  const app = (await call(dev, 'POST', '/v1/apps/play', { link: 'org.wikipedia' })).json.id;
  await joinPhone({ allowKeep: true });
  await joinPhone({ allowKeep: false, play: true });
  assert.equal((await call(dev, 'POST', '/v1/runs', { app, script: 'open app', keepMinutes: 60 })).status, 400);
  await joinPhone({ allowKeep: true, play: true });
  assert.equal((await call(dev, 'POST', '/v1/runs', { app, script: 'open app', keepMinutes: 60 })).status, 201);
});

test('a phone with the Google Play version of the app gets only Google Play apps', async () => {
  const APK = Buffer.concat([Buffer.from('PK\x03\x04', 'latin1'), Buffer.alloc(1000, 5), Buffer.from('AndroidManifest.xml')]);
  const upload = await fetch(`${base}/v1/apps?name=mine.apk`, { method: 'POST', headers: { Authorization: `Bearer ${dev}` }, body: APK });
  const uploaded = (await upload.json()).id;
  const play = (await call(dev, 'POST', '/v1/apps/play', { link: 'org.wikipedia' })).json.id;

  const playOnly = await joinPhone({ allowKeep: true, play: true, playOnly: true });
  const refused = await call(dev, 'POST', '/v1/runs', { app: uploaded, script: 'open app' });
  assert.equal(refused.status, 400);
  assert.match(refused.json.error, /only apps from Google Play/);
  assert.equal((await call(dev, 'POST', '/v1/runs', { app: uploaded, script: 'open app', keepMinutes: 60 })).status, 400);
  assert.equal((await call(dev, 'GET', '/v1/phones')).json[0].onlyPlayApps, true);

  // With a website phone too, the uploaded app is accepted, but only that phone gets it.
  const website = await joinPhone({ allowKeep: false, play: true });
  assert.equal((await call(dev, 'POST', '/v1/runs', { app: uploaded, script: 'open app' })).status, 201);
  assert.equal((await call(playOnly.token, 'POST', '/v1/phone/next')).status, 204);
  assert.ok((await call(website.token, 'POST', '/v1/phone/next')).json.app);

  assert.equal((await call(dev, 'POST', '/v1/runs', { app: play, script: 'open app', keepMinutes: 60 })).status, 201);
  assert.deepEqual((await call(playOnly.token, 'POST', '/v1/phone/next')).json.play, { package: 'org.wikipedia' });

  // A sync that leaves playOnly out (an older app) turns it off again.
  await call(playOnly.token, 'POST', '/v1/phone/sync', { allowKeep: true, play: true });
  assert.equal((await call(dev, 'GET', '/v1/phones')).json.find((p) => p.id === playOnly.id).onlyPlayApps, false);
});
