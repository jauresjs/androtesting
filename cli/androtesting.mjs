#!/usr/bin/env node
// AndroTesting command-line tool. No dependencies: Node 20 or newer is enough.
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const HELP = `Run Android app tests on real phones.

Usage:
  androtesting run --app <file.apk> --script <script.txt> [options]
  androtesting run --play <Google Play link> --script <script.txt> [options]
  androtesting status <test id>
  androtesting cancel <test id>
  androtesting phones
  androtesting kept                 apps kept on phones after their test
  androtesting uninstall <test id>  remove a kept app from its phone now

Options for run:
  --android <n>     only a phone with this Android version, for example 12
  --phone <id>      only this phone (see: androtesting phones)
  --out <folder>    where to save screenshots and result.json (default: test-results)
  --junit <file>    also write a JUnit XML report, for build servers
  --timeout <time>  give up after this long, counting the wait for a phone: 90s, 20m, 2h (default 30m)
  --no-wait         start the test, print its id and stop
  --json            print the finished test as JSON instead of text
  --play <link>     instead of --app: a free app on Google Play, by its link or package name.
                    The phone installs it from Google Play
  --keep <time>     how long the app stays on the phone after a pass or fail, still running:
                    30m, 6h, 3d, up to 30d (default 15d). Only phones whose owners allow it
                    take such tests
  --no-keep         remove the app right after the test instead
  --kept <test id>  instead of --app: test the copy kept on a phone by that earlier test

Settings (environment):
  ANDROTESTING_KEY     your API key, from the API keys page of the website (required)
  ANDROTESTING_SERVER  the server address (default http://127.0.0.1:8080)

Exit codes:
  0  passed        1  failed: a step failed or the app crashed
  2  did not run to the end: no phone, cancelled, timed out or a problem on our side
  3  wrong command, file or key
`;

export const EXIT = { PASSED: 0, FAILED: 1, NOT_RUN: 2, USAGE: 3 };

class UsageError extends Error {}

