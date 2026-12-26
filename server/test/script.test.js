// Mirrors the phone's TestScriptTest.kt, so the two readers cannot drift apart unnoticed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { scriptError } from '../src/script.js';

test('accepts every kind of step', () => {
  assert.equal(scriptError(`
    # a comment
    - open app
    - type "Ada" into "Name"
    tap "Greet"

    - CHECK "Hello, Ada!" is visible
    - check "Error" is not visible
    - wait 1 second
    - screenshot`), null);
  assert.equal(scriptError('\uFEFF- open app\r\n- type "say \\"hi\\" \\\\ $1" into "Name"\r\n- type "" into "Name"\r\n'), null);
});

test('names the bad line', () => {
  for (const bad of ['- open app\n- press "Greet"', '- open app\n- tap Greet', '- open app\n- tap " "',
    '- open app\n- wait 61 seconds', '- open app\n- wait 0 seconds', '\n- tap "Greet"']) {
    assert.match(scriptError(bad) ?? 'accepted', /^Line 2:/, bad);
  }
});

test('rejects empty and oversized scripts', () => {
  assert.ok(scriptError('# nothing\n\n'));
  assert.ok(scriptError('open app\n' + 'screenshot\n'.repeat(200)));
});

test('agrees with the sample scripts', () => {
  const read = (n) => readFileSync(new URL(`../../sample/scripts/${n}.txt`, import.meta.url), 'utf8');
  for (const n of ['pass', 'fail', 'crash', 'slow', 'lock-last']) assert.equal(scriptError(read(n)), null, n);
  assert.match(scriptError(read('bad')), /^Line 2:/);
});
