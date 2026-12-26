import { scriptError } from '/script.js';

// Dates and numbers in the page's own language, so they match the words around them.
const LANG = document.documentElement.lang || 'en';
const $ = (id) => document.getElementById(id);
const main = $('main');

/** Builds an element. Text always goes in as text, never as HTML: scripts and crash logs come from outside. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list') el[k] = v;
    else el.setAttribute(k, v);
  }
  el.append(...children.flat().filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function api(method, path, body) {
  let res;
  try {
    res = await fetch(path, { method, headers: { 'X-AndroTesting': '1' }, body: body && JSON.stringify(body) });
  } catch {
    throw new ApiError(0, 'Can’t reach the server.');
  }
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, sentence(json.error ?? `The server answered ${res.status}.`));
  return json;
}

const sentence = (s) => s.charAt(0).toUpperCase() + s.slice(1) + (/[.!?]$/.test(s) ? '' : '.');
const firstLine = (s) => (s ?? '').split('\n')[0];
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function ago(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString(LANG, { day: 'numeric', month: 'short', year: 'numeric' });
}
const seconds = (ms) => (ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

const LABELS = {
  queued: ['Waiting for a phone', 'wait'], running: ['Running', 'wait'],
  PASSED: ['Passed', 'pass'], FAILED: ['Failed', 'fail'], ERROR: ['Could not run', ''], CANCELLED: ['Cancelled', ''],
};
const badge = (run) => {
  const [text, kind] = LABELS[run.outcome ?? run.status];
  return h('span', { className: `badge ${kind}` }, text);
};

// Kept apps: how long one stays, and its state in words.
const KEEP_DEFAULT = '21600'; // 15 days
const KEEP_CHOICES = [['', 'No, remove it after the test'], ['60', '1 hour'], ['360', '6 hours'], ['1440', '1 day'],
  ['4320', '3 days'], ['10080', '1 week'], ['21600', '15 days'], ['43200', '30 days (the most)'], ['custom', 'Other…']];
const when = (t) => new Date(t).toLocaleString(LANG, { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });
const REMOVED_BY = { developer: 'you uninstalled it', expired: 'its time ran out', host: 'the phone’s owner removed it', phone: 'the phone no longer had it' };
function keptText(k) {
  if (k.status === 'kept') return `Kept on ${k.phone.model} until ${when(k.expires)}`;
  if (k.status === 'removing') return `Being removed from ${k.phone.model}`;
  return `Removed from ${k.phone.model} ${ago(k.removed)}: ${REMOVED_BY[k.removedBy] ?? 'removed'}`;
}
async function uninstallKept(event, k) {
  if (!confirm(`Uninstall ${k.appName} from ${k.phone.model}? Its data on the phone is deleted too.`)) return false;
  event.target.disabled = true;
  try {
    await api('DELETE', `/v1/installs/${k.id}`);
    return true;
  } catch (e) {
    event.target.disabled = false;
    $('banner').textContent = e.message;
    $('banner').hidden = false;
    return false;
  }
}

// --- pages. Each one runs until the address changes, then its timer stops.

let page = 0;

/** Calls `work` now and then again every `ms`, until it returns false or the page changes. */
async function keepDoing(work, ms) {
  const mine = page;
  while (mine === page) {
    try {
      if (!document.hidden && (await work()) === false) return;
      if (mine === page) $('banner').hidden = true;
    } catch (e) {
      if (mine !== page) return;
      if (e.status === 401) return signInPage();
      if (e.status === 404) throw e;
      $('banner').textContent = `${e.message} Trying again…`;
      $('banner').hidden = false;
    }
    await new Promise((r) => setTimeout(r, ms));
  }
}

async function open() {
  page++;
  $('banner').hidden = true;
  try {
    const me = await api('GET', '/v1/me');
    $('who').title = me.email ?? me.name;
    $('account').hidden = false;
    $('waiting').hidden = me.approved;
    $('adminlink').hidden = !me.admin;
    const run = /^#\/run\/([0-9a-f]{16})$/.exec(location.hash)?.[1];
    window.scrollTo(0, 0);
    const usage = /^#\/usage(?:\/(\d{4}-\d{2}))?$/.exec(location.hash);
    const admin = /^#\/admin(?:\/(developers|hosts|phones|tests|usage|run|host))?(?:\/([0-9a-f]{16}|\d{4}-\d{2}))?$/.exec(location.hash);
    if (admin && !me.admin) throw new ApiError(404, 'Not found');
    await (admin ? (admin[1] === 'run' ? runPage(admin[2], true) : admin[1] === 'host' ? adminHost(admin[2]) : adminPage(admin[1] ?? 'developers', admin[2])) : run ? runPage(run) : location.hash === '#/keys' ? keysPage() : location.hash === '#/account' ? accountPage(me) : usage ? usagePage(usage[1]) : homePage());
  } catch (e) {
    if (e.status === 401) signInPage(location.hash === '#/signup');
    else if (e.status === 404) main.replaceChildren(h('h1', {}, location.hash.startsWith('#/admin') ? 'Not found' : 'Test not found'), h('p', {}, h('a', { href: '#/' }, 'All tests')));
    else main.replaceChildren(h('h1', {}, 'Something went wrong'), h('p', {}, e.message), h('button', { type: 'button', onclick: open }, 'Try again'));
  }
}

/** Sign in, or with `creating` make an account. Both end signed in, on the page that was asked for. */
function signInPage(creating = false) {
  page++;
  document.title = `${creating ? 'Create an account' : 'Sign in'} · AndroTesting`;
  $('account').hidden = true;
  $('waiting').hidden = true;
  const email = h('input', { type: 'email', id: 'email', autocomplete: 'username', required: true, spellcheck: false, maxLength: 254 });
  const password = h('input', {
    type: 'password', id: 'password', required: true, maxLength: 200,
    autocomplete: creating ? 'new-password' : 'current-password', minLength: creating ? 10 : 1,
  });
  const error = h('p', { className: 'bad', role: 'alert', hidden: true });
  const button = h('button', { className: 'main' }, creating ? 'Create account' : 'Sign in');
  main.replaceChildren(h('section', { className: 'signin' },
    h('h1', {}, creating ? 'Create an account' : 'Sign in'),
    h('p', { className: 'soft' }, 'Test your app on real Android phones.'),
    h('form', {
      onsubmit: async (e) => {
        e.preventDefault();
        button.disabled = true;
        error.hidden = true;
        try {
          await api('POST', creating ? '/v1/signup' : '/v1/session', { email: email.value, password: password.value });
          open();
        } catch (err) {
          error.textContent = err.message;
          error.hidden = false;
          button.disabled = false;
          password.focus();
        }
      },
    },
    h('div', {}, h('label', { htmlFor: 'email' }, 'Email'), email),
    h('div', {}, h('label', { htmlFor: 'password' }, 'Password'), password,
      creating && h('p', { className: 'hint small soft' }, 'At least 10 characters.')),
    error, button),
    h('p', { className: 'switch soft' }, creating ? 'Have an account? ' : 'New here? ',
      h('button', { type: 'button', className: 'link', onclick: () => signInPage(!creating) }, creating ? 'Sign in' : 'Create an account'))));
  email.focus();
}

// --- your account

