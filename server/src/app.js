import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { rename, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { scriptError } from './script.js';
import { randomBytes } from 'node:crypto';
import { BadGoogleToken } from './google.js';
import { checkPassword, cleanEmail, hashPassword, passwordProblem } from './password.js';
import { MIN_CASHOUT, monthOf, monthSpan } from './store.js';

const MAX_APP = 200 * 1024 * 1024;
const MAX_SHOT = 5 * 1024 * 1024;
const MAX_JSON = 1024 * 1024;
const MAX_SHOTS = 201; // one per step the phone allows, plus one
const OUTCOMES = ['PASSED', 'FAILED', 'INTERRUPTED', 'REFUSED', 'ERROR'];

const COOKIE = 'androtesting_session';
const WAITING = 'your account is waiting for approval; you can upload apps and run tests once it is approved';

/** Counts failures per key in a sliding window, to slow down password guessing. Kept in memory only. */
export class Throttle {
  constructor(limit, windowMs, now = Date.now) { Object.assign(this, { limit, windowMs, now, seen: new Map() }); }
  recent(key) {
    const since = this.now() - this.windowMs;
    const times = (this.seen.get(key) ?? []).filter((t) => t > since);
    if (times.length) this.seen.set(key, times); else this.seen.delete(key);
    return times;
  }
  blocked(key) { return this.recent(key).length >= this.limit; }
  add(key) {
    if (this.seen.size > 50_000) for (const k of [...this.seen.keys()].slice(0, 10_000)) this.seen.delete(k);
    this.seen.set(key, [...this.recent(key), this.now()]);
  }
  clear(key) { this.seen.delete(key); }
}

// The website. script.js is the server's own checker, so the page judges scripts by the same rules.
const PAGES = new Map([
  ['/landing.css', ['../public/landing.css', 'text/css']],
  ['/landing.js', ['../public/landing.js', 'text/javascript']],
  ['/app', ['../public/index.html', 'text/html']],
  ['/site.js', ['../public/site.js', 'text/javascript']],
  ['/style.css', ['../public/style.css', 'text/css']],
  ['/script.js', ['./script.js', 'text/javascript']],
  // For search engines and link previews.
  ['/robots.txt', ['../public/robots.txt', 'text/plain']],
  ['/sitemap.xml', ['../public/sitemap.xml', 'application/xml']],
  ['/favicon.svg', ['../public/favicon.svg', 'image/svg+xml']],
  ['/favicon.ico', ['../public/favicon.ico', 'image/x-icon']],
  ['/apple-touch-icon.png', ['../public/apple-touch-icon.png', 'image/png']],
  ['/og.png', ['../public/og.png', 'image/png']],
]);
// The landing page in each language. English is the default; tools/landing-i18n.mjs builds the others.
const LANDINGS = { en: 'landing.html', fr: 'landing.fr.html', de: 'landing.de.html', es: 'landing.es.html', pt: 'landing.pt.html' };

// The first language in the browser's Accept-Language that we have a page for, by preference.
export function pickLanguage(header = '') {
  const wanted = String(header).split(',').map((part, i) => {
    const [tag, ...params] = part.trim().split(';');
    const q = params.map((x) => x.trim()).find((x) => x.startsWith('q='));
    return { lang: tag.trim().toLowerCase().split('-')[0], q: q ? Number(q.slice(2)) || 0 : 1, i };
  }).filter((w) => w.lang && w.q > 0).sort((a, b) => b.q - a.q || a.i - b.i);
  return wanted.map((w) => w.lang).find((l) => Object.hasOwn(LANDINGS, l)) ?? 'en';
}

const PAGE_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com; img-src 'self'; connect-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Cache-Control': 'no-cache',
};

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const fail = (status, message) => { throw new HttpError(status, message); };

/**
 * The HTTP API. `pollMs` is how long a phone's request for work is held open. `google` checks
 * hosts' sign-ins (see google.js); without it nobody new can sign in on a phone.
 * `emulators`: let emulators in too, for testing on a PC.
 */
