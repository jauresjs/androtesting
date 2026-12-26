import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { createApp } from '../src/app.js';

async function withServer(work) {
  const dir = mkdtempSync(join(tmpdir(), 'androtesting-keys-'));
  const store = new Store(dir, { file: ':memory:' });
  const server = createApp(store);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (key, method, path, body) => {
    const res = await fetch(base + path, { method, headers: { Authorization: `Bearer ${key}` }, body: body && JSON.stringify(body) });
    return { status: res.status, json: await res.json().catch(() => null) };
  };
  try { await work({ store, call }); } finally {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('developers make, list and delete their own keys', () => withServer(async ({ store, call }) => {
  const first = store.addDeveloper('Ada').key;
  const made = await call(first, 'POST', '/v1/keys', { name: ' build server ' });
  assert.equal(made.status, 201);
  assert.equal(made.json.name, 'build server');
  assert.match(made.json.key, /^dev_/);
  const second = made.json.key;
  assert.equal((await call(second, 'GET', '/v1/runs')).status, 200);

  const list = (await call(first, 'GET', '/v1/keys')).json;
  assert.deepEqual(list.map((k) => k.name), ['build server', 'First key']);
  assert.ok(!JSON.stringify(list).includes('dev_'), 'a key is shown once only');
  assert.ok(list[0].lastUsed > 0);

  const other = store.addDeveloper('Bob').key;
  assert.equal((await call(other, 'DELETE', `/v1/keys/${list[0].id}`)).status, 404);
  assert.equal((await call(second, 'GET', '/v1/runs')).status, 200);
  assert.equal((await call(first, 'DELETE', `/v1/keys/${list[0].id}`)).status, 200);
  assert.equal((await call(second, 'GET', '/v1/runs')).status, 401);
  assert.equal((await call(first, 'POST', '/v1/keys', { name: '' })).status, 400);
}));

test('a database from before keys had their own table keeps working', () => {
  const dir = mkdtempSync(join(tmpdir(), 'androtesting-old-'));
  const file = join(dir, 'old.db');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE developers (id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, created INTEGER NOT NULL);
    CREATE TABLE apps (id TEXT PRIMARY KEY, developer TEXT NOT NULL REFERENCES developers(id), name TEXT NOT NULL, size INTEGER NOT NULL, sha256 TEXT NOT NULL, created INTEGER NOT NULL);
    INSERT INTO developers VALUES ('d1', 'Ada', 'aa7f7bc16a3e9e9b5e6ec2c3d4d0e1a73e9c7f4b0e1e6e39d1bfa3f3f1c7c2d9', 1);
    INSERT INTO apps VALUES ('a1', 'd1', 'x.apk', 1, 'h', 1);`);
  old.close();
  const store = new Store(dir, { file });
  assert.deepEqual(store.keys('d1').map((k) => k.name), ['First key']);
  assert.equal(store.apps('d1').length, 1);
  assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
  assert.deepEqual(store.developers().map((d) => [d.name, d.email, d.approved]), [['Ada', null, true]]); // old accounts stay approved
  store.close();
  new Store(dir, { file }).close(); // a second start changes nothing
  rmSync(dir, { recursive: true, force: true });
});