function accountPage(me) {
  document.title = 'Account · AndroTesting';
  const current = h('input', { type: 'password', id: 'current', autocomplete: 'current-password', required: true, maxLength: 200 });
  const fresh = h('input', { type: 'password', id: 'fresh', autocomplete: 'new-password', required: true, minLength: 10, maxLength: 200 });
  const result = h('p', { role: 'status', hidden: true });
  const button = h('button', { className: 'main' }, 'Change password');
  main.replaceChildren(h('section', { className: 'account-page' },
    h('a', { href: '#/' }, 'All tests'),
    h('h1', { className: 'gap' }, 'Account'),
    h('p', {}, h('span', { className: 'soft' }, 'Email: '), me.email ?? 'none (this account uses an API key only)'),
    h('p', {}, h('span', { className: 'soft' }, 'Status: '), me.approved ? 'approved to run tests' : 'waiting for approval'),
    me.email && h('form', {
      className: 'card',
      onsubmit: async (e) => {
        e.preventDefault();
        button.disabled = true;
        result.hidden = true;
        try {
          await api('PUT', '/v1/password', { current: current.value, password: fresh.value });
          current.value = fresh.value = '';
          result.className = 'good';
          result.textContent = 'Password changed. Other browsers signed in to this account were signed out.';
        } catch (err) {
          if (err.status === 401) return signInPage();
          result.className = 'bad';
          result.textContent = err.message;
        }
        result.hidden = false;
        button.disabled = false;
      },
    },
    h('h2', {}, 'Change password'),
    h('div', {}, h('label', { htmlFor: 'current' }, 'Current password'), current),
    h('div', {}, h('label', { htmlFor: 'fresh' }, 'New password'), fresh, h('p', { className: 'hint small soft' }, 'At least 10 characters.')),
    result, button)));
}

// --- home: start a test, see the recent ones

const STEPS = [
  ['Type', 'type "text" into "field"', 'text'], ['Tap', 'tap "button"', 'button'], ['Check', 'check "text" is visible', 'text'],
  ['Check it’s gone', 'check "text" is not visible', 'text'], ['Wait', 'wait 2 seconds', '2'], ['Screenshot', 'screenshot', ''],
];
const draft = {
  get: () => { try { return JSON.parse(localStorage.getItem('draft')) ?? {}; } catch { return {}; } },
  set: (d) => { try { localStorage.setItem('draft', JSON.stringify(d)); } catch { /* private window */ } },
};

