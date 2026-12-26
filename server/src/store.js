import { DatabaseSync } from 'node:sqlite';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';

export const LIMITS = {
  leaseMs: 90_000, // a phone silent for this long has lost its test
  attemptMs: 15 * 60_000, // the phone stops a test itself at 10 minutes
  attempts: 5, // tries before giving up on a test that keeps being cut off
  queueMs: 24 * 3600_000, // how long a test waits for a phone
  onlineMs: 60_000, // a phone that polled this recently counts as online
  queuedPerDeveloper: 100,
  sessionMs: 30 * 24 * 3600_000, // how long the website keeps someone signed in
  keepMaxMs: 30 * 24 * 3600_000, // the longest an app may stay on a phone after its test
  keptPerPhone: 5, // apps from developers a phone holds at once, to spare the host's storage
  keptPerDeveloper: 20,
  phonesPerHost: 20,
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS developers (id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL,
  email TEXT, password TEXT, approved INTEGER NOT NULL DEFAULT 1, admin INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS api_keys (id TEXT PRIMARY KEY, developer TEXT NOT NULL REFERENCES developers(id), name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, last_used INTEGER);
CREATE INDEX IF NOT EXISTS api_keys_developer ON api_keys(developer);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, developer TEXT NOT NULL REFERENCES developers(id), expires INTEGER NOT NULL);
-- Phone owners, signed in with Google in the host app. \`google\` is Google's own id for the account:
-- unlike the email it never changes. Until an admin approves a host, their phones get no tests.
CREATE TABLE IF NOT EXISTS hosts (id TEXT PRIMARY KEY, google TEXT NOT NULL UNIQUE, email TEXT NOT NULL, name TEXT NOT NULL,
  approved INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS phones (id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, model TEXT NOT NULL, android INTEGER NOT NULL,
  last_seen INTEGER NOT NULL, created INTEGER NOT NULL, allows_keep INTEGER NOT NULL DEFAULT 0, plays INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS apps (id TEXT PRIMARY KEY, developer TEXT NOT NULL REFERENCES developers(id), name TEXT NOT NULL,
  size INTEGER NOT NULL, sha256 TEXT NOT NULL, created INTEGER NOT NULL, play TEXT);
-- An app with \`play\` set is a Google Play package: the phone installs it from Google Play, and there is no file.
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, developer TEXT NOT NULL REFERENCES developers(id), app TEXT NOT NULL REFERENCES apps(id),
  script TEXT NOT NULL, want_phone TEXT, want_android INTEGER, status TEXT NOT NULL, outcome TEXT, message TEXT,
  attempt TEXT, created INTEGER NOT NULL, finished INTEGER, keep_ms INTEGER NOT NULL DEFAULT 0, install TEXT,
  forced INTEGER NOT NULL DEFAULT 0);
CREATE INDEX IF NOT EXISTS runs_queue ON runs(status, created);
CREATE INDEX IF NOT EXISTS runs_developer ON runs(developer, created);
CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id), phone TEXT NOT NULL REFERENCES phones(id),
  started INTEGER NOT NULL, lease INTEGER NOT NULL, ended INTEGER, outcome TEXT, message TEXT, test_ms INTEGER, report TEXT);
CREATE INDEX IF NOT EXISTS attempts_run ON attempts(run);
CREATE INDEX IF NOT EXISTS attempts_open ON attempts(ended, phone);
CREATE TABLE IF NOT EXISTS usage (attempt TEXT PRIMARY KEY REFERENCES attempts(id), developer TEXT NOT NULL REFERENCES developers(id),
  phone TEXT NOT NULL REFERENCES phones(id), run TEXT NOT NULL REFERENCES runs(id), ms INTEGER NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS usage_developer ON usage(developer, at);
CREATE INDEX IF NOT EXISTS usage_phone ON usage(phone, at);
-- An app left on a phone after its test, so it can keep running and later tests can use it again.
-- Its id is the id of the run that installed it. It is gone once \`removed\` is set; before that,
-- asking for removal or reaching \`expires\` tells the phone to remove it.
CREATE TABLE IF NOT EXISTS installs (id TEXT PRIMARY KEY, developer TEXT NOT NULL REFERENCES developers(id),
  app TEXT NOT NULL REFERENCES apps(id), phone TEXT NOT NULL REFERENCES phones(id), package TEXT NOT NULL,
  created INTEGER NOT NULL, expires INTEGER NOT NULL, remove_asked INTEGER, removed INTEGER, removed_by TEXT);
CREATE INDEX IF NOT EXISTS installs_phone ON installs(phone, removed);
CREATE INDEX IF NOT EXISTS installs_developer ON installs(developer, created);
-- A phone an admin set aside for one developer: only that developer's tests go to it, and that
-- developer's tests go only to the phones set aside for them.
CREATE TABLE IF NOT EXISTS reservations (phone TEXT PRIMARY KEY REFERENCES phones(id), developer TEXT NOT NULL REFERENCES developers(id),
  created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS reservations_developer ON reservations(developer);
-- Money an admin paid a phone's host, entered by hand. Amounts are in hundredths of the currency.
-- \`month\` is the month of work it pays for; \`note\` is shown to the host.
CREATE TABLE IF NOT EXISTS payouts (id TEXT PRIMARY KEY, phone TEXT NOT NULL REFERENCES phones(id), amount INTEGER NOT NULL,
  currency TEXT NOT NULL, month TEXT, paid INTEGER NOT NULL, note TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS payouts_phone ON payouts(phone, paid);
-- Money added to a host's balance, in hundredths of a US dollar: for now only the setup bonus,
-- once per host and once per phone.
CREATE TABLE IF NOT EXISTS credits (id TEXT PRIMARY KEY, phone TEXT NOT NULL REFERENCES phones(id), kind TEXT NOT NULL,
  amount INTEGER NOT NULL, created INTEGER NOT NULL, UNIQUE (phone, kind));
`;

/**
 * The testing time that counts: what developers pay for and hosts are paid for. Only tests that
 * ran to an answer (or that the developer stopped) count; a phone that locked, vanished or
 * refused earns nothing, and the developer pays nothing for it. The time is the phone's own
 * measurement, but never more than the server saw, so a phone cannot claim extra. It is
 * rounded up to whole seconds. Entries are only ever added, never changed.
 */
const RECORD_USAGE = `
  INSERT OR IGNORE INTO usage
  SELECT a.id, r.developer, a.phone, a.run,
    (min(CASE WHEN a.outcome = 'CANCELLED' THEN a.ended - a.started ELSE coalesce(a.test_ms, 0) END, a.ended - a.started, ?2) + 999) / 1000 * 1000,
    a.ended
  FROM attempts a JOIN runs r ON r.id = a.run
  WHERE a.ended IS NOT NULL AND a.outcome IN ('PASSED', 'FAILED', 'CANCELLED') AND (?1 IS NULL OR a.id = ?1)`;

/** Hosts' money, in hundredths of a US dollar. */
export const SETUP_BONUS = 100;
export const MIN_CASHOUT = 500;

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** The first and last moment of a month, in UTC: '2026-12' -> [Dec 1 00:00, Jan 1 00:00). */
export function monthSpan(month) {
  const [, y, m] = MONTH.exec(month) ?? [];
  if (!y) return null;
  return [Date.UTC(Number(y), Number(m) - 1, 1), Date.UTC(Number(y), Number(m), 1)];
}
export const monthOf = (t) => new Date(t).toISOString().slice(0, 7);

/**
 * True when developer ?3 may use phone p under the reservations: the phone is not set aside for
 * someone else, and if the developer has phones set aside, it is one of them.
 */
const USABLE = `NOT EXISTS (SELECT 1 FROM reservations x WHERE x.phone = p.id AND x.developer <> ?3)
  AND (NOT EXISTS (SELECT 1 FROM reservations y WHERE y.developer = ?3)
    OR EXISTS (SELECT 1 FROM reservations z WHERE z.developer = ?3 AND z.phone = p.id))`;

/** True when phone p may be given tests: its host is approved. Phones from before Google sign-in have no host. */
const OPEN = '(p.host IS NULL OR EXISTS (SELECT 1 FROM hosts o WHERE o.id = p.host AND o.approved = 1))';
/**
 * True when phone p may be given apps that developers uploaded, not only apps from Google Play: it
 * runs the website version of the host app, and its host was allowed private apps by an admin.
 * New hosts are not. Phones from before Google sign-in have no host, and keep taking them.
 */
const UPLOADS = '(p.play_only = 0 AND (p.host IS NULL OR EXISTS (SELECT 1 FROM hosts u WHERE u.id = p.host AND u.private_apps = 1)))';

/** Phone ?1 and every other phone of its host: they share one balance. */
const FAMILY = 'phone IN (SELECT id FROM phones WHERE id = ?1 OR host = (SELECT host FROM phones WHERE id = ?1))';

const APP = 'id, name, size, sha256, created, play';

const hash = (s) => createHash('sha256').update(s).digest('hex');
const secret = (prefix) => `${prefix}_${randomBytes(24).toString('base64url')}`;
const newId = () => randomBytes(8).toString('hex');

/**
 * Everything the server remembers, and the rules for who runs what.
 * All methods are synchronous, so two phones can never be handed the same test.
 */
export class Store {
  constructor(dir, { now = Date.now, limits = {}, file = join(dir, 'androtesting.db') } = {}) {
    this.dir = dir;
    this.now = now;
    this.limits = { ...LIMITS, ...limits };
    mkdirSync(join(dir, 'apps'), { recursive: true });
    mkdirSync(join(dir, 'shots'), { recursive: true });
    this.db = new DatabaseSync(file); // ':memory:' for tests
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.upgrade();
    this.db.exec(SCHEMA);
    this.addLogins();
    this.run(RECORD_USAGE, null, this.limits.attemptMs); // tests that ended before usage was recorded
  }

  /** Brings a database from an older version of this server up to date. */
  upgrade() {
    const columns = this.all("SELECT name FROM pragma_table_info('developers')").map((c) => c.name);
    if (!columns.includes('key_hash')) return;
    // Developers had one key each; now they can have several, kept in a table of their own.
    // Foreign keys must be off while the table is rebuilt, and that cannot change inside a transaction.
    this.db.exec('PRAGMA foreign_keys = OFF');
    try {
      this.atomically(() => this.db.exec(`
        CREATE TABLE api_keys (id TEXT PRIMARY KEY, developer TEXT NOT NULL REFERENCES developers(id), name TEXT NOT NULL,
          key_hash TEXT NOT NULL UNIQUE, created INTEGER NOT NULL, last_used INTEGER);
        INSERT INTO api_keys SELECT lower(hex(randomblob(8))), id, 'First key', key_hash, created, NULL FROM developers;
        CREATE TABLE developers_new (id TEXT PRIMARY KEY, name TEXT NOT NULL, created INTEGER NOT NULL);
        INSERT INTO developers_new SELECT id, name, created FROM developers;
        DROP TABLE developers;
        ALTER TABLE developers_new RENAME TO developers;
      `));
    } finally {
      this.db.exec('PRAGMA foreign_keys = ON');
    }
  }

  /** Email and password sign-in came after the first accounts. Those accounts keep working, approved. */
  addLogins() {
    const columns = this.all("SELECT name FROM pragma_table_info('developers')").map((c) => c.name);
    if (!columns.includes('email')) this.db.exec('ALTER TABLE developers ADD COLUMN email TEXT');
    if (!columns.includes('password')) this.db.exec('ALTER TABLE developers ADD COLUMN password TEXT');
    if (!columns.includes('approved')) this.db.exec('ALTER TABLE developers ADD COLUMN approved INTEGER NOT NULL DEFAULT 1');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS developers_email ON developers(email)');
    this.addColumn('phones', 'allows_keep', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('runs', 'keep_ms', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('runs', 'install', 'TEXT');
    this.addColumn('developers', 'admin', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('runs', 'forced', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('apps', 'play', 'TEXT');
    this.addColumn('phones', 'plays', 'INTEGER NOT NULL DEFAULT 0');
    // The Google Play version of the host app: it tests only apps from Google Play.
    this.addColumn('phones', 'play_only', 'INTEGER NOT NULL DEFAULT 0');
    // Hosts get only apps from Google Play until an admin allows them private apps too.
    this.addColumn('hosts', 'private_apps', 'INTEGER NOT NULL DEFAULT 0');
    this.addColumn('phones', 'label', "TEXT NOT NULL DEFAULT ''"); // the admin's own note: whose phone, how to pay them
    this.addColumn('phones', 'terms', 'INTEGER'); // the version of the terms the host accepted, and when
    this.addColumn('phones', 'terms_at', 'INTEGER');
    this.addColumn('phones', 'cashout_asked', 'INTEGER'); // set until an admin pays the balance out
    this.addColumn('phones', 'host', 'TEXT REFERENCES hosts(id)');
    this.addColumn('phones', 'device', 'TEXT'); // a hash that stays the same when the app is reinstalled
    this.db.exec('CREATE INDEX IF NOT EXISTS phones_host ON phones(host); CREATE INDEX IF NOT EXISTS phones_device ON phones(device)');
  }

  addColumn(table, column, type) {
    const columns = this.all(`SELECT name FROM pragma_table_info('${table}')`).map((c) => c.name);
    if (!columns.includes(column)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }

  close() { this.db.close(); }
  get(sql, ...args) { return this.db.prepare(sql).get(...args); }
  all(sql, ...args) { return this.db.prepare(sql).all(...args); }
  run(sql, ...args) { return this.db.prepare(sql).run(...args); }

  atomically(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  appPath(id) { return join(this.dir, 'apps', `${id}.apk`); }
  shotsDir(attempt) { return join(this.dir, 'shots', attempt); }

  // --- who is calling. Only hashes are stored, so a leaked database holds no usable key.

  addDeveloper(name) {
    const id = newId();
    this.run('INSERT INTO developers (id, name, created) VALUES (?,?,?)', id, name, this.now());
    return { id, key: this.addKey(id, 'First key').key };
  }

  // --- email and password. `password` is always a hash from password.js, never the password itself.

  /** A new account, waiting for approval before it can run tests. Null if the email is taken. */
  signUp(email, password) {
    const id = newId();
    try {
      this.run('INSERT INTO developers (id, name, created, email, password, approved) VALUES (?,?,?,?,?,0)',
        id, email.split('@')[0].slice(0, 60), this.now(), email, password);
    } catch (e) {
      if (/UNIQUE/.test(e.message)) return null;
      throw e;
    }
    return id;
  }

  loginOf(email) { return this.get('SELECT id, password FROM developers WHERE email = ?', email) ?? null; }
  passwordOf(developer) { return this.get('SELECT password FROM developers WHERE id = ?', developer)?.password ?? null; }
  setPassword(developer, password) { this.run('UPDATE developers SET password = ? WHERE id = ?', password, developer); }

  /** Lets an account run tests. Returns false if no account has that email. */
  approve(email) { return this.run('UPDATE developers SET approved = 1 WHERE email = ?', email).changes > 0; }
  /** Approves, or suspends: a suspended account can sign in but not upload or start tests. */
  setApproved(developer, approved) { return this.run('UPDATE developers SET approved = ? WHERE id = ?', approved ? 1 : 0, developer).changes > 0; }
  makeAdmin(email, admin = true) { return this.run('UPDATE developers SET admin = ? WHERE email = ?', admin ? 1 : 0, email).changes > 0; }

  developers() {
    return this.all('SELECT id, name, email, approved, created FROM developers ORDER BY created DESC, rowid DESC')
      .map((d) => ({ ...d, approved: d.approved === 1 }));
  }

  // --- API keys. Only a hash is kept, so a key can be shown once and never again.

  addKey(developer, name) {
    const id = newId();
    const key = secret('dev');
    this.run('INSERT INTO api_keys VALUES (?,?,?,?,?,NULL)', id, developer, name, hash(key), this.now());
    return { ...this.keys(developer).find((k) => k.id === id), key };
  }

  keys(developer) {
    return this.all('SELECT id, name, created, last_used AS lastUsed FROM api_keys WHERE developer = ? ORDER BY created DESC, rowid DESC', developer);
  }

  removeKey(developer, id) {
    return this.run('DELETE FROM api_keys WHERE id = ? AND developer = ?', id, developer).changes > 0;
  }

  developerByKey(key) {
    const k = this.get('SELECT k.id, k.last_used, d.id developer, d.name, d.email, d.approved, d.admin FROM api_keys k JOIN developers d ON d.id = k.developer WHERE k.key_hash = ?', hash(key));
    if (!k) return null;
    // Saved at most once a minute: a busy build server should not mean a disk write per request.
    if ((k.last_used ?? 0) < this.now() - 60_000) this.run('UPDATE api_keys SET last_used = ? WHERE id = ?', this.now(), k.id);
    return { id: k.developer, name: k.name, email: k.email, approved: k.approved === 1, admin: k.admin === 1, byKey: true };
  }

  /** Signs a browser in. The browser gets a token of its own, so it never has to keep the API key. */
  addSession(developer) {
    const token = secret('web');
    this.run('DELETE FROM sessions WHERE expires < ?', this.now());
    this.run('INSERT INTO sessions VALUES (?,?,?)', hash(token), developer, this.now() + this.limits.sessionMs);
    return token;
  }

  developerBySession(token) {
    const d = this.get('SELECT d.id, d.name, d.email, d.approved, d.admin FROM sessions s JOIN developers d ON d.id = s.developer WHERE s.token_hash = ? AND s.expires > ?',
      hash(token), this.now());
    return d && { ...d, approved: d.approved === 1, admin: d.admin === 1, byKey: false };
  }

  /** Signs out every browser of a developer, except the one holding `keep`. */
  endSessions(developer, keep = null) {
    this.run('DELETE FROM sessions WHERE developer = ? AND token_hash IS NOT ?', developer, keep && hash(keep));
  }

  endSession(token) { this.run('DELETE FROM sessions WHERE token_hash = ?', hash(token)); }

  phoneByToken(token) { return this.get('SELECT id, model, android, allows_keep, plays, play_only, host FROM phones WHERE token_hash = ?', hash(token)); }

  /** A phone's own access. The token is shown once; only its hash is kept. */
  addPhone(model, android, host = null, device = null) {
    const id = newId();
    const token = secret('phone');
    this.run('INSERT INTO phones (id, token_hash, model, android, last_seen, created, host, device) VALUES (?,?,?,?,?,?,?,?)',
      id, hash(token), model, android, 0, this.now(), host, device);
    return { id, token };
  }

  /**
   * A host signed in with Google on a phone. `who` comes from the checked Google token. The same
   * host on the same phone (after a reinstall, say) gets that phone back, with its history.
   * `current` is the access the app still holds, if any: a phone that joined before Google
   * sign-in existed keeps its record and now gets an owner. Null if the host has too many phones.
   */
  signInPhone(who, { model, android, device, current = null }) {
    return this.atomically(() => {
      this.run(`INSERT INTO hosts (id, google, email, name, created) VALUES (?,?,?,?,?)
        ON CONFLICT(google) DO UPDATE SET email = excluded.email, name = excluded.name`, newId(), who.sub, who.email, who.name, this.now());
      const host = this.get('SELECT id, email, approved FROM hosts WHERE google = ?', who.sub);
      const known = this.get('SELECT id FROM phones WHERE host = ? AND device = ?', host.id, device)
        ?? (current && this.get('SELECT id FROM phones WHERE token_hash = ? AND host IS NULL', hash(current)));
      let phone;
      if (known) {
        phone = { id: known.id, token: secret('phone') };
        this.run('UPDATE phones SET token_hash = ?, host = ?, device = ?, model = ?, android = ? WHERE id = ?',
          hash(phone.token), host.id, device, model, android, known.id);
      } else {
        if (this.get('SELECT count(*) n FROM phones WHERE host = ?', host.id).n >= this.limits.phonesPerHost) return null;
        phone = this.addPhone(model, android, host.id, device);
      }
      return { ...phone, email: host.email, approved: host.approved === 1, bonus: this.bonusOpen(phone.id) };
    });
  }

  /** False while this phone's host waits for approval, or is suspended. */
  approvedPhone(phone) { return !!this.get(`SELECT 1 FROM phones p WHERE id = ? AND ${OPEN}`, phone); }

  setHostApproved(host, approved) { return this.run('UPDATE hosts SET approved = ? WHERE id = ?', approved ? 1 : 0, host).changes > 0; }

  /** Lets a host's phones take apps that developers uploaded, or puts them back on Google Play apps only. */
  setHostPrivateApps(host, allowed) { return this.run('UPDATE hosts SET private_apps = ? WHERE id = ?', allowed ? 1 : 0, host).changes > 0; }

  takesUploads(phone) { return !!this.get(`SELECT 1 FROM phones p WHERE id = ? AND ${UPLOADS}`, phone); }

  /** Everyone who signed in with the host app, those waiting for approval first. */
  adminHosts() {
    const since = this.now() - this.limits.onlineMs;
    return this.all('SELECT id, email, name, approved, private_apps, created FROM hosts ORDER BY approved, created DESC, rowid DESC').map(({ private_apps: privateApps, ...o }) => {
      const phones = this.all('SELECT id, model, android, last_seen, terms FROM phones WHERE host = ? ORDER BY last_seen DESC', o.id);
      return { ...o, approved: o.approved === 1, privateApps: privateApps === 1, balance: phones.length ? this.balance(phones[0].id) : 0,
        phones: phones.map((p) => ({ id: p.id, model: p.model, android: p.android, online: p.last_seen > since, setUp: p.terms !== null })) };
    });
  }

  /** What developers may know about a phone: nothing about its owner. */
  phones(developer = null) {
    const busy = new Set(this.all('SELECT phone FROM attempts WHERE ended IS NULL').map((a) => a.phone));
    const since = this.now() - this.limits.onlineMs;
    return this.all(`SELECT id, model, android, last_seen, allows_keep, plays, ${UPLOADS} uploads FROM phones p WHERE ${OPEN} AND (?3 IS NULL OR (${USABLE}))
      ORDER BY android DESC, model`, null, null, developer).map((p) => ({
      id: p.id, model: p.model, android: p.android, keepsApps: p.allows_keep === 1, installsFromPlay: p.plays === 1, onlyPlayApps: p.uploads !== 1,
      status: busy.has(p.id) ? 'busy' : p.last_seen > since ? 'ready' : 'away',
    }));
  }

  // --- developers

  newAppId() { return newId(); }

  addApp(id, developer, name, size, sha256) {
    this.run('INSERT INTO apps (id, developer, name, size, sha256, created) VALUES (?,?,?,?,?,?)', id, developer, name, size, sha256, this.now());
    return this.app(developer, id);
  }

  /** A Google Play app, by package name. The same package twice gives the same app; `[app, isNew]`. */
  addPlayApp(developer, pkg) {
    const same = this.get('SELECT id FROM apps WHERE developer = ? AND play = ?', developer, pkg);
    if (same) return [this.app(developer, same.id), false];
    const id = newId();
    this.run('INSERT INTO apps (id, developer, name, size, sha256, created, play) VALUES (?,?,?,0,?,?,?)', id, developer, pkg, '', this.now(), pkg);
    return [this.app(developer, id), true];
  }

  app(developer, id) {
    return this.get(`SELECT ${APP} FROM apps WHERE id = ? AND developer = ?`, id, developer);
  }

  appByHash(developer, sha256, name) {
    return this.get(`SELECT ${APP} FROM apps WHERE developer = ? AND sha256 = ? AND name = ? AND play IS NULL`, developer, sha256, name);
  }

  apps(developer) {
    return this.all(`SELECT ${APP} FROM apps WHERE developer = ? ORDER BY created DESC LIMIT 100`, developer);
  }

  queuedCount(developer) {
    return this.get(`SELECT count(*) n FROM runs WHERE developer = ? AND status = 'queued'`, developer).n;
  }

  /** True if some phone that joined could ever take such a test. */
  /** `kind` 'play': only phones that install apps from Google Play count; 'apk': only phones that take uploaded apps. */
  phoneExists(phone, android, developer = null, forced = false, kind = null) {
    return !!this.get(`SELECT 1 FROM phones p WHERE ${OPEN} AND (?1 IS NULL OR id = ?1) AND (?2 IS NULL OR android = ?2) AND (?4 OR ?3 IS NULL OR (${USABLE}))
      AND (?5 IS NULL OR (?5 = 'play' AND plays = 1) OR (?5 = 'apk' AND ${UPLOADS}))`, phone, android, developer, forced ? 1 : 0, kind);
  }

  /** `forced`: an admin chose the phone, so reservations do not apply. */
  addRun(developer, app, script, phone, android, { keepMs = 0, install = null, forced = false } = {}) {
    const id = newId();
    this.run(
      `INSERT INTO runs (id, developer, app, script, want_phone, want_android, status, created, keep_ms, install, forced)
       VALUES (?,?,?,?,?,?,'queued',?,?,?,?)`,
      id, developer, app, script, phone, android, this.now(), keepMs, install, forced ? 1 : 0,
    );
    return this.runFor(developer, id);
  }

  /** True if some phone that joined has said it lets apps stay. */
  keepingPhoneExists(phone, android, developer = null, forced = false, kind = null) {
    return !!this.get(`SELECT 1 FROM phones p WHERE ${OPEN} AND allows_keep = 1 AND (?1 IS NULL OR id = ?1) AND (?2 IS NULL OR android = ?2)
      AND (?4 OR ?3 IS NULL OR (${USABLE})) AND (?5 IS NULL OR (?5 = 'play' AND plays = 1) OR (?5 = 'apk' AND ${UPLOADS}))`, phone, android, developer, forced ? 1 : 0, kind);
  }

  runs(developer) {
    return this.all('SELECT * FROM runs WHERE developer = ? ORDER BY created DESC, rowid DESC LIMIT 100', developer).map((r) => this.describe(r));
  }

  runFor(developer, id) {
    const r = this.get('SELECT * FROM runs WHERE id = ? AND developer = ?', id, developer);
    if (!r) return null;
    const a = r.status === 'finished' && r.attempt ? this.get('SELECT report FROM attempts WHERE id = ?', r.attempt) : null;
    const report = a?.report ? JSON.parse(a.report) : null;
    return { ...this.describe(r), script: r.script, package: report?.package ?? null, steps: report?.steps ?? [] };
  }

  describe(r) {
    const a = r.attempt && this.get(
      'SELECT a.started, a.test_ms, p.id, p.model, p.android FROM attempts a JOIN phones p ON p.id = a.phone WHERE a.id = ?', r.attempt,
    );
    return {
      id: r.id, app: r.app, appName: this.get('SELECT name FROM apps WHERE id = ?', r.app).name,
      wanted: { phone: r.want_phone, android: r.want_android }, status: r.status, outcome: r.outcome, message: r.message,
      phone: a ? { id: a.id, model: a.model, android: a.android } : null,
      created: r.created, started: a?.started ?? null, finished: r.finished, testMs: a?.test_ms ?? null,
      keepMs: r.keep_ms, install: r.install, kept: r.keep_ms ? this.install(r.developer, r.id) : null,
    };
  }

  /** The attempt whose screenshots belong to this run, once it is finished. */
  finishedAttempt(developer, id) {
    return this.get(`SELECT attempt FROM runs WHERE id = ? AND developer = ? AND status = 'finished'`, id, developer)?.attempt ?? null;
  }

  cancel(developer, id) {
    return this.atomically(() => {
      const r = this.get('SELECT * FROM runs WHERE id = ? AND developer = ?', id, developer);
      if (!r) return null;
      if (r.status === 'running') this.endAttempt(r.attempt, 'CANCELLED', 'cancelled by the developer');
      if (r.status !== 'finished') this.finish(r.id, 'CANCELLED', 'cancelled');
      return this.runFor(developer, id);
    });
  }

  // --- phones

  seen(phone) { this.run('UPDATE phones SET last_seen = ? WHERE id = ?', this.now(), phone); }

  /**
   * Gives this phone the oldest test it may run, or null. A phone asking for work is not
   * running any, so a test it still holds was cut off (app killed, reboot) and goes back.
   */
  claim(phone) { return this.atomically(() => this.claimOne(phone)); }

  claimOne(phone) {
    {
      for (const a of this.all('SELECT * FROM attempts WHERE phone = ? AND ended IS NULL', phone.id)) {
        this.settle(a, 'LOST', 'the phone dropped the test');
      }
      if (!this.approvedPhone(phone.id)) return null;
      const room = phone.allows_keep === 1 && this.activeInstalls(phone.id).length < this.limits.keptPerPhone;
      const r = this.get(`
        SELECT * FROM runs r WHERE status = 'queued'
          AND (want_phone IS NULL OR want_phone = ?1) AND (want_android IS NULL OR want_android = ?2)
          AND (keep_ms = 0 OR ?3)
          AND (?4 OR install IS NOT NULL OR (SELECT play FROM apps WHERE id = r.app) IS NULL)
          AND (?5 = 0 OR install IS NOT NULL OR (SELECT play FROM apps WHERE id = r.app) IS NOT NULL)
          AND (install IS NOT NULL OR forced = 1 OR (
            NOT EXISTS (SELECT 1 FROM reservations x WHERE x.phone = ?1 AND x.developer <> r.developer)
            AND (NOT EXISTS (SELECT 1 FROM reservations y WHERE y.developer = r.developer)
              OR EXISTS (SELECT 1 FROM reservations z WHERE z.developer = r.developer AND z.phone = ?1))))
          AND NOT EXISTS (SELECT 1 FROM attempts a WHERE a.run = r.id AND a.phone = ?1 AND a.outcome IN ('REFUSED','ERROR'))
        ORDER BY created, rowid LIMIT 1`, phone.id, phone.android, room ? 1 : 0, phone.plays === 1 ? 1 : 0, this.takesUploads(phone.id) ? 0 : 1);
      if (!r) return null;
      const kept = r.install && this.get('SELECT * FROM installs WHERE id = ?', r.install);
      if (r.install && !this.isActive(kept)) {
        this.finish(r.id, 'ERROR', 'the kept app is no longer on that phone');
        return this.claimOne(phone);
      }
      const id = newId();
      const t = this.now();
      this.run('INSERT INTO attempts (id, run, phone, started, lease) VALUES (?,?,?,?,?)', id, r.id, phone.id, t, t + this.limits.leaseMs);
      this.run(`UPDATE runs SET status = 'running', attempt = ? WHERE id = ?`, id, r.id);
      const app = this.get('SELECT size, sha256, play FROM apps WHERE id = ?', r.app);
      // A Google Play app has no file: the phone installs it from Google Play itself.
      const job = { job: id, script: r.script, ...(app.play ? { play: { package: app.play } } : { app: { size: app.size, sha256: app.sha256 } }) };
      if (r.keep_ms) job.keep = { id: r.id, ms: r.keep_ms };
      if (kept) job.reuse = { id: kept.id, package: kept.package };
      return job;
    }
  }

  /** The attempt if this phone still holds it, else null: the phone must then stop. */
  held(phone, attempt) {
    const a = this.get('SELECT * FROM attempts WHERE id = ? AND phone = ? AND ended IS NULL', attempt, phone.id);
    if (!a || a.lease < this.now()) return null;
    return { ...a, app: this.get('SELECT app FROM runs WHERE id = ?', a.run).app };
  }

  keepAlive(attempt) {
    this.run('UPDATE attempts SET lease = min(?, started + ?) WHERE id = ? AND ended IS NULL',
      this.now() + this.limits.leaseMs, this.limits.attemptMs, attempt);
  }

  /** Records what the phone reported. False if the phone no longer holds the test. */
  report(phone, attempt, report) {
    return this.atomically(() => {
      const a = this.held(phone, attempt);
      if (!a) return false;
      this.run('UPDATE attempts SET report = ?, test_ms = ? WHERE id = ?', JSON.stringify(report), report.durationMs, a.id);
      const r = this.get('SELECT * FROM runs WHERE id = ?', a.run);
      if (r.keep_ms && report.kept && report.package && (report.outcome === 'PASSED' || report.outcome === 'FAILED')) {
        const t = this.now();
        this.run('INSERT OR IGNORE INTO installs (id, developer, app, phone, package, created, expires) VALUES (?,?,?,?,?,?,?)',
          r.id, r.developer, r.app, phone.id, report.package, t, t + r.keep_ms);
      }
      this.settle(a, report.outcome, report.message);
      return true;
    });
  }

  /** Closes an attempt, and either finishes its test or puts it back in the queue. */
  settle(a, outcome, message) {
    this.endAttempt(a.id, outcome, message);
    if (outcome === 'PASSED' || outcome === 'FAILED') return this.finish(a.run, outcome, message);

    const r = this.get('SELECT * FROM runs WHERE id = ?', a.run);
    const tries = this.get('SELECT count(*) n FROM attempts WHERE run = ?', a.run).n;
    const othersLeft = this.get(`
      SELECT 1 FROM phones p WHERE ${OPEN} AND (?1 IS NULL OR p.id = ?1) AND (?2 IS NULL OR p.android = ?2)
        AND NOT EXISTS (SELECT 1 FROM attempts x WHERE x.run = ?3 AND x.phone = p.id AND x.outcome IN ('REFUSED','ERROR'))`,
    r.want_phone, r.want_android, a.run);
    // Shown instead of the phone's own message: "already on this phone" would tell a
    // developer which apps a host uses.
    if (!othersLeft && r.install) return this.finish(a.run, 'ERROR', 'the kept app is no longer on that phone');
    if (!othersLeft) return this.finish(a.run, 'ERROR', 'no available phone could run this app');
    if (tries >= this.limits.attempts) return this.finish(a.run, 'ERROR', `the test was cut off ${tries} times`);
    this.run(`UPDATE runs SET status = 'queued', attempt = NULL WHERE id = ?`, a.run);
    rmSync(this.shotsDir(a.id), { recursive: true, force: true });
  }

  endAttempt(id, outcome, message) {
    this.run('UPDATE attempts SET ended = ?, outcome = ?, message = ? WHERE id = ? AND ended IS NULL', this.now(), outcome, message, id);
    this.run(RECORD_USAGE, id, this.limits.attemptMs);
  }

  // --- apps kept on phones after their test

  isActive(i) { return !!i && i.removed === null && i.remove_asked === null && i.expires > this.now(); }

  /** How a kept app stands: kept, being removed (asked, or its time is up), or removed. */
  describeInstall(i) {
    const status = i.removed !== null ? 'removed' : this.isActive(i) ? 'kept' : 'removing';
    const p = this.get('SELECT model, android FROM phones WHERE id = ?', i.phone);
    return {
      id: i.id, app: i.app, appName: this.get('SELECT name FROM apps WHERE id = ?', i.app).name, package: i.package,
      phone: { id: i.phone, model: p.model, android: p.android }, created: i.created, expires: i.expires,
      status, removed: i.removed, removedBy: i.removed_by,
    };
  }

  install(developer, id) {
    const i = this.get('SELECT * FROM installs WHERE id = ? AND developer = ?', id, developer);
    return i ? this.describeInstall(i) : null;
  }

  installs(developer) {
    return this.all(`SELECT * FROM installs WHERE developer = ? AND (removed IS NULL OR removed > ?)
      ORDER BY created DESC, rowid DESC LIMIT 100`, developer, this.now() - 7 * 24 * 3600_000).map((i) => this.describeInstall(i));
  }

  activeInstalls(phone) {
    return this.all('SELECT * FROM installs WHERE phone = ? AND removed IS NULL', phone).filter((i) => this.isActive(i));
  }

  keptCount(developer) {
    return this.all('SELECT * FROM installs WHERE developer = ? AND removed IS NULL', developer).filter((i) => this.isActive(i)).length;
  }

  /** The developer wants it gone: the phone removes it next time it checks in. */
  askRemoval(developer, id) {
    const i = this.get('SELECT * FROM installs WHERE id = ? AND developer = ?', id, developer);
    if (!i) return null;
    if (i.removed === null && i.remove_asked === null) this.run('UPDATE installs SET remove_asked = ? WHERE id = ?', this.now(), id);
    return this.install(developer, id);
  }

  /**
   * A phone checking in: records whether its host lets apps stay, and returns the kept apps
   * it should still have. The phone removes any other app it kept.
   */
  syncPhone(phone, allowsKeep, plays = phone.plays === 1, playOnly = phone.play_only === 1) {
    this.run('UPDATE phones SET allows_keep = ?, plays = ?, play_only = ?, last_seen = ? WHERE id = ?',
      allowsKeep ? 1 : 0, plays ? 1 : 0, playOnly ? 1 : 0, this.now(), phone.id);
    phone.plays = plays ? 1 : 0;
    phone.play_only = playOnly ? 1 : 0;
    return this.activeInstalls(phone.id).map((i) => ({ id: i.id, package: i.package, leftMs: i.expires - this.now() }));
  }

  /** The phone removed a kept app, or found it gone. Says who: the developer, time, or the host. */
  removedFromPhone(phone, id, byHost) {
    const i = this.get('SELECT * FROM installs WHERE id = ? AND phone = ?', id, phone.id);
    if (!i) return false;
    if (i.removed !== null) return true;
    const by = i.remove_asked !== null ? 'developer' : i.expires <= this.now() ? 'expired' : byHost ? 'host' : 'phone';
    this.run('UPDATE installs SET removed = ?, removed_by = ? WHERE id = ?', this.now(), by, id);
    return true;
  }

  /** Time apps stayed on phones within [from, to): from install until removed, asked to go, or expired. */
  keptTime(from, to, where, arg) {
    const rows = this.all(`SELECT * FROM installs WHERE ${where} = ? AND created < ?`, arg, to);
    let ms = 0;
    for (const i of rows) {
      const end = Math.min(i.removed ?? Infinity, i.remove_asked ?? Infinity, i.expires, this.now());
      ms += Math.max(0, Math.min(end, to) - Math.max(i.created, from));
    }
    return Math.ceil(ms / 1000) * 1000;
  }

  // --- usage: what developers used and phones worked, by calendar month in UTC

  /** One developer's month: the total and each day. */
  developerUsage(developer, month) {
    const [from, to] = monthSpan(month);
    const days = this.all(`
      SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') day, sum(ms) ms, count(DISTINCT run) tests
      FROM usage WHERE developer = ? AND at >= ? AND at < ? GROUP BY day ORDER BY day`, developer, from, to);
    const total = this.get('SELECT coalesce(sum(ms), 0) ms, count(DISTINCT run) tests FROM usage WHERE developer = ? AND at >= ? AND at < ?', developer, from, to);
    return { month, ms: total.ms, tests: total.tests, keptMs: this.keptTime(from, to, 'developer', developer), days: days.map((d) => ({ ...d })) };
  }

  /** What a phone has worked this month and last month, for its host. */
  phoneUsage(phone) {
    const now = monthOf(this.now());
    const [from] = monthSpan(now);
    const last = monthOf(from - 1);
    const sum = (month) => {
      const [a, b] = monthSpan(month);
      return { month, ...this.get('SELECT coalesce(sum(ms), 0) ms, count(*) tests FROM usage WHERE phone = ? AND at >= ? AND at < ?', phone, a, b),
        keptMs: this.keptTime(a, b, 'phone', phone) };
    };
    return { thisMonth: sum(now), lastMonth: sum(last) };
  }

  /** Everyone's totals for a month: what to bill each developer and pay for each phone. */
  monthReport(month) {
    const [from, to] = monthSpan(month);
    // Anyone with test time or kept-app time that month.
    const developers = this.all(`SELECT d.id, d.name, d.email, coalesce(sum(u.ms), 0) ms, count(DISTINCT u.run) tests FROM developers d
      LEFT JOIN usage u ON u.developer = d.id AND u.at >= ? AND u.at < ? GROUP BY d.id`, from, to)
      .map((r) => ({ ...r, keptMs: this.keptTime(from, to, 'developer', r.id) })).filter((r) => r.ms || r.keptMs);
    const phones = this.all(`SELECT p.id, p.model, coalesce(sum(u.ms), 0) ms, count(u.attempt) tests FROM phones p
      LEFT JOIN usage u ON u.phone = p.id AND u.at >= ? AND u.at < ? GROUP BY p.id`, from, to)
      .map((r) => ({ ...r, keptMs: this.keptTime(from, to, 'phone', r.id) })).filter((r) => r.ms || r.keptMs);
    const order = (a, b) => b.ms - a.ms || b.keptMs - a.keptMs;
    return { month, developers: developers.sort(order), phones: phones.sort(order) };
  }

  // --- for admins: everyone's accounts, phones and tests

  adminDevelopers() {
    const [from, to] = monthSpan(monthOf(this.now()));
    return this.all(`SELECT d.id, d.name, d.email, d.approved, d.admin, d.created,
        (SELECT count(*) FROM apps WHERE developer = d.id) apps,
        (SELECT count(*) FROM api_keys WHERE developer = d.id) keys,
        (SELECT max(created) FROM runs WHERE developer = d.id) lastTest,
        (SELECT coalesce(sum(ms), 0) FROM usage WHERE developer = d.id AND at >= ?1 AND at < ?2) ms,
        (SELECT count(DISTINCT run) FROM usage WHERE developer = d.id AND at >= ?1 AND at < ?2) tests,
        (SELECT count(*) FROM runs WHERE developer = d.id AND status != 'finished') waiting
      FROM developers d ORDER BY d.approved, d.created DESC, d.rowid DESC`, from, to).map((d) => ({
      ...d, approved: d.approved === 1, admin: d.admin === 1, keptApps: this.keptCount(d.id),
      phones: this.all('SELECT phone FROM reservations WHERE developer = ?', d.id).map((r) => r.phone),
    }));
  }

  /** Every phone with its state, what it worked this month, and who it is set aside for. */
  adminPhones() {
    const [from, to] = monthSpan(monthOf(this.now()));
    const since = this.now() - this.limits.onlineMs;
    return this.all(`SELECT p.id, p.model, p.android, p.last_seen lastSeen, p.created, p.allows_keep, p.plays, ${UPLOADS} uploads, p.label,
        o.id hostId, o.email hostEmail, o.name hostName, o.approved hostApproved,
        (SELECT r.id FROM attempts a JOIN runs r ON r.id = a.run WHERE a.phone = p.id AND a.ended IS NULL) running,
        (SELECT coalesce(sum(ms), 0) FROM usage WHERE phone = p.id AND at >= ?1 AND at < ?2) ms,
        (SELECT count(*) FROM usage WHERE phone = p.id AND at >= ?1 AND at < ?2) tests,
        res.developer reservedFor, d.name reservedName, d.email reservedEmail
      FROM phones p LEFT JOIN reservations res ON res.phone = p.id LEFT JOIN developers d ON d.id = res.developer
        LEFT JOIN hosts o ON o.id = p.host ORDER BY p.last_seen DESC`, from, to).map((p) => ({
      id: p.id, model: p.model, android: p.android, label: p.label, lastSeen: p.lastSeen || null, created: p.created, paid: this.paidTotals(p.id),
      balance: this.balance(p.id), cashoutAsked: this.cashoutAsked(p.id),
      host: p.hostId ? { id: p.hostId, email: p.hostEmail, name: p.hostName, approved: p.hostApproved === 1 } : null,
      status: p.running ? 'busy' : p.lastSeen > since ? 'ready' : 'away', running: p.running,
      keepsApps: p.allows_keep === 1, installsFromPlay: p.plays === 1, onlyPlayApps: p.uploads !== 1, keptApps: this.activeInstalls(p.id).length, ms: p.ms, tests: p.tests,
      keptMs: this.keptTime(from, to, 'phone', p.id),
      reservedFor: p.reservedFor ? { id: p.reservedFor, name: p.reservedName, email: p.reservedEmail } : null,
    }));
  }

  /** Sets a phone aside for a developer, or frees it (developer null). False if either is unknown. */
  reserve(phone, developer) {
    if (!this.get('SELECT 1 FROM phones WHERE id = ?', phone)) return false;
    if (developer === null) { this.run('DELETE FROM reservations WHERE phone = ?', phone); return true; }
    if (!this.get('SELECT 1 FROM developers WHERE id = ?', developer)) return false;
    this.run(`INSERT INTO reservations VALUES (?,?,?) ON CONFLICT(phone) DO UPDATE SET developer = excluded.developer, created = excluded.created`,
      phone, developer, this.now());
    return true;
  }

  // --- hosts' pay, entered by hand for now

  setLabel(phone, label) { return this.run('UPDATE phones SET label = ? WHERE id = ?', label, phone).changes > 0; }

  addPayout(phone, { amount, currency, month, paid, note }) {
    const id = newId();
    this.run('INSERT INTO payouts VALUES (?,?,?,?,?,?,?,?)', id, phone, amount, currency, month, paid, note, this.now());
    if (month === null) this.run(`UPDATE phones SET cashout_asked = NULL WHERE ${FAMILY.replace('phone IN', 'id IN')}`, phone);
    return this.payouts(phone).find((p) => p.id === id);
  }

  /** What was paid to the owner of this phone, whichever of their phones it was entered for. */
  payouts(phone) {
    return this.all(`SELECT id, amount, currency, month, paid, note FROM payouts WHERE ${FAMILY} ORDER BY paid DESC, rowid DESC`, phone).map((p) => ({ ...p }));
  }

  removePayout(id) { return this.run('DELETE FROM payouts WHERE id = ?', id).changes > 0; }

  /** True while the bonus can still be earned: not given yet to this host, nor on this physical phone. */
  bonusOpen(phone) {
    return !this.get(`SELECT 1 FROM credits c JOIN phones p ON p.id = c.phone JOIN phones me ON me.id = ?
      WHERE c.kind = 'setup' AND (p.id = me.id OR p.host = me.host OR p.device = me.device)`, phone);
  }

  /** The host finished the setup and accepted the terms: the bonus, once. Asking again gives the same answer. */
  setupDone(phone, terms) {
    return this.atomically(() => {
      this.run('UPDATE phones SET terms = ?1, terms_at = ?2 WHERE id = ?3 AND terms IS NOT ?1', terms, this.now(), phone);
      if (this.bonusOpen(phone)) this.run("INSERT INTO credits VALUES (?,?,'setup',?,?)", newId(), phone, SETUP_BONUS, this.now());
      const mine = this.get("SELECT amount FROM credits WHERE phone = ? AND kind = 'setup'", phone);
      return { bonus: mine?.amount ?? 0, balance: this.balance(phone) };
    });
  }

  /**
   * What a host can cash out, in US cents: money added, less what was paid out of it since.
   * A payment for a month of work pays that work directly and leaves the balance alone.
   */
  balance(phone) {
    const c = this.get(`SELECT coalesce(sum(amount), 0) amount, min(created) since FROM credits WHERE ${FAMILY}`, phone);
    if (!c.amount) return 0;
    const out = this.get(`SELECT coalesce(sum(amount), 0) amount FROM payouts WHERE ${FAMILY} AND month IS NULL AND currency = 'USD' AND created >= ?2`, phone, c.since);
    return Math.max(0, c.amount - out.amount);
  }

  /** The host wants their balance. False while it is under the minimum. */
  askCashout(phone) {
    if (this.balance(phone) < MIN_CASHOUT) return false;
    this.run('UPDATE phones SET cashout_asked = coalesce(cashout_asked, ?) WHERE id = ?', this.now(), phone);
    return true;
  }

  /** Since when any of this host's phones waits for a cash-out, or null. */
  cashoutAsked(phone) {
    return this.get(`SELECT min(cashout_asked) t FROM phones WHERE ${FAMILY.replace('phone IN', 'id IN')}`, phone).t;
  }

  /** What a host was paid in all, per currency. */
  paidTotals(phone) {
    return this.all(`SELECT currency, sum(amount) amount, count(*) payments FROM payouts WHERE ${FAMILY} GROUP BY currency ORDER BY currency`, phone).map((p) => ({ ...p }));
  }

  /** A phone's work in each of the last `n` months, newest first. */
  phoneMonths(phone, n = 12) {
    const months = [];
    let m = monthOf(this.now());
    for (let i = 0; i < n; i++) {
      const [from, to] = monthSpan(m);
      const u = this.get('SELECT coalesce(sum(ms), 0) ms, count(*) tests FROM usage WHERE phone = ? AND at >= ? AND at < ?', phone, from, to);
      months.push({ month: m, ms: u.ms, tests: u.tests, keptMs: this.keptTime(from, to, 'phone', phone) });
      m = monthOf(from - 1);
    }
    return months;
  }

  /** Everything a host's dashboard shows: this month and last, each recent day, and what they were paid. */
  phoneEarnings(phone, days = 30) {
    const since = Date.UTC(...(() => { const d = new Date(this.now()); return [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()]; })()) - (days - 1) * 86_400_000;
    const worked = new Map(this.all(`SELECT strftime('%Y-%m-%d', at / 1000, 'unixepoch') day, sum(ms) ms, count(*) tests
      FROM usage WHERE phone = ? AND at >= ? GROUP BY day`, phone, since).map((d) => [d.day, d]));
    const list = [];
    for (let t = since; list.length < days; t += 86_400_000) {
      const day = new Date(t).toISOString().slice(0, 10);
      list.push({ day, ms: worked.get(day)?.ms ?? 0, tests: worked.get(day)?.tests ?? 0 });
    }
    const all = this.get('SELECT coalesce(sum(ms), 0) ms, count(*) tests FROM usage WHERE phone = ?', phone);
    return { ...this.phoneUsage(phone), allTime: { ms: all.ms, tests: all.tests }, days: list,
      paid: this.paidTotals(phone), payouts: this.payouts(phone),
      balance: this.balance(phone), minCashout: MIN_CASHOUT,
      cashoutAsked: this.cashoutAsked(phone) };
  }

  developerExists(id) { return !!this.get('SELECT 1 FROM developers WHERE id = ?', id); }

  adminRuns() {
    return this.all(`SELECT r.*, d.name developerName, d.email developerEmail FROM runs r JOIN developers d ON d.id = r.developer
      ORDER BY r.created DESC, r.rowid DESC LIMIT 100`).map((r) => ({
      ...this.describe(r), developer: { id: r.developer, name: r.developerName, email: r.developerEmail }, byAdmin: r.forced === 1,
    }));
  }

  adminRun(id) {
    const r = this.get('SELECT developer FROM runs WHERE id = ?', id);
    if (!r) return null;
    const d = this.get('SELECT id, name, email FROM developers WHERE id = ?', r.developer);
    return { ...this.runFor(r.developer, id), developer: d };
  }

  developerOf(run) { return this.get('SELECT developer FROM runs WHERE id = ?', run)?.developer ?? null; }

  finish(run, outcome, message) {
    // Only a pass or fail has a report worth showing; the others may describe the host's phone.
    const keep = outcome === 'PASSED' || outcome === 'FAILED';
    const { attempt } = this.get('SELECT attempt FROM runs WHERE id = ?', run);
    if (attempt && !keep) rmSync(this.shotsDir(attempt), { recursive: true, force: true });
    this.run(`UPDATE runs SET status = 'finished', outcome = ?, message = ?, finished = ?, attempt = ? WHERE id = ?`,
      outcome, message, this.now(), keep ? attempt : null, run);
  }

  /** Takes tests back from phones that went silent, and gives up on tests nobody took. True if any were requeued or ended. */
  sweep() {
    return this.atomically(() => {
      const t = this.now();
      const silent = this.all('SELECT * FROM attempts WHERE ended IS NULL AND lease < ?', t);
      for (const a of silent) this.settle(a, 'LOST', 'the phone went silent');
      const stale = this.all(`SELECT id FROM runs WHERE status = 'queued' AND created < ?`, t - this.limits.queueMs);
      for (const r of stale) this.finish(r.id, 'ERROR', 'no phone was free in time');
      return silent.length + stale.length > 0;
    });
  }
}