export async function main(argv, { env = process.env, out = process.stdout, err = process.stderr, signal } = {}) {
  const say = (s = '') => out.write(`${s}\n`);
  const warn = (s) => err.write(`${s}\n`);
  try {
    const { values: o, positionals: [command, ...rest] } = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: {
        app: { type: 'string' }, script: { type: 'string' }, android: { type: 'string' }, phone: { type: 'string' },
        out: { type: 'string', default: 'test-results' }, junit: { type: 'string' }, timeout: { type: 'string', default: '30m' },
        'no-wait': { type: 'boolean' }, json: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
        keep: { type: 'string' }, kept: { type: 'string' }, 'no-keep': { type: 'boolean' }, play: { type: 'string' },
      },
    });
    if (o.help || !command || command === 'help') { say(HELP); return command || o.help ? 0 : EXIT.USAGE; }
    const key = env.ANDROTESTING_KEY?.trim();
    if (!key) throw new UsageError('Set ANDROTESTING_KEY to an API key. You can make one on the website, under API keys.');
    const server = new Server((env.ANDROTESTING_SERVER ?? 'http://127.0.0.1:8080').replace(/\/+$/, ''), key);

    if (command === 'phones') {
      const phones = await server.call('GET', '/v1/phones');
      if (o.json) return say(JSON.stringify(phones, null, 2)), 0;
      if (!phones.length) say('No phone has joined yet.');
      for (const p of phones) say(`${p.id}  ${p.status.padEnd(5)}  Android ${String(p.android).padEnd(3)} ${p.model}`);
      return 0;
    }
    if (command === 'status' || command === 'cancel') {
      const id = testId(rest[0]);
      const r = await server.call(command === 'cancel' ? 'POST' : 'GET', `/v1/runs/${id}${command === 'cancel' ? '/cancel' : ''}`);
      if (o.json) say(JSON.stringify(r, null, 2)); else report(r, say);
      return exitCode(r);
    }
    if (command === 'kept') {
      const kept = await server.call('GET', '/v1/installs');
      if (o.json) return say(JSON.stringify(kept, null, 2)), 0;
      if (!kept.length) say('No app is kept on a phone.');
      for (const k of kept) {
        const state = k.status === 'kept' ? `kept until ${new Date(k.expires).toISOString().slice(0, 16).replace('T', ' ')} UTC`
          : k.status === 'removing' ? 'being removed' : `removed (${k.removedBy})`;
        say(`${k.id}  ${k.appName}  on ${k.phone.model}  ${state}`);
      }
      return 0;
    }
    if (command === 'uninstall') {
      const k = await server.call('DELETE', `/v1/installs/${testId(rest[0])}`);
      say(`${k.appName} is being removed from ${k.phone.model}.`);
      return 0;
    }
    if (command !== 'run') throw new UsageError(`Unknown command "${command}". Try: androtesting --help`);

    if (o.kept !== undefined && (o.app || o.play || o.keep || o['no-keep'] || o.phone || o.android)) {
      throw new UsageError('--kept runs on the kept copy and its phone: leave out --app, --play, --keep, --no-keep, --phone and --android.');
    }
    if (o.app && o.play) throw new UsageError('give --app or --play, not both.');
    if (o.keep !== undefined && o['no-keep']) throw new UsageError('give --keep or --no-keep, not both.');
    if ((!o.app && !o.play && o.kept === undefined) || !o.script) throw new UsageError('run needs --app <file.apk>, --play <link> or --kept <test id>, and --script <script.txt>.');
    const keepMinutes = o['no-keep'] ? null : keepTime(o.keep ?? KEEP_DEFAULT);
    const android = o.android === undefined ? null : Number(o.android);
    if (android !== null && !Number.isInteger(android)) throw new UsageError('--android takes a version number, for example 12.');
    const limit = duration(o.timeout);
    const script = await readFile(o.script, 'utf8').catch(() => { throw new UsageError(`Can't read the script file ${o.script}.`); });
    let r;
    if (o.kept !== undefined) {
      r = await server.call('POST', '/v1/runs', { install: testId(o.kept), script });
    } else if (o.play) {
      const app = await server.call('POST', '/v1/apps/play', { link: o.play });
      warn(`${app.name}: the phone installs it from Google Play.`);
      r = await server.call('POST', '/v1/runs', { app: app.id, script, phone: o.phone ?? null, android, keepMinutes });
    } else {
      const apk = await readFile(o.app).catch(() => { throw new UsageError(`Can't read the app file ${o.app}.`); });
      warn(`Uploading ${basename(o.app)} (${(apk.length / 1e6).toFixed(1)} MB)…`);
      const app = await server.call('POST', `/v1/apps?name=${encodeURIComponent(basename(o.app))}`, apk);
      r = await server.call('POST', '/v1/runs', { app: app.id, script, phone: o.phone ?? null, android, keepMinutes });
    }
    warn(`Test ${r.id}: ${server.base}/#/run/${r.id}`);
    if (o['no-wait']) return say(r.id), 0;

    // Stopping the tool (Ctrl+C, or a cancelled build) cancels the test, so no phone works for nothing.
    const stop = new AbortController();
    const onSignal = () => stop.abort();
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);
    try {
      r = await waitFor(server, r, Date.now() + limit, warn, AbortSignal.any([stop.signal, ...(signal ? [signal] : [])]));
    } finally {
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    }
    if (r.status !== 'finished') {
      const why = stop.signal.aborted || signal?.aborted ? 'Stopped' : `No result after ${o.timeout}`;
      warn(`${why}: cancelling the test.`);
      // Not tied to the stop signal: the cancel must still go out after Ctrl+C.
      r = await server.call('POST', `/v1/runs/${r.id}/cancel`).catch((e) => { warn(`Could not cancel it: ${e.message}`); return r; });
    }
    await save(server, r, resolve(o.out, r.id), warn);
    if (o.junit) await writeFile(o.junit, junit(r));
    if (o.json) say(JSON.stringify(r, null, 2)); else report(r, say);
    return exitCode(r);
  } catch (e) {
    if (e instanceof UsageError || e.code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION' || e.code === 'ERR_PARSE_ARGS_INVALID_OPTION_VALUE'
      || e.code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL') {
      warn(e.message);
      return EXIT.USAGE;
    }
    warn(e instanceof ServerError ? e.message : `Error: ${e.message}`);
    return e.status === 401 || e.status === 400 || e.status === 404 ? EXIT.USAGE : EXIT.NOT_RUN;
  }
}

class ServerError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

class Server {
  constructor(base, key) { Object.assign(this, { base, key }); }

  async call(method, path, body, { raw = false } = {}) {
    let res;
    try {
      res = await fetch(this.base + path, {
        method, signal: AbortSignal.timeout(10 * 60_000),
        headers: { Authorization: `Bearer ${this.key}`, ...(body && !Buffer.isBuffer(body) && { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : Buffer.isBuffer(body) ? body : JSON.stringify(body),
        redirect: 'error', // never send the key on to another address
      });
    } catch (e) {
      throw new ServerError(0, `Can't reach ${this.base} (${e.cause?.code ?? e.message}).`);
    }
    if (res.ok) return raw ? Buffer.from(await res.arrayBuffer()) : res.json();
    const reason = (await res.json().catch(() => ({}))).error ?? `the server answered ${res.status}`;
    throw new ServerError(res.status, res.status === 401 ? 'The server did not accept the API key.' : `${capital(reason)}.`);
  }
}

async function waitFor(server, run, deadline, warn, stop) {
  let said = '';
  let trouble = 0;
  while (run.status !== 'finished' && Date.now() < deadline && !stop.aborted) {
    await sleep(2000, stop);
    if (stop.aborted) break;
    try {
      run = await server.call('GET', `/v1/runs/${run.id}`);
      trouble = 0;
    } catch (e) {
      // A build server's network can drop for a moment; the test goes on without us.
      if (e.status || ++trouble > 30) throw e;
      continue;
    }
    const now = run.status === 'queued' ? 'Waiting for a free phone…'
      : run.status === 'running' ? `Running on ${run.phone.model}, Android ${run.phone.android}…` : '';
    if (now && now !== said) warn(now);
    said = now;
  }
  return run;
}

async function save(server, run, dir, warn) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'result.json'), JSON.stringify(run, null, 2));
  for (const s of run.steps.filter((step) => step.screenshot)) {
    try {
      await writeFile(join(dir, s.screenshot), await server.call('GET', `/v1/runs/${run.id}/screenshots/${s.screenshot}`, undefined, { raw: true }));
    } catch (e) {
      warn(`Could not save ${s.screenshot}: ${e.message}`);
    }
  }
  run.savedTo = dir;
}