async function homePage() {
  const mine = page;
  document.title = 'AndroTesting';
  const saved = draft.get();

  const apps = h('select', { id: 'app', onchange: changed });
  const uploadNote = h('p', { className: 'small verdict', role: 'status' });
  const bar = h('progress', { max: 1, hidden: true, 'aria-label': 'Upload progress' });
  const file = h('input', { type: 'file', id: 'file', accept: '.apk', onchange: () => { if (file.files[0]) upload(file.files[0]); file.value = ''; } });
  const drop = h('div', {
    className: 'drop',
    ondragover: (e) => { e.preventDefault(); drop.classList.add('over'); },
    ondragleave: () => drop.classList.remove('over'),
    ondrop: (e) => { e.preventDefault(); drop.classList.remove('over'); if (e.dataTransfer.files[0]) upload(e.dataTransfer.files[0]); },
  }, file, h('label', { htmlFor: 'file' }, 'Upload an APK'), ' or drop it here');
  const playLink = h('input', { id: 'playlink', type: 'url', placeholder: 'https://play.google.com/store/apps/details?id=…', spellcheck: false,
    onkeydown: (e) => { if (e.key === 'Enter') { e.preventDefault(); addPlay(); } } });
  const playBox = h('div', { className: 'playlink' }, h('label', { htmlFor: 'playlink', className: 'small' }, 'Or an app on Google Play: paste its link'),
    h('div', { className: 'row' }, playLink, h('button', { type: 'button', onclick: addPlay }, 'Add')));

  const script = h('textarea', { id: 'script', spellcheck: false, wrap: 'off', autocapitalize: 'off', value: saved.script ?? 'open app\n', oninput: changed });
  script.setAttribute('aria-describedby', 'verdict');
  const gutter = h('div', { className: 'gutter', ariaHidden: 'true' });
  script.addEventListener('scroll', () => { gutter.scrollTop = script.scrollTop; });
  const verdict = h('p', { className: 'small verdict', id: 'verdict', role: 'status' });

  const phones = h('select', { id: 'phone', onchange: changed });
  const phoneNote = h('p', { className: 'small soft verdict' });
  const keep = h('select', { id: 'keep', onchange: changed }, KEEP_CHOICES.map(([v, t]) => h('option', { value: v }, t)));
  keep.value = KEEP_DEFAULT;
  const keepHours = h('input', { type: 'number', id: 'keephours', min: 1, max: 720, step: 1, value: '24', oninput: changed });
  const keepOther = h('div', { className: 'row keepother', hidden: true }, keepHours, h('label', { htmlFor: 'keephours', className: 'unit' }, 'hours, up to 720'));
  const keepNote = h('p', { className: 'small soft verdict' });
  const keepBox = h('div', {}, h('label', { htmlFor: 'keep' }, 'Keep the app on the phone'), keep, keepOther, keepNote);
  const phoneBox = h('div', {}, h('label', { htmlFor: 'phone' }, 'Phone'), phones, phoneNote);
  const keptList = h('div', {});
  let keptApps = [];
  let allPhones = [];
  let uploaded = [];
  const error = h('p', { className: 'bad', role: 'alert', hidden: true });
  const start = h('button', { className: 'main', type: 'button', onclick: run }, 'Run test');
  const list = h('div', {});
  let uploading = false;

  main.replaceChildren(
    h('section', { className: 'card' }, h('h2', {}, 'New test'), h('div', { className: 'composer' },
      h('div', {},
        h('label', { htmlFor: 'script' }, 'Script, one step per line'),
        h('div', { className: 'editor' }, gutter, script),
        h('div', { className: 'inserts' }, h('span', { className: 'small soft' }, 'Add a step:'),
          STEPS.map(([name, text, select]) => h('button', { type: 'button', onclick: () => insert(text, select) }, name))),
        verdict),
      h('div', { className: 'side' },
        h('div', {}, h('label', { htmlFor: 'app' }, 'App'), apps, drop, playBox, bar, uploadNote),
        phoneBox, keepBox,
        error, start))),
    keptList,
    h('section', { className: 'recent' }, h('h2', {}, 'Recent tests'), list));

  keptApps = await api('GET', '/v1/installs');
  fillApps(await api('GET', '/v1/apps'), saved.app);
  fillPhones(await api('GET', '/v1/phones'), saved.phone);
  showKept();
  if (mine !== page) return;
  changed();

  let shown = '';
  let tick = 0;
  await keepDoing(async () => {
    const runs = await api('GET', '/v1/runs');
    if (tick++ % 5 === 0) {
      fillPhones(await api('GET', '/v1/phones'), phones.value);
      const k = await api('GET', '/v1/installs');
      if (JSON.stringify(k) !== JSON.stringify(keptApps)) {
        keptApps = k;
        if (!keptList.contains(document.activeElement) && document.activeElement !== apps) { fillApps(null, apps.value); showKept(); }
      }
    }
    if (mine !== page) return false;
    const now = JSON.stringify(runs) + Math.floor(Date.now() / 60_000);
    if (now === shown) return; // leaves focus and text selection alone
    shown = now;
    const focused = list.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
    list.replaceChildren(runs.length ? h('ul', { className: 'runs' }, runs.map(row))
      : h('p', { className: 'empty soft' }, 'No tests yet. Upload an app, write a few steps and press Run test.'));
    if (focused) list.querySelector(`a[href="${focused}"]`)?.focus();
  }, 3000);

  function row(r) {
    const detail = r.outcome === 'PASSED' || !r.message ? r.phone?.model ?? '' : sentence(firstLine(r.message));
    return h('li', {}, h('a', { href: `#/run/${r.id}` }, badge(r),
      h('span', { className: 'clip' }, h('span', { className: 'name' }, r.appName), detail && h('span', { className: 'soft' }, `  ${detail}`)),
      h('span', { className: 'small soft' }, ago(r.created))));
  }

  /** Uploaded apps, then apps kept on a phone: choosing one of those runs the test on that copy. */
  function fillApps(all, selected) {
    if (all) uploaded = all;
    const kept = keptApps.filter((k) => k.status === 'kept');
    apps.replaceChildren(
      ...(uploaded.length ? uploaded.map((a) => h('option', { value: a.id }, a.play ? `${a.name} (Google Play)` : `${a.name} (${ago(a.created)})`)) : [h('option', { value: '' }, 'No app uploaded yet')]),
      ...(kept.length ? [h('optgroup', { label: 'Kept on a phone: test the copy there' },
        kept.map((k) => h('option', { value: `kept:${k.id}` }, `${k.appName} on ${k.phone.model}, until ${when(k.expires)}`)))] : []));
    apps.disabled = !uploaded.length && !kept.length;
    if ([...apps.options].some((o) => o.value === selected)) apps.value = selected;
  }

  function showKept() {
    const shown = keptApps.filter((k) => k.status !== 'removed' || Date.now() - k.removed < 24 * 3600_000);
    keptList.replaceChildren(shown.length ? h('section', { className: 'recent' }, h('h2', {}, 'Apps kept on phones'),
      h('ul', { className: 'runs keys' }, shown.map((k) => h('li', {},
        h('span', { className: 'name clip' }, k.appName),
        h('span', { className: 'small soft' }, keptText(k)),
        k.status === 'kept' ? h('span', { className: 'actions' },
          h('button', { type: 'button', onclick: () => { apps.value = `kept:${k.id}`; changed(); script.focus(); } }, 'Test it'),
          h('button', { type: 'button', onclick: async (e) => { if (await uninstallKept(e, k)) { keptApps = await api('GET', '/v1/installs'); fillApps(null, apps.value); showKept(); changed(); } } }, 'Uninstall'))
          : h('span', {})))))
      : '');
  }

  function fillPhones(all, selected = '') {
    allPhones = all;
    const words = { ready: 'ready', busy: 'busy', away: 'away' };
    const versions = [...new Set(all.map((p) => p.android))];
    phones.replaceChildren(
      h('option', { value: '' }, 'Any phone'),
      ...(versions.length ? [h('optgroup', { label: 'Android version' }, versions.map((v) => h('option', { value: `v${v}` }, `Any with Android ${v}`)))] : []),
      ...(all.length ? [h('optgroup', { label: 'One phone' }, all.map((p) => h('option', { value: p.id }, `${p.model}, Android ${p.android} (${words[p.status]})`)))] : []));
    phones.value = selected;
    if (phones.selectedIndex < 0) phones.value = '';
    const ready = all.filter((p) => p.status === 'ready').length;
    phoneNote.textContent = !all.length ? 'No phone has joined yet.'
      : ready ? `${plural(ready, 'phone')} ready now.` : 'No phone is free right now. Your test will wait for one.';
  }

  function insert(text, select) {
    const at = script.value.indexOf('\n', script.selectionEnd);
    const end = at < 0 ? script.value.length : at;
    const lineStart = script.value.lastIndexOf('\n', end - 1) + 1;
    const blank = !script.value.slice(lineStart, end).trim();
    const from = blank ? lineStart : end;
    script.setRangeText((blank ? '' : '\n') + text, from, end);
    const offset = from + (blank ? 0 : 1) + (select ? text.indexOf(select) : text.length);
    script.focus();
    script.setSelectionRange(offset, offset + select.length);
    changed();
  }

  function changed() {
    const problem = scriptError(script.value);
    const wrong = Number(/^Line (\d+)/.exec(problem ?? '')?.[1]);
    gutter.replaceChildren(...script.value.split('\n').map((_, i) => h('span', { className: i + 1 === wrong ? 'wrong' : '' }, String(i + 1))));
    gutter.scrollTop = script.scrollTop;
    verdict.textContent = problem ?? 'The script looks fine.';
    verdict.className = `small verdict ${problem ? 'bad' : 'soft'}`;
    const onKept = apps.value.startsWith('kept:');
    phoneBox.hidden = onKept; // a kept copy runs on its own phone
    keepBox.hidden = onKept;
    keepOther.hidden = keep.value !== 'custom';
    const keeping = !onKept && keep.value !== '';
    const keepers = allPhones.filter((p) => p.keepsApps).length;
    keepNote.textContent = !keeping ? 'Choose a time to test apps that work in the background, such as step counters.'
      : keepers ? `Only phones whose owners allow it keep apps (${plural(keepers, 'phone')}). The app goes when the time is up, when you uninstall it, or when the phone’s owner removes it.`
        : 'No phone allows apps to stay right now.';
    const hoursOk = keep.value !== 'custom' || (Number.isInteger(Number(keepHours.value)) && keepHours.value >= 1 && keepHours.value <= 720);
    start.disabled = uploading || !!problem || !apps.value || !hoursOk;
    draft.set({ script: script.value, app: apps.value, phone: phones.value });
  }

  async function addPlay() {
    if (!playLink.value.trim()) return playLink.focus();
    uploadNote.className = 'small soft verdict';
    try {
      const a = await api('POST', '/v1/apps/play', { link: playLink.value });
      playLink.value = '';
      uploadNote.textContent = `${a.name} is added. The phone that runs the test installs it from Google Play, so it must be free and available there.`;
      fillApps(await api('GET', '/v1/apps'), a.id);
    } catch (e) {
      if (e.status === 401) return signInPage();
      uploadNote.className = 'small bad verdict';
      uploadNote.textContent = e.message;
    }
    changed();
  }

  function upload(f) {
    if (uploading) return;
    uploading = true;
    bar.hidden = false;
    bar.value = 0;
    uploadNote.className = 'small soft verdict';
    uploadNote.textContent = `Uploading ${f.name}…`;
    changed();
    const x = new XMLHttpRequest(); // fetch cannot report upload progress
    x.open('POST', `/v1/apps?name=${encodeURIComponent(f.name)}`);
    x.setRequestHeader('X-AndroTesting', '1');
    x.upload.onprogress = (e) => { if (e.lengthComputable) bar.value = e.loaded / e.total; };
    x.onloadend = async () => {
      let reply = {};
      try { reply = JSON.parse(x.responseText); } catch { /* no reply */ }
      uploading = false;
      bar.hidden = true;
      // 201 is a new app; 200 means the server already had this exact file and reused it.
      if (x.status === 201 || x.status === 200) {
        uploadNote.textContent = x.status === 201 ? `${f.name} is uploaded.` : `${f.name} was uploaded before, so that copy is used.`;
        try { fillApps(await api('GET', '/v1/apps'), reply.id); } catch { uploadNote.textContent += ' Reload the page to use it.'; }
      } else {
        uploadNote.className = 'small bad verdict';
        uploadNote.textContent = reply.error ? sentence(reply.error)
          : x.status === 0 ? 'The upload was cut off. Check your connection and try again.' : `The server answered ${x.status}. Try again.`;
      }
      changed();
    };
    x.send(f);
  }

  async function run() {
    start.disabled = true;
    error.hidden = true;
    const p = phones.value;
    try {
      const kept = apps.value.startsWith('kept:') ? apps.value.slice(5) : null;
      const minutes = keep.value === 'custom' ? Number(keepHours.value) * 60 : keep.value ? Number(keep.value) : null;
      const r = await api('POST', '/v1/runs', kept ? { install: kept, script: script.value } : {
        app: apps.value, script: script.value, keepMinutes: minutes,
        phone: p && !p.startsWith('v') ? p : null, android: p.startsWith('v') ? Number(p.slice(1)) : null,
      });
      location.hash = `#/run/${r.id}`;
    } catch (e) {
      if (e.status === 401) return signInPage();
      error.textContent = e.message;
      error.hidden = false;
      changed();
    }
  }
}

// --- usage: the testing time that is billed

