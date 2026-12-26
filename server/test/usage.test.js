import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store, monthSpan } from '../src/store.js';

let dir, store, clock, dev, other, phone, second;
const DEC = Date.UTC(2026, 11, 20, 12);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'androtesting-usage-'));
  clock = DEC;
  store = new Store(dir, { file: ':memory:', now: () => clock });
  dev = store.addDeveloper('Ada').id;
  other = store.addDeveloper('Bob').id;
  phone = { ...store.addPhone('A', 12), android: 12 };
  second = { ...store.addPhone('B', 12), android: 12 };
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Starts a test for `who`, lets `p` take it, and after `serverMs` reports `outcome` with the phone's `testMs`. */
function runOnce(who, p, outcome, { serverMs = 60_000, testMs = 50_000 } = {}) {
  const app = store.addApp(store.newAppId(), who, 'x.apk', 1, `h${Math.random()}`);
  const run = store.addRun(who, app.id, 'open app', null, null);
  const { job } = store.claim(p);
  clock += serverMs;
  if (outcome) store.report(p, job, { outcome, message: '', durationMs: testMs, steps: [] });
  return { run: run.id, job };
}
const month = (who) => store.developerUsage(who, '2026-12');

test('a passed or failed test counts the phone\'s time, rounded up to a second', () => {
  runOnce(dev, phone, 'PASSED', { testMs: 50_001 });
  runOnce(dev, phone, 'FAILED', { testMs: 9_000 });
  assert.equal(month(dev).ms, 51_000 + 9_000);
  assert.equal(month(dev).tests, 2);
  assert.deepEqual(store.phoneUsage(phone.id).thisMonth, { month: '2026-12', ms: 60_000, tests: 2, keptMs: 0 });
});

test('a phone cannot claim more time than the server saw', () => {
  runOnce(dev, phone, 'PASSED', { serverMs: 20_000, testMs: 9_999_999 });
  assert.equal(month(dev).ms, 20_000);
});

test('tests that could not run, were dropped or refused cost nothing and earn nothing', () => {
  runOnce(dev, phone, 'INTERRUPTED');
  runOnce(dev, phone, 'ERROR');
  runOnce(dev, second, 'REFUSED');
  const { job } = runOnce(dev, phone, null);
  store.claim(phone); // asking again means it dropped the test
  void job;
  clock += store.limits.leaseMs * 2;
  store.sweep();
  assert.equal(month(dev).ms, 0);
  assert.equal(store.phoneUsage(phone.id).thisMonth.ms, 0);
  assert.equal(store.phoneUsage(second.id).thisMonth.ms, 0);
});

test('a test cut off once and then passed counts only the try that finished', () => {
  const app = store.addApp(store.newAppId(), dev, 'x.apk', 1, 'h');
  store.addRun(dev, app.id, 'open app', null, null);
  const first = store.claim(phone).job;
  clock += 30_000;
  store.report(phone, first, { outcome: 'INTERRUPTED', message: '', durationMs: 30_000, steps: [] });
  const again = store.claim(second).job;
  clock += 40_000;
  store.report(second, again, { outcome: 'PASSED', message: '', durationMs: 35_000, steps: [] });
  assert.equal(month(dev).ms, 35_000);
  assert.equal(month(dev).tests, 1);
  assert.equal(store.phoneUsage(phone.id).thisMonth.ms, 0);
  assert.equal(store.phoneUsage(second.id).thisMonth.ms, 35_000);
});

test('cancelling a running test counts the time until the cancel', () => {
  const { run } = runOnce(dev, phone, null, { serverMs: 12_300 });
  store.cancel(dev, run);
  assert.equal(month(dev).ms, 13_000);
  assert.equal(store.phoneUsage(phone.id).thisMonth.ms, 13_000);
});

test('each developer sees only their own time', () => {
  runOnce(dev, phone, 'PASSED');
  runOnce(other, phone, 'PASSED', { testMs: 1000 });
  assert.equal(month(dev).ms, 50_000);
  assert.equal(month(other).ms, 1000);
  const report = store.monthReport('2026-12');
  assert.deepEqual(report.developers.map((d) => [d.name, d.ms]), [['Ada', 50_000], ['Bob', 1000]]);
  assert.deepEqual(report.phones.map((p) => [p.model, p.ms, p.tests]), [['A', 51_000, 2]]);
});

test('time goes to the month the test ended in, in UTC, with a line per day', () => {
  clock = Date.UTC(2026, 10, 30, 23, 59, 30); // ends on 1 December
  runOnce(dev, phone, 'PASSED');
  clock = Date.UTC(2026, 11, 2, 10);
  runOnce(dev, phone, 'PASSED');
  runOnce(dev, phone, 'PASSED');
  assert.equal(store.developerUsage(dev, '2026-11').ms, 0);
  assert.deepEqual(month(dev).days, [{ day: '2026-12-01', ms: 50_000, tests: 1 }, { day: '2026-12-02', ms: 100_000, tests: 2 }]);
  clock = Date.UTC(2027, 0, 5);
  assert.deepEqual(store.phoneUsage(phone.id), {
    thisMonth: { month: '2027-01', ms: 0, tests: 0, keptMs: 0 }, lastMonth: { month: '2026-12', ms: 150_000, tests: 3, keptMs: 0 },
  });
});

test('tests that ended before recording existed are filled in once, at start-up', () => {
  const file = join(dir, 'real.db');
  let s = new Store(dir, { file, now: () => clock });
  const d = s.addDeveloper('Old').id;
  const p = { ...s.addPhone('C', 12), android: 12 };
  const app = s.addApp(s.newAppId(), d, 'x.apk', 1, 'h');
  s.addRun(d, app.id, 'open app', null, null);
  const { job } = s.claim(p);
  clock += 10_000;
  s.report(p, job, { outcome: 'PASSED', message: '', durationMs: 8_000, steps: [] });
  s.run('DELETE FROM usage'); // as before usage was recorded
  s.close();
  for (let i = 0; i < 2; i++) {
    s = new Store(dir, { file });
    assert.deepEqual(s.all('SELECT ms FROM usage').map((u) => u.ms), [8_000]);
    s.close();
  }
});

test('months are read strictly', () => {
  assert.deepEqual(monthSpan('2026-12'), [Date.UTC(2026, 11, 1), Date.UTC(2027, 0, 1)]);
  for (const bad of ['2026-13', '2026-1', '26-12', '2026-12-01', '']) assert.equal(monthSpan(bad), null, bad);
});