export function createApp(store, { pollMs = 25_000, sweepMs = 10_000, secureCookies = false, log = console.error, now = Date.now,
  google = null, emulators = false, siteHost = null } = {}) {
  const failedByEmail = new Throttle(10, 15 * 60_000, now);
  const failedByAddress = new Throttle(50, 15 * 60_000, now);
  const signUpsByAddress = new Throttle(5, 3600_000, now);
  const phoneSignInsByAddress = new Throttle(60, 15 * 60_000, now); // many hosts can share one mobile network address
  const nonces = new Map(); // handed to an app about to sign in -> when it stops working
  const waiting = new Map(); // phone id -> wake function

  const wakeAll = () => { for (const wake of [...waiting.values()]) wake(); };

  const developerRoutes = [
    ['GET', /^\/v1\/me$/, ({ who }) => ({ name: who.name, email: who.email ?? null, approved: who.approved, admin: who.admin })],
    ['PUT', /^\/v1\/password$/, changePassword],
    ['GET', /^\/v1\/usage$/, ({ who, url }) => store.developerUsage(who.id, month(url))],
    ['GET', /^\/v1\/keys$/, ({ who }) => store.keys(who.id)],
    ['POST', /^\/v1\/keys$/, newKey],
    ['DELETE', /^\/v1\/keys\/([0-9a-f]{16})$/, ({ who, args }) => (store.removeKey(who.id, args[0]) ? { ok: true } : fail(404, 'no such key'))],
    ['GET', /^\/v1\/phones$/, ({ who }) => store.phones(who.id)],
    ['GET', /^\/v1\/apps$/, ({ who }) => store.apps(who.id)],
    ['POST', /^\/v1\/apps$/, uploadApp],
    ['POST', /^\/v1\/apps\/play$/, addPlayApp],
    ['GET', /^\/v1\/runs$/, ({ who }) => store.runs(who.id)],
    ['POST', /^\/v1\/runs$/, startRun],
    ['GET', /^\/v1\/runs\/([0-9a-f]{16})$/, ({ who, args }) => store.runFor(who.id, args[0]) ?? fail(404, 'no such test')],
    ['POST', /^\/v1\/runs\/([0-9a-f]{16})\/cancel$/, ({ who, args }) => store.cancel(who.id, args[0]) ?? fail(404, 'no such test')],
    ['GET', /^\/v1\/runs\/([0-9a-f]{16})\/screenshots\/(step\d{3}\.jpg)$/, sendShot],
    ['GET', /^\/v1\/installs$/, ({ who }) => store.installs(who.id)],
    ['GET', /^\/v1\/installs\/([0-9a-f]{16})$/, ({ who, args }) => store.install(who.id, args[0]) ?? fail(404, 'no such kept app')],
    ['DELETE', /^\/v1\/installs\/([0-9a-f]{16})$/, removeInstall],
  ];
  // Only for admins signed in on the website: an API key, which may sit on a build server, never opens these.
  const ID = '([0-9a-f]{16})';
  const at = (path) => new RegExp(`^/v1/admin/${path}$`);
  const adminRoutes = [
    ['GET', at('developers'), () => store.adminDevelopers()],
    ['PUT', at(`developers/${ID}/approved`), setApproved],
    ['POST', at(`developers/${ID}/password`), resetPassword],
    ['GET', at(`developers/${ID}/apps`), ({ args }) => (store.developerExists(args[0]) ? store.apps(args[0]) : fail(404, 'no such developer'))],
    ['GET', at('phones'), () => store.adminPhones()],
    ['PUT', at(`phones/${ID}/reservation`), reservePhone],
    ['GET', at(`phones/${ID}`), ({ args }) => adminPhone(args[0])],
    ['PUT', at(`phones/${ID}/label`), setLabel],
    ['POST', at(`phones/${ID}/payouts`), addPayout],
    ['DELETE', at(`payouts/${ID}`), ({ args }) => (store.removePayout(args[0]) ? { ok: true } : fail(404, 'no such payment'))],
    ['GET', at('hosts'), () => store.adminHosts()],
    ['PUT', at(`hosts/${ID}/approved`), setHostApproved],
    ['PUT', at(`hosts/${ID}/private-apps`), setHostPrivateApps],
    ['GET', at('runs'), () => store.adminRuns()],
    ['POST', at('runs'), startRunFor],
    ['GET', at(`runs/${ID}`), ({ args }) => store.adminRun(args[0]) ?? fail(404, 'no such test')],
    ['POST', at(`runs/${ID}/cancel`), ({ args }) => {
      const owner = store.developerOf(args[0]) ?? fail(404, 'no such test');
      store.cancel(owner, args[0]);
      return store.adminRun(args[0]);
    }],
    ['GET', at(`runs/${ID}/screenshots/(step\\d{3}\\.jpg)`), ({ res, args }) => {
      const owner = store.developerOf(args[0]) ?? fail(404, 'no such screenshot');
      return sendShot({ res, who: { id: owner }, args });
    }],
    ['GET', at('usage'), ({ url }) => store.monthReport(month(url))],
  ];
  const phoneRoutes = [
    ['POST', /^\/v1\/phone\/next$/, nextJob],
    ['POST', /^\/v1\/phone\/sync$/, syncPhone],
    ['GET', /^\/v1\/phone\/usage$/, ({ who }) => store.phoneUsage(who.id)],
    ['GET', /^\/v1\/phone\/earnings$/, ({ who }) => store.phoneEarnings(who.id)],
    ['POST', /^\/v1\/phone\/setup-done$/, setupDone],
    ['POST', /^\/v1\/phone\/cashout$/, cashOut],
    ['GET', /^\/v1\/phone\/jobs\/([0-9a-f]{16})\/app$/, sendApp],
    ['POST', /^\/v1\/phone\/jobs\/([0-9a-f]{16})\/alive$/, ({ who, args }) => { hold(who, args[0]); return { ok: true }; }],
    ['PUT', /^\/v1\/phone\/jobs\/([0-9a-f]{16})\/screenshots\/(step\d{3}\.jpg)$/, saveShot],
    ['POST', /^\/v1\/phone\/jobs\/([0-9a-f]{16})\/result$/, saveResult],
  ];

  // --- signing in on the website

  const cookie = (value, seconds) =>
    `${COOKIE}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Strict${secureCookies ? '; Secure' : ''}`;
  const sessionOf = (req) => new RegExp(`(?:^|; )${COOKIE}=([\\w-]+)`).exec(req.headers.cookie ?? '')?.[1];

  const startSession = (res, who) => {
    res.setHeader('Set-Cookie', cookie(store.addSession(who), store.limits.sessionMs / 1000));
  };

  async function signUp({ req, res }) {
    const { email, password } = await readJson(req);
    const address = addressOf(req);
    if (signUpsByAddress.blocked(address)) fail(429, 'too many new accounts from here; try again in an hour');
    const clean = cleanEmail(email);
    if (!clean) fail(400, 'that email address does not look right');
    const problem = passwordProblem(password);
    if (problem) fail(400, problem);
    const id = store.signUp(clean, await hashPassword(password));
    if (!id) fail(409, 'an account with that email exists already; sign in instead');
    signUpsByAddress.add(address);
    startSession(res, id);
    return [201, { ok: true }];
  }

  async function signIn({ req, res }) {
    const { email, password } = await readJson(req);
    const clean = cleanEmail(email) ?? '';
    const address = addressOf(req);
    if (failedByEmail.blocked(clean) || failedByAddress.blocked(address)) fail(429, 'too many wrong passwords; try again in 15 minutes');
    const login = clean ? store.loginOf(clean) : null;
    // An unknown email costs the same time as a wrong password, so the answer doesn't say which.
    if (!(await checkPassword(typeof password === 'string' ? password : '', login?.password))) {
      failedByEmail.add(clean);
      failedByAddress.add(address);
      fail(401, 'wrong email or password');
    }
    failedByEmail.clear(clean);
    startSession(res, login.id);
    return { ok: true };
  }

  async function changePassword({ req, who }) {
    const { current, password } = await readJson(req);
    const stored = store.passwordOf(who.id);
    if (!stored) fail(400, 'this account signs in with an API key only');
    if (failedByEmail.blocked(who.email)) fail(429, 'too many wrong passwords; try again in 15 minutes');
    if (!(await checkPassword(typeof current === 'string' ? current : '', stored))) {
      failedByEmail.add(who.email);
      fail(400, 'your current password is not right');
    }
    const problem = passwordProblem(password);
    if (problem) fail(400, problem);
    store.setPassword(who.id, await hashPassword(password));
    store.endSessions(who.id, sessionOf(req) ?? null); // other browsers must sign in again
    return { ok: true };
  }

  function signOut({ req, res }) {
    const token = sessionOf(req);
    if (token) store.endSession(token);
    res.setHeader('Set-Cookie', cookie('', 0));
    return { ok: true };
  }

  function developer(req) {
    const key = bearer(req);
    if (key) return store.developerByKey(key);
    const session = sessionOf(req);
    return session && store.developerBySession(session);
  }

  // --- developers

  function month(url) {
    const m = url.searchParams.get('month') ?? monthOf(store.now());
    if (!monthSpan(m)) fail(400, 'month must look like 2026-12');
    return m;
  }

  async function newKey({ req, who }) {
    const { name } = await readJson(req);
    if (typeof name !== 'string' || !name.trim() || name.length > 60) fail(400, 'give the key a name of up to 60 characters');
    if (store.keys(who.id).length >= 20) fail(400, 'you have 20 keys already; delete one first');
    return [201, store.addKey(who.id, name.trim())];
  }

  /** An app from Google Play, by its link or package name. The phone that runs the test installs it from Google Play. */
  async function addPlayApp({ req, who }) {
    if (!who.approved) fail(403, WAITING);
    const { link } = await readJson(req);
    const pkg = playPackage(link) ?? fail(400, 'that is not a Google Play app link; it looks like https://play.google.com/store/apps/details?id=com.example.app');
    const [app, isNew] = store.addPlayApp(who.id, pkg);
    return [isNew ? 201 : 200, app];
  }

  async function uploadApp({ req, who, url }) {
    if (!who.approved) fail(403, WAITING);
    const name = (url.searchParams.get('name') ?? 'app.apk').slice(0, 200);
    const id = store.newAppId();
    const part = `${store.appPath(id)}.part`;
    const sha = createHash('sha256');
    let size = 0;
    let head = Buffer.alloc(0);
    let tail = Buffer.alloc(0);
    let manifest = false;
    const inspect = new Transform({
      transform(chunk, _, done) {
        size += chunk.length;
        if (size > MAX_APP) return done(new HttpError(413, 'the app is larger than 200 MB'));
        if (head.length < 4) head = Buffer.concat([head, chunk.subarray(0, 4)]);
        if (!manifest) {
          const seen = Buffer.concat([tail, chunk]);
          manifest = seen.includes('AndroidManifest.xml');
          tail = seen.subarray(-32);
        }
        sha.update(chunk);
        done(null, chunk);
      },
    });
    try {
      await pipeline(unread(req), inspect, createWriteStream(part));
      if (head.subarray(0, 4).toString('latin1') !== 'PK\x03\x04' || !manifest) fail(400, 'that file is not an Android app (APK)');
      const digest = sha.digest('hex');
      // Build servers upload the same app for every test: keep one copy of each.
      const same = store.appByHash(who.id, digest, name);
      if (same) {
        await rm(part, { force: true });
        return [200, same];
      }
      await rename(part, store.appPath(id));
      return [201, store.addApp(id, who.id, name, size, digest)];
    } catch (e) {
      await rm(part, { force: true });
      throw e;
    }
  }

  async function startRun({ req, who }) {
    if (!who.approved) fail(403, WAITING);
    return queueRun(who.id, await readJson(req));
  }

  /** An admin starts a test of a developer's app, on the phone the admin picks, whatever the reservations. */
  async function startRunFor({ req }) {
    const body = await readJson(req);
    if (typeof body.developer !== 'string' || !store.developerExists(body.developer)) fail(404, 'no such developer');
    const [status, run] = queueRun(body.developer, { ...body, install: null }, true);
    return [status, store.adminRun(run.id)];
  }

  function queueRun(owner, body, forced = false) {
    let { app, phone = null, android = null } = body;
    const { script, keepMinutes = null, install = null } = body;
    let keepMs = 0;
    if (install !== null) {
      // A follow-up test: the app is already on a phone, so it runs there, on that copy.
      if (keepMinutes !== null) fail(400, 'a kept app keeps its own time; leave out keepMinutes');
      const kept = typeof install === 'string' && store.install(owner, install);
      if (!kept) fail(404, 'no such kept app');
      if (kept.status !== 'kept') fail(409, 'that app is no longer kept on its phone');
      app = kept.app;
      phone = kept.phone.id;
      android = null;
    } else if (keepMinutes !== null) {
      const max = store.limits.keepMaxMs / 60_000;
      if (!Number.isInteger(keepMinutes) || keepMinutes < 1 || keepMinutes > max) fail(400, `keepMinutes must be a whole number from 1 to ${max} (30 days)`);
      keepMs = keepMinutes * 60_000;
    }
    const found = typeof app === 'string' && store.app(owner, app);
    if (!found) fail(404, 'no such app; upload it first');
    const play = install === null && !!found.play;
    if (typeof script !== 'string') fail(400, 'the script is missing');
    const problem = scriptError(script);
    if (problem) fail(400, problem);
    if (phone !== null && typeof phone !== 'string') fail(400, 'phone must be a phone id');
    if (android !== null && !Number.isInteger(android)) fail(400, 'android must be a version number such as 12');
    if (!store.phoneExists(phone, android, owner, forced)) fail(400, 'no phone like that has joined');
    if (play && !store.phoneExists(phone, android, owner, forced, 'play')) fail(400, 'no phone like that installs apps from Google Play yet');
    if (install === null && !play && !store.phoneExists(phone, android, owner, forced, 'apk')) {
      fail(400, 'no phone like that takes uploaded apps: those phones test only apps from Google Play. Test it from its Google Play link instead');
    }
    if (keepMs) {
      if (!store.keepingPhoneExists(phone, android, owner, forced, play ? 'play' : 'apk')) fail(400, play
        ? 'no phone like that both installs apps from Google Play and lets apps stay after a test' : 'no phone like that lets apps stay after a test');
      if (store.keptCount(owner) >= store.limits.keptPerDeveloper) fail(429, `${store.limits.keptPerDeveloper} apps are kept on phones already; uninstall one first`);
    }
    if (store.queuedCount(owner) >= store.limits.queuedPerDeveloper) fail(429, 'too many tests are waiting already');
    const run = store.addRun(owner, app, script, phone, android, { keepMs, install, forced });
    wakeAll();
    return [201, run];
  }

  async function setApproved({ req, args }) {
    const { approved } = await readJson(req);
    if (typeof approved !== 'boolean') fail(400, 'approved must be true or false');
    if (!store.setApproved(args[0], approved)) fail(404, 'no such developer');
    return { ok: true };
  }

  async function setHostApproved({ req, args }) {
    const { approved } = await readJson(req);
    if (typeof approved !== 'boolean') fail(400, 'approved must be true or false');
    if (!store.setHostApproved(args[0], approved)) fail(404, 'no such host');
    wakeAll(); // their phones may now take tests
    return { ok: true };
  }

  /** New hosts get only apps from Google Play. An admin may let a host's phones take uploaded apps too. */
  async function setHostPrivateApps({ req, args }) {
    const { allowed } = await readJson(req);
    if (typeof allowed !== 'boolean') fail(400, 'allowed must be true or false');
    if (!store.setHostPrivateApps(args[0], allowed)) fail(404, 'no such host');
    wakeAll(); // their phones may now take uploaded apps
    return { ok: true };
  }

  /** Until the server can send email: the admin passes this on, and the developer changes it. */
  async function resetPassword({ args }) {
    if (!store.developerExists(args[0])) fail(404, 'no such developer');
    if (!store.passwordOf(args[0])) fail(400, 'this account signs in with an API key only');
    const password = randomBytes(12).toString('base64url');
    store.setPassword(args[0], await hashPassword(password));
    store.endSessions(args[0]);
    return { password };
  }

  function adminPhone(id) {
    const phone = store.adminPhones().find((p) => p.id === id) ?? fail(404, 'no such phone');
    return { ...phone, months: store.phoneMonths(id), payouts: store.payouts(id) };
  }

  async function setLabel({ req, args }) {
    const { label } = await readJson(req);
    if (typeof label !== 'string' || label.length > 500) fail(400, 'the note must be text of up to 500 characters');
    if (!store.setLabel(args[0], label.trim())) fail(404, 'no such phone');
    return { ok: true };
  }

  /** A payment made to a phone's host, recorded by hand. `amount` is text such as "12.50". */
  async function addPayout({ req, args }) {
    const { amount, currency, month: forMonth = null, paid = null, note = '' } = await readJson(req);
    const cents = typeof amount === 'string' && /^\d{1,9}([.,]\d{1,2})?$/.test(amount.trim())
      ? Math.round(Number(amount.trim().replace(',', '.')) * 100) : NaN;
    if (!(cents > 0)) fail(400, 'the amount must be a number above 0, such as 12.50');
    if (typeof currency !== 'string' || !/^[A-Za-z]{3}$/.test(currency)) fail(400, 'the currency must be a 3-letter code such as USD or XOF');
    if (forMonth !== null && !monthSpan(forMonth)) fail(400, 'month must look like 2026-12');
    if (paid !== null && (!Number.isInteger(paid) || paid < 0)) fail(400, 'paid must be a time in ms');
    if (typeof note !== 'string' || note.length > 500) fail(400, 'the note must be text of up to 500 characters');
    if (!store.adminPhones().some((p) => p.id === args[0])) fail(404, 'no such phone');
    return [201, store.addPayout(args[0], { amount: cents, currency: currency.toUpperCase(), month: forMonth, paid: paid ?? store.now(), note: note.trim() })];
  }

  async function reservePhone({ req, args }) {
    const { developer = null } = await readJson(req);
    if (developer !== null && typeof developer !== 'string') fail(400, 'developer must be a developer id or null');
    if (!store.reserve(args[0], developer)) fail(404, 'no such phone or developer');
    wakeAll(); // tests the phone may now take
    return { ok: true };
  }

  function removeInstall({ who, args }) {
    const kept = store.askRemoval(who.id, args[0]) ?? fail(404, 'no such kept app');
    wakeAll(); // the phone checks in at once and removes it
    return kept;
  }

  async function sendShot({ res, who, args }) {
    const attempt = store.finishedAttempt(who.id, args[0]);
    const path = attempt && join(store.shotsDir(attempt), args[1]);
    if (!path || !existsSync(path)) fail(404, 'no such screenshot');
    await sendFile(res, path, 'image/jpeg');
  }

  // --- phones

  /** What the app needs to open Google's sign-in. The nonce ties Google's answer to this one attempt. */
  function startPhoneSignIn({ req }) {
    if (!google) fail(503, 'signing in is not open yet');
    const address = addressOf(req);
    if (phoneSignInsByAddress.blocked(address)) fail(429, 'too many sign-ins from here; try again in 15 minutes');
    phoneSignInsByAddress.add(address);
    for (const [n, end] of nonces) { // oldest first
      if (end > now() && nonces.size < 10_000) break;
      nonces.delete(n);
    }
    const nonce = randomBytes(24).toString('base64url');
    nonces.set(nonce, now() + 10 * 60_000);
    return { clientId: google.clientId, nonce };
  }

  async function signInPhone({ req }) {
    if (!google) fail(503, 'signing in is not open yet');
    const { idToken, nonce, model, android, device, emulator = false } = await readJson(req);
    if (typeof idToken !== 'string' || typeof nonce !== 'string') fail(400, 'idToken and nonce are needed');
    if (typeof model !== 'string' || !model.trim() || model.length > 100) fail(400, 'model is needed');
    if (!Number.isInteger(android) || android < 8 || android > 99) fail(400, 'android must be a version number such as 12');
    if (typeof device !== 'string' || !/^[0-9a-f]{64}$/.test(device)) fail(400, 'device must be a SHA-256 hash');
    if (emulator && !emulators) fail(403, 'only real phones can host tests');
    const fresh = (nonces.get(nonce) ?? 0) > now();
    nonces.delete(nonce); // works once
    if (!fresh) fail(403, 'that sign-in took too long; try again');
    let who;
    try {
      who = await google.verify(idToken, nonce);
    } catch (e) {
      if (e instanceof BadGoogleToken) fail(403, 'Google did not confirm that sign-in; try again');
      log('google sign-in', e);
      fail(503, 'Google can’t be reached right now; try again in a minute');
    }
    const phone = store.signInPhone(who, { model: model.trim(), android, device, current: bearer(req) ?? null });
    return phone ? [201, phone] : fail(400, 'this account has too many phones already');
  }

  /** Held open until there is a test for this phone. 204 means: nothing yet, ask again. */
  async function nextJob({ res, who }) {
    waiting.get(who.id)?.(true); // an older request from the same phone is dead by now
    const end = Date.now() + pollMs;
    store.seen(who.id);
    for (;;) {
      if (res.destroyed) return;
      const job = store.claim(who);
      if (job) return job;
      const left = end - Date.now();
      if (left <= 0) return [204];
      const replaced = await new Promise((resolve) => {
        const finish = (value) => {
          clearTimeout(timer);
          res.off('close', finish);
          if (waiting.get(who.id) === wake) waiting.delete(who.id);
          resolve(value === true);
        };
        const wake = (value) => finish(value);
        const timer = setTimeout(finish, left);
        res.on('close', finish);
        waiting.set(who.id, wake);
      });
      if (replaced) return [204];
    }
  }

  /** A phone checking in between tests: what it removed, whether its host lets apps stay, and what it should keep. */
  async function syncPhone({ req, who }) {
    const { allowKeep = false, removed = [], play, playOnly } = await readJson(req);
    if (!Array.isArray(removed) || removed.length > 100) fail(400, 'removed must be a list');
    for (const r of removed) {
      if (r && typeof r.id === 'string') store.removedFromPhone(who, r.id, r.byHost === true);
    }
    // Phones from before Google Play support don't say; they keep what they had (never).
    // Older apps don't say whether they are the Google Play version: they are not.
    const installs = store.syncPhone(who, allowKeep === true, play === undefined ? who.plays === 1 : play === true, playOnly === true);
    return { installs, approved: store.approvedPhone(who.id) };
  }

  /** Every setup step is done. The app says so, and may say it again: the bonus is given once. */
  async function setupDone({ req, who }) {
    const { terms } = await readJson(req);
    if (!Number.isInteger(terms) || terms < 1) fail(400, 'the terms must be accepted first');
    return store.setupDone(who.id, terms);
  }

  function cashOut({ who }) {
    if (!store.approvedPhone(who.id)) fail(403, 'your account is waiting for approval');
    if (!store.askCashout(who.id)) fail(400, `the minimum cash-out is $${MIN_CASHOUT / 100}`);
    return { ok: true };
  }

  function hold(who, attempt) {
    const a = store.held(who, attempt) ?? fail(409, 'this test is no longer yours; stop it');
    store.seen(who.id);
    store.keepAlive(a.id);
    return a;
  }

  async function sendApp({ res, who, args }) {
    const path = store.appPath(hold(who, args[0]).app);
    if (!existsSync(path)) fail(404, 'this app comes from Google Play: install it from there');
    await sendFile(res, path, 'application/vnd.android.package-archive');
  }

  async function saveShot({ req, who, args }) {
    const a = hold(who, args[0]);
    if (Number(args[1].slice(4, 7)) > MAX_SHOTS) fail(400, 'too many screenshots');
    const jpeg = await readBody(req, MAX_SHOT);
    if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8) fail(400, 'not a JPEG');
    hold(who, args[0]); // it may have been cancelled while this was arriving
    mkdirSync(store.shotsDir(a.id), { recursive: true });
    await writeFile(join(store.shotsDir(a.id), args[1]), jpeg);
    return { ok: true };
  }

  async function saveResult({ req, who, args }) {
    const r = await readJson(req);
    if (!OUTCOMES.includes(r.outcome) || typeof r.message !== 'string' || !Array.isArray(r.steps)) fail(400, 'not a test result');
    const report = {
      outcome: r.outcome,
      message: r.message.slice(0, 10_000),
      package: typeof r.package === 'string' ? r.package.slice(0, 255) : null,
      durationMs: Number.isInteger(r.durationMs) && r.durationMs >= 0 ? r.durationMs : 0,
      steps: r.steps,
      kept: r.kept === true,
    };
    if (!store.report(who, args[0], report)) fail(409, 'this test is no longer yours');
    store.seen(who.id);
    wakeAll(); // an interrupted test is back in the queue
    return { ok: true };
  }

  // --- plumbing

  async function route(req, res) {
    const url = new URL(req.url, 'http://localhost');
    const forPhone = url.pathname.startsWith('/v1/phone/');
    const page = req.method === 'GET' && PAGES.get(url.pathname);
    // The host app, for phone owners to download. Put it in the data folder as downloads/AndroTesting.apk.
    if (req.method === 'GET' && url.pathname === '/download/AndroTesting.apk') {
      const apk = join(store.dir, 'downloads', 'AndroTesting.apk');
      if (!existsSync(apk)) fail(404, 'the app is not available for download yet');
      res.setHeader('Content-Disposition', 'attachment; filename="AndroTesting.apk"');
      return sendFile(res, apk, 'application/vnd.android.package-archive', 'public, max-age=300');
    }
    // The landing pages live at one address: opened at another (the old domain), they move there for good.
    // The API, the app download and /app keep answering everywhere, since installed host apps use the old one.
    const forSearch = url.pathname === '/' || Object.hasOwn(LANDINGS, url.pathname.slice(1)) || url.pathname === '/robots.txt' || url.pathname === '/sitemap.xml';
    if (siteHost && forSearch && (req.method === 'GET' || req.method === 'HEAD') && (req.headers.host ?? '').toLowerCase().replace(/:\d+$/, '') !== siteHost) {
      res.writeHead(301, { Location: `https://${siteHost}${url.pathname}${url.search}` });
      return res.end();
    }
    const landing = req.method === 'GET' && (url.pathname === '/' ? pickLanguage(req.headers['accept-language']) : url.pathname.slice(1));
    if (landing && Object.hasOwn(LANDINGS, landing)) {
      res.writeHead(200, { ...PAGE_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Language': landing,
        ...(url.pathname === '/' && { Vary: 'Accept-Language' }) });
      return res.end(readFileSync(new URL(`../public/${LANDINGS[landing]}`, import.meta.url)));
    }
    if (page) {
      const text = /^text\/|xml|javascript/.test(page[1]);
      res.writeHead(200, { ...PAGE_HEADERS, 'Content-Type': text ? `${page[1]}; charset=utf-8` : page[1] });
      return res.end(readFileSync(new URL(page[0], import.meta.url)));
    }
    // A browser sends the cookie along whoever wrote the page. Only our own pages can add this
    // header, so no other site can act as a signed-in developer.
    // Every API address starts with /v1/: anything else is a page that does not exist.
    if (!url.pathname.startsWith('/v1/')) fail(404, 'there is no page at this address');
    const byCookie = !forPhone && !bearer(req);
    if (byCookie && req.method !== 'GET' && req.headers['x-androtesting'] !== '1') fail(401, 'a valid API key is needed');
    if (url.pathname === '/v1/signup' && req.method === 'POST') return signUp({ req, res });
    if (url.pathname === '/v1/session' && req.method === 'POST') return signIn({ req, res });
    if (url.pathname === '/v1/session' && req.method === 'DELETE') return signOut({ req, res });
    if (req.method === 'POST' && url.pathname === '/v1/phone/signin/start') return startPhoneSignIn({ req });
    if (req.method === 'POST' && url.pathname === '/v1/phone/signin') return signInPhone({ req });
    const who = forPhone ? bearer(req) && store.phoneByToken(bearer(req)) : developer(req);
    if (!who) fail(401, forPhone ? 'unknown phone' : 'a valid API key is needed');
    let pathKnown = false;
    const forAdmin = !forPhone && url.pathname.startsWith('/v1/admin/');
    if (forAdmin && (!who.admin || who.byKey)) fail(403, 'only admins, signed in on the website, can do that');
    for (const [method, pattern, handler] of forPhone ? phoneRoutes : forAdmin ? adminRoutes : developerRoutes) {
      const match = pattern.exec(url.pathname);
      if (!match) continue;
      pathKnown = true;
      if (method === req.method) return handler({ req, res, url, who, args: match.slice(1) });
    }
    fail(pathKnown ? 405 : 404, pathKnown ? 'wrong method' : 'not found');
  }

  const server = createServer({ requestTimeout: 15 * 60_000 }, async (req, res) => {
    try {
      const result = await route(req, res);
      if (res.headersSent || res.destroyed) return;
      const [status, body] = Array.isArray(result) && typeof result[0] === 'number' ? result : [200, result];
      sendJson(res, status, body);
    } catch (e) {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500 && !req.destroyed) log(`${req.method} ${req.url.split('?')[0]}`, e);
      if (res.headersSent || res.destroyed) return res.destroy();
      if (!req.complete) {
        // Skip the rest of a refused upload, briefly: hanging up now would lose the reply.
        req.resume();
        const hangUp = setTimeout(() => req.destroy(), 10_000);
        req.once('close', () => clearTimeout(hangUp));
      }
      sendJson(res, status, { error: status === 500 ? 'the server had a problem' : e.message });
    }
  });

  const sweeper = setInterval(() => {
    try {
      if (store.sweep()) wakeAll();
    } catch (e) { log('sweep', e); }
  }, sweepMs);
  sweeper.unref();
  server.on('close', () => clearInterval(sweeper));
  return server;
}