/** A length of time in the largest fitting unit: 45 min, 6 h, 3 days. */
function duration(ms) {
  if (!ms) return '0 h';
  const f = (n, unit) => `${n.toLocaleString(LANG, { maximumFractionDigits: 1 })} ${unit}`;
  if (ms < 3600_000) return f(Math.round(ms / 60_000), 'min');
  if (ms < 48 * 3600_000) return f(ms / 3600_000, 'h');
  return f(ms / 86_400_000, 'days');
}

const minutes = (ms) => `${(ms / 60_000).toLocaleString(LANG, { maximumFractionDigits: 1 })} min`;
const monthName = (m) => new Date(`${m}-01T00:00:00Z`).toLocaleDateString(LANG, { month: 'long', year: 'numeric', timeZone: 'UTC' });
const shiftMonth = (m, by) => { const d = new Date(`${m}-01T00:00:00Z`); d.setUTCMonth(d.getUTCMonth() + by); return d.toISOString().slice(0, 7); };

async function usagePage(month = new Date().toISOString().slice(0, 7)) {
  const u = await api('GET', `/v1/usage?month=${month}`);
  const thisMonth = new Date().toISOString().slice(0, 7);
  document.title = `Usage, ${monthName(month)} · AndroTesting`;
  const top = Math.max(1, ...u.days.map((d) => d.ms));
  main.replaceChildren(
    h('a', { href: '#/' }, 'All tests'),
    h('div', { className: 'head' }, h('h1', {}, `Usage in ${monthName(month)}`),
      h('nav', { className: 'actions', 'aria-label': 'Month' },
        h('a', { className: 'button', href: `#/usage/${shiftMonth(month, -1)}` }, 'Earlier month'),
        month < thisMonth && h('a', { className: 'button', href: `#/usage/${shiftMonth(month, 1)}` }, 'Later month'))),
    h('div', { className: 'totals' },
      h('div', { className: 'card' }, h('div', { className: 'big' }, minutes(u.ms)), h('div', { className: 'soft' }, 'of phone time')),
      h('div', { className: 'card' }, h('div', { className: 'big' }, String(u.tests)), h('div', { className: 'soft' }, u.tests === 1 ? 'test' : 'tests')),
      h('div', { className: 'card' }, h('div', { className: 'big' }, duration(u.keptMs)), h('div', { className: 'soft' }, 'apps kept on phones'))),
    h('p', { className: 'soft small' }, 'Counted: the time phones spent running tests that passed or failed, and tests you cancelled while they ran. Not counted: tests that could not run, or that a phone dropped. Times are rounded up to whole seconds. Days are in UTC. Apps kept on phones count from the end of their test until they are removed, you uninstall them, or their time is up, and are shown apart.'),
    u.days.length ? h('table', { className: 'days' },
      h('thead', {}, h('tr', {}, h('th', { scope: 'col' }, 'Day'), h('th', { scope: 'col' }, 'Tests'), h('th', { scope: 'col' }, 'Time'), h('th', { scope: 'col', className: 'barcell' }, h('span', { className: 'sr' }, 'Share')))),
      h('tbody', {}, u.days.map((d) => h('tr', {},
        h('td', {}, new Date(`${d.day}T00:00:00Z`).toLocaleDateString(LANG, { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })),
        h('td', {}, String(d.tests)), h('td', {}, minutes(d.ms)),
        h('td', { className: 'barcell', ariaHidden: 'true' }, h('span', { className: 'bar', style: `width: ${(100 * d.ms) / top}%` }))))))
      : h('p', { className: 'empty soft' }, 'No testing time this month.'));
}

// --- API keys, for the command-line tool and build servers

async function keysPage() {
  document.title = 'API keys · AndroTesting';
  const name = h('input', { id: 'keyname', maxLength: 60, required: true, placeholder: 'For example: build server' });
  const error = h('p', { className: 'bad', role: 'alert', hidden: true });
  const fresh = h('div', { role: 'status' });
  const list = h('div', {});
  main.replaceChildren(
    h('a', { href: '#/' }, 'All tests'),
    h('h1', { className: 'gap' }, 'API keys'),
    h('p', { className: 'soft' }, 'A key lets the command-line tool or a build server start tests and read results as you. Give each place its own key, so you can delete one without stopping the others.'),
    h('form', {
      className: 'card newkey',
      onsubmit: async (e) => {
        e.preventDefault();
        error.hidden = true;
        try {
          const k = await api('POST', '/v1/keys', { name: name.value });
          name.value = '';
          show(k);
          await refresh();
        } catch (err) {
          if (err.status === 401) return signInPage();
          error.textContent = err.message;
          error.hidden = false;
        }
      },
    }, h('div', {}, h('label', { htmlFor: 'keyname' }, 'New key'), name), h('button', { className: 'main' }, 'Create key'), error),
    fresh, list);
  await refresh();

  function show(k) {
    const value = h('input', { value: k.key, readOnly: true, className: 'secret', 'aria-label': 'The new key', onfocus: (e) => e.target.select() });
    const copy = h('button', { type: 'button', onclick: async () => {
      try { await navigator.clipboard.writeText(k.key); copy.textContent = 'Copied'; } catch { value.focus(); }
    } }, 'Copy');
    fresh.replaceChildren(h('div', { className: 'card fresh' },
      h('p', {}, h('strong', {}, `Here is “${k.name}”. Copy it now: it won’t be shown again.`)),
      h('div', { className: 'row' }, value, copy)));
    value.focus();
  }

  async function refresh() {
    const keys = await api('GET', '/v1/keys');
    list.replaceChildren(keys.length ? h('ul', { className: 'runs keys' }, keys.map((k) => h('li', {},
      h('span', { className: 'name clip' }, k.name),
      h('span', { className: 'small soft' }, `made ${ago(k.created)} · ${k.lastUsed ? `last used ${ago(k.lastUsed)}` : 'never used'}`),
      h('button', { type: 'button', onclick: (e) => remove(e, k) }, 'Delete'))))
      : h('p', { className: 'empty soft' }, 'You have no keys. You can still use this website.'));
  }

  async function remove(event, k) {
    if (!confirm(`Delete “${k.name}”? Anything using it stops working at once.`)) return;
    event.target.disabled = true;
    try {
      await api('DELETE', `/v1/keys/${k.id}`);
      fresh.replaceChildren();
      await refresh();
    } catch (e) {
      event.target.disabled = false;
      $('banner').textContent = e.message;
      $('banner').hidden = false;
    }
  }
}

// --- one test