function report(r, say) {
  const width = Math.min(60, Math.max(0, ...r.steps.map((s) => String(s.step).length)));
  for (const s of r.steps) {
    const time = Number.isFinite(s.ms) ? `${(s.ms / 1000).toFixed(1)} s` : '';
    say(`  ${s.ok ? 'pass' : 'FAIL'}  ${String(s.step).padEnd(width)}  ${time}${s.screenshot ? `  ${s.screenshot}` : ''}`);
  }
  if (r.steps.length) say();
  const label = { PASSED: 'PASSED', FAILED: 'FAILED', ERROR: 'COULD NOT RUN', CANCELLED: 'CANCELLED' }[r.outcome] ?? r.status.toUpperCase();
  say(`${label}${r.message ? `: ${r.message}` : ''}`);
  if (r.kept?.status === 'kept') say(`The app stays on ${r.kept.phone.model} until ${new Date(r.kept.expires).toISOString().slice(0, 16).replace('T', ' ')} UTC. Test it again with --kept ${r.kept.id}; remove it with: androtesting uninstall ${r.kept.id}`);
  if (r.savedTo) say(`Saved to ${r.savedTo}`);
}

function exitCode(r) {
  if (r.outcome === 'PASSED') return EXIT.PASSED;
  if (r.outcome === 'FAILED') return EXIT.FAILED;
  return EXIT.NOT_RUN;
}

/** One test case per step, which most build servers can show as a list. */
export function junit(r) {
  const x = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '');
  const name = `AndroTesting ${r.appName}`;
  const cases = r.steps.map((s) => `    <testcase classname="${x(name)}" name="${x(`line ${s.line}: ${s.step}`)}" time="${((s.ms ?? 0) / 1000).toFixed(3)}">${
    s.ok ? '' : `\n      <failure message="${x(firstLine(s.error))}">${x(s.error)}</failure>\n    `}</testcase>`);
  if (r.outcome !== 'PASSED' && r.outcome !== 'FAILED') {
    cases.push(`    <testcase classname="${x(name)}" name="run the test"><error message="${x(r.message)}"/></testcase>`);
  }
  const failures = r.steps.filter((s) => !s.ok).length;
  const errors = r.outcome === 'PASSED' || r.outcome === 'FAILED' ? 0 : 1;
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuite name="${x(name)}" tests="${cases.length}" failures="${failures}" errors="${errors}" time="${((r.testMs ?? 0) / 1000).toFixed(3)}">
${cases.join('\n')}
</testsuite>
`;
}

function testId(id) {
  if (!/^[0-9a-f]{16}$/.test(id ?? '')) throw new UsageError('Give the test id, as printed when the test started.');
  return id;
}

function duration(text) {
  const m = /^(\d+)\s*(s|m|h)?$/.exec(text.trim());
  if (!m || Number(m[1]) <= 0) throw new UsageError(`--timeout takes a time such as 90s, 20m or 2h, not "${text}".`);
  return Number(m[1]) * { s: 1000, m: 60_000, h: 3600_000 }[m[2] ?? 's'];
}

const KEEP_DEFAULT = '15d';

/** --keep: 30m, 6h or 3d, from 1 minute to 30 days. In minutes. */
function keepTime(text) {
  const m = /^(\d+)\s*(m|h|d)$/.exec(text.trim());
  const minutes = m && Number(m[1]) * { m: 1, h: 60, d: 1440 }[m[2]];
  if (!minutes || minutes > 30 * 1440) throw new UsageError(`--keep takes a time such as 30m, 6h or 3d, up to 30d, not "${text}".`);
  return minutes;
}

const capital = (s) => s.charAt(0).toUpperCase() + s.slice(1).replace(/\.$/, '');
const firstLine = (s) => String(s ?? '').split('\n')[0];
const sleep = (ms, signal) => new Promise((done) => {
  const t = setTimeout(done, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); done(); }, { once: true });
});

// Run only when started as a program, not when a test imports this file.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