/**
 * Where a request came from. Behind Caddy on the same machine the socket is local, and Caddy
 * puts the real address last in X-Forwarded-For; from anywhere else that header is not trusted.
 */
function addressOf(req) {
  const socket = req.socket.remoteAddress ?? '';
  const local = socket === '127.0.0.1' || socket === '::1' || socket === '::ffff:127.0.0.1';
  const forwarded = local && req.headers['x-forwarded-for']?.split(',').pop().trim();
  return forwarded || socket;
}

/** The package name in a Google Play link (web or market://), or a bare package name. Null if none. */
export function playPackage(link) {
  if (typeof link !== 'string' || link.length > 500) return null;
  const text = link.trim();
  let pkg = text;
  if (/^(https?|market):/i.test(text)) {
    let url;
    try { url = new URL(text); } catch { return null; }
    const web = /^https?:$/i.test(url.protocol) && /^play\.google\.com$/i.test(url.hostname) && url.pathname.replace(/\/+$/, '') === '/store/apps/details';
    const market = url.protocol === 'market:';
    if (!web && !market) return null;
    pkg = url.searchParams.get('id') ?? '';
  }
  return /^[a-zA-Z][\w]*(\.[a-zA-Z][\w]*)+$/.test(pkg) && pkg.length <= 255 ? pkg : null;
}

const bearer = (req) => /^Bearer (\S+)$/.exec(req.headers.authorization ?? '')?.[1];

function sendJson(res, status, body) {
  if (status === 204) return res.writeHead(204).end();
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function sendFile(res, path, type, cache = 'private, no-store') {
  const { size } = await stat(path);
  res.writeHead(200, { 'Content-Type': type, 'Content-Length': size, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': cache });
  await pipeline(createReadStream(path), res);
}

async function readBody(req, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of unread(req)) {
    size += chunk.length;
    if (size > limit) fail(413, 'too large');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJson(req) {
  const text = (await readBody(req, MAX_JSON)).toString('utf8');
  let value;
  try { value = JSON.parse(text); } catch { fail(400, 'the request is not valid JSON'); }
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail(400, 'a JSON object is expected');
  return value;
}

/** Reads a request so that stopping early leaves the connection open for the error reply. */
const unread = (req) => req.iterator({ destroyOnReturn: false });