/** One test. `admin`: any developer's test, seen from the admin page, without the developer's buttons. */
async function runPage(id, admin = false) {
  const mine = page;
  const base = admin ? `/v1/admin/runs/${id}` : `/v1/runs/${id}`;
  let shown = '';
  main.replaceChildren(h('p', { className: 'soft' }, 'Loading…'));
  await keepDoing(async () => {
    const r = await api('GET', base);
    if (mine !== page) return false;
    const now = JSON.stringify(r);
    if (now !== shown) { shown = now; draw(r); }
    return r.status !== 'finished' || r.kept?.status === 'removing';
  }, 1500);

  function draw(r) {
    document.title = `${LABELS[r.outcome ?? r.status][0]} · ${r.appName}`;
    const live = r.status !== 'finished';
    const shots = r.steps.filter((s) => s.screenshot);
    const facts = [
      admin && `for ${r.developer.email ?? r.developer.name}`,
      r.phone && `${r.phone.model}, Android ${r.phone.android}`,
      r.testMs !== null && `test took ${seconds(r.testMs)}`,
      `started ${ago(r.created)}`,
    ].filter(Boolean).join(' · ');
    main.replaceChildren(
      h('a', { href: admin ? '#/admin/tests' : '#/' }, admin ? 'Admin: all tests' : 'All tests'),
      h('div', { className: 'head' }, h('h1', {}, r.appName), h('span', { role: 'status' }, badge(r)),
        h('div', { className: 'actions' }, live
          ? h('button', { type: 'button', onclick: (e) => act(e, () => api('POST', `${base}/cancel`).then(open)) }, 'Cancel test')
          : admin ? null : [h('button', { type: 'button', onclick: () => edit(r) }, 'Edit script'),
            h('button', { type: 'button', onclick: (e) => act(e, () => again(r)) }, 'Run again')])),
      h('p', { className: 'facts soft' }, facts),
      r.install ? h('p', { className: 'keptline' }, 'Ran on the copy kept from ', h('a', { href: `#/${admin ? 'admin/run' : 'run'}/${r.install}` }, 'an earlier test'), '.') : '',
      r.keepMs > 0 ? h('p', { className: 'keptline' }, r.kept ? keptText(r.kept)
        : live ? `The app stays on the phone for ${duration(r.keepMs)} after this test, if it passes or fails.`
          : 'The app was not kept: the test did not run to the end.',
        !admin && r.kept?.status === 'kept' && [' ',
          h('button', { type: 'button', onclick: () => { draft.set({ ...draft.get(), app: `kept:${r.kept.id}` }); location.hash = '#/'; } }, 'Test it again'), ' ',
          h('button', { type: 'button', onclick: async (e) => { if (await uninstallKept(e, r.kept)) open(); } }, 'Uninstall')]) : '',
      h('div', { className: `result ${shots.length ? '' : 'plain'}` },
        h('div', {},
          live && h('p', {}, r.status === 'queued'
            ? 'No phone has taken this test yet. It starts by itself as soon as one is free and unlocked.'
            : 'The phone is running your test. The steps and screenshots appear here when it ends.'),
          r.outcome && r.outcome !== 'PASSED' && r.outcome !== 'CANCELLED' && h('div', { className: 'why' },
            h('p', {}, sentence(firstLine(r.message))),
            r.message.includes('\n') && h('pre', {}, r.message.split('\n').slice(1).join('\n'))),
          r.steps.length ? [h('h2', {}, 'Steps'), steps(r)] : [h('h2', {}, 'Script'), h('pre', { className: 'card' }, r.script)]),
        shots.length ? h('div', {}, shots.map((s) => {
          const src = `${base}/screenshots/${s.screenshot}`;
          return h('figure', {}, h('a', { href: src, target: '_blank' }, h('img', { src, alt: `The app’s screen at line ${s.line}` })),
            h('figcaption', { className: 'small soft' }, s.ok ? `Line ${s.line}` : `Line ${s.line}, when it failed`));
        })) : null));
  }

  /** The steps that ran, then the ones after a failure that never did. */
  function steps(r) {
    const last = r.steps.at(-1).line;
    const rest = r.script.split(/\r\n|\n|\r/).map((raw, i) => ({ line: i + 1, step: raw.trim().replace(/^-/, '').trim() }))
      .filter((s) => s.line > last && s.step && !s.step.startsWith('#'));
    return h('ol', { className: 'steps' },
      r.steps.map((s) => h('li', { className: s.ok ? '' : 'failed' }, h('span', { className: 'mark' }, s.ok ? 'Pass' : 'Fail'),
        h('code', {}, String(s.step)), h('span', { className: 'small soft' }, Number.isFinite(s.ms) ? seconds(s.ms) : ''))),
      rest.map((s) => h('li', { className: 'skipped' }, h('span', { className: 'mark' }, 'Not run'), h('code', {}, s.step), h('span'))));
  }

  async function act(event, work) {
    event.target.disabled = true;
    try { await work(); } catch (e) {
      event.target.disabled = false;
      $('banner').textContent = e.message;
      $('banner').hidden = false;
    }
  }

  async function again(r) {
    const n = await api('POST', '/v1/runs', r.install ? { install: r.install, script: r.script }
      : { app: r.app, script: r.script, ...r.wanted, keepMinutes: r.keepMs ? r.keepMs / 60_000 : null });
    location.hash = `#/run/${n.id}`;
  }

  function edit(r) {
    draft.set({ script: r.script, app: r.install ? `kept:${r.install}` : r.app, phone: r.wanted.phone ?? (r.wanted.android ? `v${r.wanted.android}` : '') });
    location.hash = '#/';
  }
}

// --- admin: accounts, phones, everyone's tests and the month's totals

const ADMIN_TABS = [['developers', 'Developers'], ['hosts', 'Hosts'], ['phones', 'Phones'], ['tests', 'Tests'], ['usage', 'Usage']];

async function adminPage(tab, arg) {
  const mine = page;
  document.title = `Admin: ${ADMIN_TABS.find((t) => t[0] === tab)[1]} · AndroTesting`;
  const body = h('div', {});
  main.replaceChildren(
    h('h1', {}, 'Admin'),
    h('nav', { className: 'tabs', 'aria-label': 'Admin' }, ADMIN_TABS.map(([t, name]) =>
      h('a', { href: `#/admin/${t}`, ...(t === tab ? { 'aria-current': 'page' } : {}) }, name))),
    body);
  const tables = { developers: adminDevelopers, hosts: adminHosts, phones: adminPhones, tests: adminTests, usage: adminUsage };
  await tables[tab](body, arg, mine);
}

/** Runs an admin action from a button or list; shows any error in the banner. */
async function adminAct(event, work) {
  event.target.disabled = true;
  try { await work(); } catch (e) {
    $('banner').textContent = e.message;
    $('banner').hidden = false;
  } finally { event.target.disabled = false; }
}

/** Leaves a form alone while someone is using it: refreshes only when nothing in `box` has focus. */
const idle = (box) => !box.contains(document.activeElement) || document.activeElement === document.body;

/** A table that scrolls sideways on a phone instead of squeezing. */
const table = (heads, rows) => h('div', { className: 'scroll' }, h('table', { className: 'days admin' },
  h('thead', {}, h('tr', {}, heads.map((x) => h('th', { scope: 'col' }, x)))), h('tbody', {}, rows)));

async function adminDevelopers(body, _, mine) {
  const fresh = h('div', { role: 'status' });
  const list = h('div', {});
  body.replaceChildren(fresh, list);
  let shown = '';
  await keepDoing(async () => {
    const all = await api('GET', '/v1/admin/developers');
    if (mine !== page) return false;
    const now = JSON.stringify(all) + Math.floor(Date.now() / 60_000);
    if (now === shown || !idle(list)) return;
    shown = now;
    draw(all);
  }, 5000);

  function draw(all) {
    const waiting = all.filter((d) => !d.approved && !d.lastTest && d.email);
    list.replaceChildren(
      waiting.length ? h('section', { className: 'recent' }, h('h2', {}, `Waiting for approval (${waiting.length})`),
        h('ul', { className: 'runs keys' }, waiting.map((d) => h('li', {},
          h('span', { className: 'name clip' }, d.email),
          h('span', { className: 'small soft' }, `signed up ${ago(d.created)}`),
          h('span', { className: 'actions' }, h('button', { type: 'button', className: 'main small-main', onclick: (e) => setApproved(e, d, true) }, 'Approve')))))) : '',
      h('section', { className: 'recent' }, h('h2', {}, `All developers (${all.length})`),
        table(['Developer', 'Status', 'This month', 'Apps', 'Kept apps', 'Phones set aside', 'Last test', ''], all.map((d) => h('tr', {},
          h('td', {}, h('div', { className: 'name' }, d.email ?? d.name), h('div', { className: 'small soft' }, `${d.email ? d.name : 'API key only'} · joined ${ago(d.created)}`)),
          h('td', {}, h('span', { className: `badge ${d.approved ? 'pass' : 'wait'}` }, d.approved ? 'Approved' : d.lastTest ? 'Suspended' : 'Waiting'),
            d.admin ? h('span', { className: 'badge' }, 'Admin') : ''),
          h('td', {}, `${minutes(d.ms)}`, h('div', { className: 'small soft' }, plural(d.tests, 'test'))),
          h('td', {}, String(d.apps)),
          h('td', {}, String(d.keptApps)),
          h('td', {}, d.phones.length ? h('a', { href: '#/admin/phones' }, String(d.phones.length)) : '—'),
          h('td', {}, d.lastTest ? ago(d.lastTest) : 'never', d.waiting ? h('div', { className: 'small soft' }, `${d.waiting} not finished`) : ''),
          h('td', { className: 'buttons' },
            h('button', { type: 'button', onclick: (e) => setApproved(e, d, !d.approved) }, d.approved ? 'Suspend' : 'Approve'),
            d.email ? h('button', { type: 'button', onclick: (e) => reset(e, d) }, 'New password') : ''))))));
  }

  async function setApproved(e, d, approved) {
    if (!approved && !confirm(`Suspend ${d.email ?? d.name}? They can still sign in, but cannot upload apps or start tests until approved again.`)) return;
    e.target.disabled = true;
    await adminAct(e, () => api('PUT', `/v1/admin/developers/${d.id}/approved`, { approved }));
    shown = '';
    draw(await api('GET', '/v1/admin/developers'));
  }

  async function reset(e, d) {
    if (!confirm(`Give ${d.email} a new password? Their current one stops working and they are signed out everywhere.`)) return;
    const { password } = await api('POST', `/v1/admin/developers/${d.id}/password`);
    showSecret(fresh, `New password for ${d.email}. Pass it on privately; they can change it under Account. It won’t be shown again.`, password);
  }
}

