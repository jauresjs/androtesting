import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../src/store.js';
import { createApp } from '../src/app.js';
import { BadGoogleToken, googleSignIn } from '../src/google.js';

const CLIENT = 'test-client.apps.googleusercontent.com';
// Stands in for Google: the server is given this public key instead of fetching Google's.
const google = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const keys = [{ ...google.publicKey.export({ format: 'jwk' }), kid: 'k1' }];
const part = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
function idToken(claims = {}, { key = google.privateKey, kid = 'k1', alg = 'RS256' } = {}) {
  const body = `${part({ alg, kid })}.${part({ iss: 'https://accounts.google.com', aud: CLIENT, exp: Date.now() / 1000 + 3600,
    sub: '1', email: 'awa@example.com', email_verified: true, name: 'Awa', ...claims })}`;
  return `${body}.${sign('RSA-SHA256', Buffer.from(body), key).toString('base64url')}`;
}
const device = (name) => createHash('sha256').update(name).digest('hex');

let dir, store, server, base, clock, admin;
const listen = async (options = {}) => {
  server = createApp(store, { pollMs: 100, sweepMs: 3600_000, now: () => Date.now() + clock, log: () => {},
    google: googleSignIn(CLIENT, { fetchKeys: async () => ({ keys, maxAgeMs: 3600_000 }) }), ...options });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
};
const hangUp = async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'androtesting-hosts-'));
  clock = 0;
  store = new Store(dir, { file: ':memory:' });
  await listen();
  const boss = store.signUp('boss@example.com', 'x');
  store.makeAdmin('boss@example.com');
  admin = { Cookie: `androtesting_session=${store.addSession(boss)}`, 'X-AndroTesting': '1' };
});
afterEach(async () => {
  await hangUp();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

async function call(headers, method, path, body) {
  const res = await fetch(base + path, { method, headers: typeof headers === 'string' ? { Authorization: `Bearer ${headers}` } : headers ?? {}, body: body && JSON.stringify(body) });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}
async function signIn(sub, phone, { token = null, claims = {}, more = {} } = {}) {
  const { nonce } = (await call(null, 'POST', '/v1/phone/signin/start')).json;
  return call(token, 'POST', '/v1/phone/signin', { idToken: idToken({ sub, email: `${sub}@example.com`, nonce, ...claims }), nonce,
    model: phone, android: 12, device: device(phone), ...more });
}
const done = async (p) => (await call(p.token, 'POST', '/v1/phone/setup-done', { terms: 1 })).json;
const balance = async (p) => (await call(p.token, 'GET', '/v1/phone/earnings')).json.balance;

test('only a fresh token from Google, for this app and this sign-in, is accepted', async () => {
  const g = googleSignIn(CLIENT, { fetchKeys: async () => ({ keys, maxAgeMs: 3600_000 }) });
  assert.deepEqual(await g.verify(idToken({ nonce: 'n' }), 'n'), { sub: '1', email: 'awa@example.com', name: 'Awa' });
  const [head, , signature] = idToken({ nonce: 'n' }).split('.');
  const forged = [
    idToken({ nonce: 'n' }, { key: other.privateKey }),
    idToken({ nonce: 'n' }, { kid: 'unknown' }),
    idToken({ nonce: 'n' }, { alg: 'none' }),
    idToken({ nonce: 'n', aud: 'another-app' }),
    idToken({ nonce: 'n', iss: 'https://evil.example' }),
    idToken({ nonce: 'n', exp: Date.now() / 1000 - 3600 }),
    idToken({ nonce: 'n', email_verified: false }),
    idToken({ nonce: 'different' }),
    `${head}.${part({ sub: '2' })}.${signature}`,
    'rubbish', 'a.b.c', null,
  ];
  for (const t of forged) await assert.rejects(g.verify(t, 'n'), BadGoogleToken, String(t));
});

test('a host signs in, waits for approval, then their phone gets tests', async () => {
  const r = await signIn('awa', 'S10');
  assert.equal(r.status, 201, JSON.stringify(r.json));
  assert.deepEqual([r.json.email, r.json.approved, r.json.bonus], ['awa@example.com', false, true]);
  const phone = r.json;
  const dev = store.addDeveloper('Dev');
  assert.deepEqual((await call(dev.key, 'GET', '/v1/phones')).json, []); // developers don't see it yet
  const app = store.addApp(store.newAppId(), dev.id, 'x.apk', 1, 'h');
  store.addRun(dev.id, app.id, 'open app', null, null);
  assert.equal((await call(phone.token, 'POST', '/v1/phone/sync', {})).json.approved, false);
  assert.equal((await call(phone.token, 'POST', '/v1/phone/next')).status, 204);
  assert.equal((await call(phone.token, 'POST', '/v1/phone/cashout')).status, 403);

  const [host] = (await call(admin, 'GET', '/v1/admin/hosts')).json;
  assert.deepEqual([host.email, host.approved, host.phones[0].model], ['awa@example.com', false, 'S10']);
  assert.equal((await call(dev.key, 'PUT', `/v1/admin/hosts/${host.id}/approved`, { approved: true })).status, 403);
  assert.equal((await call(admin, 'PUT', `/v1/admin/hosts/${host.id}/approved`, { approved: true })).status, 200);
  assert.equal((await call(phone.token, 'POST', '/v1/phone/sync', {})).json.approved, true);
  assert.equal((await call(dev.key, 'GET', '/v1/phones')).json.length, 1);
  // An uploaded app waits: a new host gets only Google Play apps until allowed private apps.
  assert.equal((await call(phone.token, 'POST', '/v1/phone/next')).status, 204);
  assert.equal((await call(admin, 'PUT', `/v1/admin/hosts/${host.id}/private-apps`, { allowed: true })).status, 200);
  assert.equal((await call(phone.token, 'POST', '/v1/phone/next')).status, 200);
  assert.equal((await call(admin, 'GET', '/v1/admin/phones')).json[0].host.email, 'awa@example.com');
});

test('a reinstall gives the same phone back; the old access stops', async () => {
  const first = (await signIn('awa', 'S10')).json;
  await done(first);
  const again = (await signIn('awa', 'S10')).json;
  assert.equal(again.id, first.id);
  assert.notEqual(again.token, first.token);
  assert.equal(again.bonus, false);
  assert.equal(await balance(again), 100);
  assert.equal((await call(first.token, 'GET', '/v1/phone/earnings')).status, 401);
});

test('the bonus comes once per Google account and once per phone; a host’s phones share a balance', async () => {
  const one = (await signIn('awa', 'S10')).json;
  assert.deepEqual(await done(one), { bonus: 100, balance: 100 });
  assert.deepEqual(await done(one), { bonus: 100, balance: 100 }); // the first answer may have been lost
  const second = (await signIn('awa', 'Pixel')).json;
  assert.equal(second.bonus, false);
  assert.deepEqual(await done(second), { bonus: 0, balance: 100 });
  const friend = (await signIn('ben', 'S10')).json; // another account, same phone
  assert.notEqual(friend.id, one.id);
  assert.deepEqual(await done(friend), { bonus: 0, balance: 0 });

  // paid once, from either phone's page: gone from both
  store.run("INSERT INTO credits VALUES ('x', ?, 'other', 450, ?)", second.id, Date.now());
  store.setHostApproved(store.phoneByToken(one.token).host, true);
  assert.equal((await call(one.token, 'POST', '/v1/phone/cashout')).status, 200);
  await call(admin, 'POST', `/v1/admin/phones/${second.id}/payouts`, { amount: '5.50', currency: 'USD' });
  const e = (await call(one.token, 'GET', '/v1/phone/earnings')).json;
  assert.deepEqual([e.balance, e.cashoutAsked, e.payouts.length], [0, null, 1]);
});

test('a phone from before Google sign-in keeps its record when its owner signs in', async () => {
  const old = store.addPhone('S10', 12);
  await done(old);
  const now = (await signIn('awa', 'S10', { token: old.token })).json;
  assert.equal(now.id, old.id);
  assert.equal(await balance(now), 100);
  // but someone else's phone cannot be taken over with its token
  const thief = (await signIn('ben', 'Pixel', { token: now.token })).json;
  assert.notEqual(thief.id, now.id);
});

test('refuses replayed, late, incomplete and emulator sign-ins', async () => {
  const { nonce, clientId } = (await call(null, 'POST', '/v1/phone/signin/start')).json;
  assert.equal(clientId, CLIENT);
  const body = { idToken: idToken({ nonce }), nonce, model: 'S10', android: 12, device: device('S10') };
  assert.equal((await call(null, 'POST', '/v1/phone/signin', { ...body, device: 'short' })).status, 400);
  assert.equal((await call(null, 'POST', '/v1/phone/signin', { ...body, emulator: true })).status, 403);
  assert.equal((await call(null, 'POST', '/v1/phone/signin', body)).status, 201);
  assert.equal((await call(null, 'POST', '/v1/phone/signin', body)).status, 403); // the nonce works once

  const late = (await call(null, 'POST', '/v1/phone/signin/start')).json.nonce;
  clock += 11 * 60_000;
  assert.equal((await call(null, 'POST', '/v1/phone/signin', { ...body, nonce: late, idToken: idToken({ nonce: late }) })).status, 403);
});

test('says so when Google is not set up or cannot be reached', async () => {
  await hangUp();
  await listen({ google: null });
  assert.equal((await call(null, 'POST', '/v1/phone/signin/start')).status, 503);
  await hangUp();
  await listen({ google: googleSignIn(CLIENT, { fetchKeys: async () => { throw new Error('offline'); } }) });
  assert.equal((await signIn('awa', 'S10')).status, 503);
});