function showSecret(box, text, value) {
  const field = h('input', { value, readOnly: true, className: 'secret', 'aria-label': text, onfocus: (e) => e.target.select() });
  const copy = h('button', { type: 'button', onclick: async () => {
    try { await navigator.clipboard.writeText(value); copy.textContent = 'Copied'; } catch { field.focus(); }
  } }, 'Copy');
  box.replaceChildren(h('div', { className: 'card fresh' }, h('p', {}, h('strong', {}, text)), h('div', { className: 'row' }, field, copy)));
  field.focus();
}

/** Phone owners who signed in with Google in the host app. Until approved, their phones get no tests. */
async function adminHosts(body, _, mine) {
  const list = h('div', {});
  body.replaceChildren(h('p', { className: 'soft' }, 'Phone owners who signed in with Google in the host app. Their phones get tests, and they can cash out, once you approve them. '
    + 'Their phones test only apps from Google Play until you allow them private apps: apps that developers upload, which Google has not reviewed.'), list);
  let shown = '';
  await keepDoing(async () => {
    const all = await api('GET', '/v1/admin/hosts');
    if (mine !== page) return false;
    const now = JSON.stringify(all) + Math.floor(Date.now() / 60_000);
    if (now === shown || !idle(list)) return;
    shown = now;
    draw(all);
  }, 5000);

  function draw(all) {
    list.replaceChildren(all.length ? table(['Host', 'Status', 'Apps', 'Phones', 'Balance'], all.map((o) => h('tr', {},
      h('td', {}, h('div', { className: 'name' }, o.email), h('div', { className: 'small soft' }, `${o.name ? `${o.name} · ` : ''}signed up ${ago(o.created)}`)),
      h('td', {}, h('span', { className: `badge ${o.approved ? 'pass' : 'wait'}` }, o.approved ? 'Approved' : 'Not approved'), ' ',
        h('button', { type: 'button', className: o.approved ? '' : 'main small-main', onclick: (e) => approve(e, o) }, o.approved ? 'Suspend' : 'Approve')),
      h('td', {}, h('span', { className: `badge ${o.privateApps ? 'wait' : 'pass'}` }, o.privateApps ? 'Private apps too' : 'Google Play only'), ' ',
        h('button', { type: 'button', onclick: (e) => privateApps(e, o) }, o.privateApps ? 'Google Play only' : 'Allow private apps')),
      h('td', {}, o.phones.map((p) => h('div', {}, h('a', { href: `#/admin/host/${p.id}` }, p.model),
        h('span', { className: 'small soft' }, ` Android ${p.android} · ${p.online ? 'online' : p.setUp ? 'away' : 'setup not finished'}`)))),
      h('td', {}, money(o.balance, 'USD')))))
      : h('p', { className: 'empty soft' }, 'No host has signed in yet.'));
  }

  async function approve(e, o) {
    if (o.approved && !confirm(`Suspend ${o.email}? Their phones get no new tests, and they cannot cash out, until approved again.`)) return;
    await adminAct(e, () => api('PUT', `/v1/admin/hosts/${o.id}/approved`, { approved: !o.approved }));
    shown = '';
    draw(await api('GET', '/v1/admin/hosts'));
  }

  async function privateApps(e, o) {
    if (!o.privateApps && !confirm(`Allow private apps for ${o.email}? Their phones will also test apps that developers upload, which Google has not reviewed. Do this only if they asked you to.`)) return;
    await adminAct(e, () => api('PUT', `/v1/admin/hosts/${o.id}/private-apps`, { allowed: !o.privateApps }));
    shown = '';
    draw(await api('GET', '/v1/admin/hosts'));
  }
}

async function adminPhones(body, _, mine) {
  const list = h('div', {});
  body.replaceChildren(
    h('p', { className: 'soft' }, 'Phones that joined, and what they worked this month. Set a phone aside for one developer: only their tests go to it, and their tests go only to the phones set aside for them. Tests you start here, and tests on an app kept on a phone, go to their phone either way.'),
    list);
  const developers = await api('GET', '/v1/admin/developers');
  let shown = '';
  await keepDoing(async () => {
    const phones = await api('GET', '/v1/admin/phones');
    if (mine !== page) return false;
    const now = JSON.stringify(phones) + Math.floor(Date.now() / 60_000);
    if (now === shown || !idle(list)) return;
    shown = now;
    draw(phones);
  }, 5000);

  function draw(phones) {
    const words = { ready: ['Ready', 'pass'], busy: ['Testing', 'wait'], away: ['Away', ''] };
    list.replaceChildren(phones.length ? table(['Phone', 'Status', 'Kept apps', 'This month', 'Paid', 'Set aside for', ''], phones.map((p) => {
      const pick = h('select', { 'aria-label': `Set ${p.model} aside for`, onchange: async (e) => {
        pick.disabled = true;
        await adminAct(e, () => api('PUT', `/v1/admin/phones/${p.id}/reservation`, { developer: pick.value || null }));
        pick.disabled = false;
        pick.blur();
      } }, h('option', { value: '' }, 'Anyone'), developers.map((d) => h('option', { value: d.id }, d.email ?? d.name)));
      pick.value = p.reservedFor?.id ?? '';
      const [word, kind] = words[p.status];
      return h('tr', {},
        h('td', {}, h('a', { className: 'name', href: `#/admin/host/${p.id}` }, p.model),
          p.host ? h('div', { className: 'small' }, p.host.email, p.host.approved ? '' : [' ', h('span', { className: 'badge wait' }, 'Host not approved')]) : '',
          p.label ? h('div', { className: 'small' }, p.label) : '',
          h('div', { className: 'small soft' }, `Android ${p.android} · ${p.id} · joined ${ago(p.created)}`)),
        h('td', {}, h('span', { className: `badge ${kind}` }, word),
          h('div', { className: 'small soft' }, p.running ? h('a', { href: `#/admin/run/${p.running}` }, 'see the test') : p.lastSeen ? `seen ${ago(p.lastSeen)}` : 'never checked in')),
        h('td', {}, p.keepsApps ? `${p.keptApps} of 5` : h('span', { className: 'soft' }, 'not allowed')),
        h('td', {}, minutes(p.ms), h('div', { className: 'small soft' }, `${plural(p.tests, 'test')}${p.keptMs ? ` · kept ${duration(p.keptMs)}` : ''}`)),
        h('td', {}, p.paid.length ? p.paid.map((t) => h('div', {}, money(t.amount, t.currency))) : h('span', { className: 'soft' }, 'nothing yet'),
          p.balance ? h('div', { className: 'small soft' }, `balance ${money(p.balance, 'USD')}`) : '',
          p.cashoutAsked ? h('span', { className: 'badge wait' }, 'Wants to cash out') : ''),
        h('td', {}, pick),
        h('td', { className: 'buttons' }, h('a', { className: 'button', href: `#/admin/host/${p.id}` }, 'Pay'),
          h('a', { className: 'button', href: `#/admin/tests/${p.id}` }, 'Test on it')));
    })) : h('p', { className: 'empty soft' }, 'No phone has joined yet. A phone appears here when its owner signs in with Google in the host app.'));
  }
}

/** Amounts are kept in hundredths. */
const money = (hundredths, currency) => {
  try { return (hundredths / 100).toLocaleString(LANG, { style: 'currency', currency }); } catch { return `${(hundredths / 100).toFixed(2)} ${currency}`; }
};

/** One host's phone: who they are, what it worked each month, and the payments made to them. */
async function adminHost(id) {
  const mine = page;
  const p = await api('GET', `/v1/admin/phones/${id}`);
  if (mine !== page) return;
  document.title = `Admin: ${p.model} · AndroTesting`;
  const label = h('textarea', { id: 'hostlabel', className: 'note', maxLength: 500, value: p.label,
    placeholder: 'Whose phone this is and how to pay them, for example: Awa, Dakar, mobile money +221…' });
  const saved = h('span', { className: 'small soft', role: 'status' });
  const last = p.payouts[0];
  const amount = h('input', { id: 'pamount', inputMode: 'decimal', required: true, placeholder: '12.50' });
  const currency = h('input', { id: 'pcurrency', required: true, maxLength: 3, value: last?.currency ?? 'USD', className: 'currency' });
  const forMonth = h('select', { id: 'pmonth' }, h('option', { value: '' }, 'From their balance'),
    p.months.map((m) => h('option', { value: m.month }, monthName(m.month))));
  forMonth.value = p.cashoutAsked ? '' : p.months[1]?.month ?? ''; // usually last month's work is what gets paid
  const paidOn = h('input', { id: 'pdate', type: 'date', value: new Date().toISOString().slice(0, 10) });
  const note = h('input', { id: 'pnote', maxLength: 500, placeholder: 'For example: November, sent by mobile money' });
  const error = h('p', { className: 'bad', role: 'alert', hidden: true });
  const paidFor = new Map();
  for (const x of p.payouts) if (x.month) paidFor.set(x.month, [...(paidFor.get(x.month) ?? []), x]);

  main.replaceChildren(
    h('a', { href: '#/admin/phones' }, 'Admin: phones'),
    h('div', { className: 'head' }, h('h1', {}, p.model),
      h('span', { className: `badge ${p.status === 'ready' ? 'pass' : p.status === 'busy' ? 'wait' : ''}` }, p.status === 'ready' ? 'Ready' : p.status === 'busy' ? 'Testing' : 'Away')),
    h('p', { className: 'facts soft' }, `${p.host ? `${p.host.email} · ` : ''}Android ${p.android} · ${p.id} · joined ${ago(p.created)} · ${p.lastSeen ? `seen ${ago(p.lastSeen)}` : 'never checked in'}`),
    h('div', { className: 'totals' },
      h('div', { className: 'card' }, h('div', { className: 'big' }, minutes(p.months[0].ms)), h('div', { className: 'soft' }, 'worked this month')),
      h('div', { className: 'card' }, h('div', { className: 'big' }, minutes(p.months[1].ms)), h('div', { className: 'soft' }, 'worked last month')),
      h('div', { className: 'card' }, h('div', { className: 'big' }, p.paid.length ? p.paid.map((t) => money(t.amount, t.currency)).join(' + ') : '—'),
        h('div', { className: 'soft' }, 'paid in all')),
      h('div', { className: 'card' }, h('div', { className: 'big' }, money(p.balance, 'USD')),
        h('div', { className: 'soft' }, p.cashoutAsked ? `balance · asked to cash out ${ago(p.cashoutAsked)}` : 'balance'))),
    h('section', { className: 'card gap' }, h('label', { htmlFor: 'hostlabel' }, 'About this host (only admins see this)'), label,
      h('div', { className: 'row end' }, saved, h('button', { type: 'button', onclick: saveLabel }, 'Save'))),
    h('form', { className: 'card gap payform', onsubmit: pay }, h('h2', {}, 'Record a payment'),
      h('p', { className: 'small soft' }, 'For money you have already sent. The host sees the amount, the month and the note in their app.'),
      h('div', { className: 'payfields' },
        h('div', {}, h('label', { htmlFor: 'pamount' }, 'Amount'), amount),
        h('div', {}, h('label', { htmlFor: 'pcurrency' }, 'Currency'), currency),
        h('div', {}, h('label', { htmlFor: 'pmonth' }, 'For the work of'), forMonth),
        h('div', {}, h('label', { htmlFor: 'pdate' }, 'Paid on'), paidOn)),
      h('div', {}, h('label', { htmlFor: 'pnote' }, 'Note for the host'), note),
      error, h('div', {}, h('button', { className: 'main' }, 'Record payment'))),
    h('section', { className: 'recent' }, h('h2', {}, 'Work by month'),
      table(['Month', 'Tests', 'Testing time', 'Apps kept', 'Paid for it'], p.months.map((m) => h('tr', {},
        h('td', {}, monthName(m.month)), h('td', {}, String(m.tests)), h('td', {}, minutes(m.ms)), h('td', {}, duration(m.keptMs)),
        h('td', {}, paidFor.has(m.month) ? paidFor.get(m.month).map((x) => h('div', {}, money(x.amount, x.currency))) : h('span', { className: 'soft' }, m.ms || m.keptMs ? 'not yet' : '—')))))),
    h('section', { className: 'recent' }, h('h2', {}, 'Payments'),
      p.payouts.length ? table(['Paid on', 'Amount', 'For', 'Note', ''], p.payouts.map((x) => h('tr', {},
        h('td', {}, new Date(x.paid).toLocaleDateString(LANG, { day: 'numeric', month: 'short', year: 'numeric' })),
        h('td', {}, h('strong', {}, money(x.amount, x.currency))), h('td', {}, x.month ? monthName(x.month) : '—'),
        h('td', {}, x.note || h('span', { className: 'soft' }, '—')),
        h('td', { className: 'buttons' }, h('button', { type: 'button', onclick: (e) => remove(e, x) }, 'Delete')))))
        : h('p', { className: 'empty soft' }, 'No payment recorded yet.')));

  async function saveLabel(e) {
    await adminAct(e, () => api('PUT', `/v1/admin/phones/${id}/label`, { label: label.value }));
    saved.textContent = 'Saved.';
  }

  async function pay(e) {
    e.preventDefault();
    error.hidden = true;
    const paid = paidOn.value ? new Date(`${paidOn.value}T12:00:00`).getTime() : null;
    try {
      await api('POST', `/v1/admin/phones/${id}/payouts`, { amount: amount.value, currency: currency.value, month: forMonth.value || null, paid, note: note.value });
      open();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
  }

  async function remove(e, x) {
    if (!confirm(`Delete the payment of ${money(x.amount, x.currency)}? The host stops seeing it. Use this for a mistake only.`)) return;
    await adminAct(e, () => api('DELETE', `/v1/admin/payouts/${x.id}`));
    open();
  }
}

async function adminTests(body, phoneId, mine) {
  const [developers, phones] = await Promise.all([api('GET', '/v1/admin/developers'), api('GET', '/v1/admin/phones')]);
  const dev = h('select', { id: 'adev', onchange: loadApps }, developers.map((d) => h('option', { value: d.id }, d.email ?? d.name)));
  const app = h('select', { id: 'aapp', onchange: check });
  const phone = h('select', { id: 'aphone', onchange: check }, h('option', { value: '' }, 'Any phone'), phones.map((p) => h('option', { value: p.id },
    `${p.model}, Android ${p.android} (${p.status === 'ready' ? 'ready' : p.status === 'busy' ? 'busy' : 'away'})${p.reservedFor ? `, set aside for ${p.reservedFor.email ?? p.reservedFor.name}` : ''}`)));
  if (phoneId && phones.some((p) => p.id === phoneId)) phone.value = phoneId;
  const keep = h('select', { id: 'akeep', onchange: check }, KEEP_CHOICES.filter(([v]) => v !== 'custom').map(([v, t]) => h('option', { value: v }, t)));
  keep.value = KEEP_DEFAULT;
  const script = h('textarea', { id: 'ascript', className: 'plain-script', spellcheck: false, wrap: 'off', value: 'open app\nscreenshot\n', oninput: check });
  const verdict = h('p', { className: 'small verdict', role: 'status' });
  const error = h('p', { className: 'bad', role: 'alert', hidden: true });
  const start = h('button', { className: 'main', type: 'submit' }, 'Start test');
  const list = h('div', {});
  body.replaceChildren(
    h('form', { className: 'card', onsubmit: run }, h('h2', {}, 'Start a test for a developer'),
      h('p', { className: 'soft small' }, 'It runs as theirs: they see it with their own tests, and it counts in their usage. The phone you pick takes it even if it is set aside for someone else.'),
      h('div', { className: 'composer' },
        h('div', {}, h('label', { htmlFor: 'ascript' }, 'Script, one step per line'), script, verdict),
        h('div', { className: 'side' },
          h('div', {}, h('label', { htmlFor: 'adev' }, 'Developer'), dev),
          h('div', {}, h('label', { htmlFor: 'aapp' }, 'App'), app),
          h('div', {}, h('label', { htmlFor: 'aphone' }, 'Phone'), phone),
          h('div', {}, h('label', { htmlFor: 'akeep' }, 'Keep the app on the phone'), keep),
          error, start))),
    h('section', { className: 'recent' }, h('h2', {}, 'Everyone’s recent tests'), list));
  await loadApps();

  let shown = '';
  await keepDoing(async () => {
    const runs = await api('GET', '/v1/admin/runs');
    if (mine !== page) return false;
    const now = JSON.stringify(runs) + Math.floor(Date.now() / 60_000);
    if (now === shown) return;
    shown = now;
    list.replaceChildren(runs.length ? h('ul', { className: 'runs' }, runs.map((r) => h('li', {}, h('a', { href: `#/admin/run/${r.id}` }, badge(r),
      h('span', { className: 'clip' }, h('span', { className: 'name' }, r.appName),
        h('span', { className: 'soft' }, `  ${r.developer.email ?? r.developer.name}${r.phone ? ` · ${r.phone.model}` : ''}${r.byAdmin ? ' · started by an admin' : ''}`)),
      h('span', { className: 'small soft' }, ago(r.created))))))
      : h('p', { className: 'empty soft' }, 'No tests yet.'));
  }, 3000);

  async function loadApps() {
    const apps = dev.value ? await api('GET', `/v1/admin/developers/${dev.value}/apps`) : [];
    app.replaceChildren(...(apps.length ? apps.map((a) => h('option', { value: a.id }, a.play ? `${a.name} (Google Play)` : `${a.name} (${ago(a.created)})`)) : [h('option', { value: '' }, 'They have no app uploaded')]));
    check();
  }

  function check() {
    const problem = scriptError(script.value);
    verdict.textContent = problem ?? 'The script looks fine.';
    verdict.className = `small verdict ${problem ? 'bad' : 'soft'}`;
    start.disabled = !!problem || !app.value;
  }

  async function run(e) {
    e.preventDefault();
    error.hidden = true;
    start.disabled = true;
    try {
      const r = await api('POST', '/v1/admin/runs', {
        developer: dev.value, app: app.value, script: script.value, phone: phone.value || null, keepMinutes: keep.value ? Number(keep.value) : null,
      });
      location.hash = `#/admin/run/${r.id}`;
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
      check();
    }
  }
}

async function adminUsage(body, month = new Date().toISOString().slice(0, 7)) {
  const u = await api('GET', `/v1/admin/usage?month=${month}`);
  const thisMonth = new Date().toISOString().slice(0, 7);
  const sum = (rows, k) => rows.reduce((n, r) => n + r[k], 0);
  const csv = ['kind,id,name,tests,test_seconds,kept_seconds',
    ...u.developers.map((d) => ['developer', d.id, quote(d.email ?? d.name), d.tests, d.ms / 1000, Math.round(d.keptMs / 1000)].join(',')),
    ...u.phones.map((p) => ['phone', p.id, quote(p.model), p.tests, p.ms / 1000, Math.round(p.keptMs / 1000)].join(','))].join('\n');
  const download = h('a', { className: 'button', href: URL.createObjectURL(new Blob([csv], { type: 'text/csv' })), download: `androtesting-usage-${month}.csv` }, 'Download CSV');
  body.replaceChildren(
    h('div', { className: 'head' }, h('h2', {}, monthName(month)),
      h('nav', { className: 'actions', 'aria-label': 'Month' },
        h('a', { className: 'button', href: `#/admin/usage/${shiftMonth(month, -1)}` }, 'Earlier month'),
        month < thisMonth && h('a', { className: 'button', href: `#/admin/usage/${shiftMonth(month, 1)}` }, 'Later month'),
        download)),
    h('div', { className: 'totals' },
      h('div', { className: 'card' }, h('div', { className: 'big' }, minutes(sum(u.developers, 'ms'))), h('div', { className: 'soft' }, 'of phone time')),
      h('div', { className: 'card' }, h('div', { className: 'big' }, String(sum(u.developers, 'tests'))), h('div', { className: 'soft' }, 'tests')),
      h('div', { className: 'card' }, h('div', { className: 'big' }, duration(sum(u.developers, 'keptMs'))), h('div', { className: 'soft' }, 'apps kept on phones'))),
    h('p', { className: 'soft small' }, 'Counted as on each developer’s Usage page: tests that passed or failed, and tests cancelled while they ran. Days are in UTC.'),
    h('section', { className: 'recent' }, h('h2', {}, 'Developers, to bill'),
      u.developers.length ? table(['Developer', 'Tests', 'Time', 'Apps kept'], u.developers.map((d) => h('tr', {},
        h('td', {}, d.email ?? d.name), h('td', {}, String(d.tests)), h('td', {}, minutes(d.ms)), h('td', {}, duration(d.keptMs)))))
        : h('p', { className: 'empty soft' }, 'Nobody used phones this month.')),
    h('section', { className: 'recent' }, h('h2', {}, 'Phones, to pay their hosts'),
      u.phones.length ? table(['Phone', 'Tests', 'Time', 'Apps kept'], u.phones.map((p) => h('tr', {},
        h('td', {}, p.model, h('div', { className: 'small soft' }, p.id)), h('td', {}, String(p.tests)), h('td', {}, minutes(p.ms)), h('td', {}, duration(p.keptMs)))))
        : h('p', { className: 'empty soft' }, 'No phone worked this month.')));

  function quote(text) {
    // Never starting with a formula character, so a spreadsheet shows it as plain text.
    return `"${String(text).replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
  }
}

$('signout').addEventListener('click', async () => {
  try { await api('DELETE', '/v1/session'); } catch { /* the cookie may already be gone */ }
  draft.set({});
  signInPage();
});
window.addEventListener('hashchange', open);
open();
