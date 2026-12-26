// Builds the translated landing pages (public/landing.fr.html and so on) from the English one.
// English, public/landing.html, is the only page to edit by hand. After changing its text, run
//   node tools/landing-i18n.mjs
// It stops and lists every English text that has no translation in landing-i18n.json yet.
// `node tools/landing-i18n.mjs --list` prints every text it translates.
import { readFileSync, writeFileSync } from 'node:fs';

export const LANGS = ['fr', 'de', 'es', 'pt'];
const SITE = 'https://androtesting.online';
const LOCALES = { en: 'en_US', fr: 'fr_FR', de: 'de_DE', es: 'es_ES', pt: 'pt_BR' };
// Meta tags whose content is words to translate; the others hold addresses, sizes and codes.
const WORDY_META = /name="description"|property="og:(title|description|image:alt)"/;
const pub = new URL('../public/', import.meta.url);
const table = JSON.parse(readFileSync(new URL('./landing-i18n.json', import.meta.url), 'utf8'));

// Text that reads the same in every language: names, amounts, times, the test script's own words.
const SAME = new Set(['AndroTesting', 'login.txt', 'English', 'Français', 'Deutsch', 'Español', 'Português',
  'open app', 'type into “Email”', 'tap “Sign in”', 'check “Welcome”', '21:40', '1.2 s', '14.8 s', '$1.00', '$5.00', '2026']);
const same = (t) => SAME.has(t) || /^[\s\d$.,:%✓©·+–—-]*$/.test(t);

// Splits the page into tags and text, leaving code, scripts and comments whole.
function* pieces(html) {
  const re = /<pre[\s\S]*?<\/pre>|<script[\s\S]*?<\/script>|<!--[\s\S]*?-->|<[^>]+>/g;
  let at = 0;
  for (const m of html.matchAll(re)) {
    if (m.index > at) yield { text: html.slice(at, m.index) };
    yield { tag: m[0] };
    at = m.index + m[0].length;
  }
  if (at < html.length) yield { text: html.slice(at) };
}

const ATTRS = /\b(aria-label|content|alt)="([^"]*)"/g;

function translate(html, lang, missing) {
  const say = (t) => {
    if (same(t)) return t;
    const row = table[t];
    if (!row?.[lang]) { missing.add(t); return t; }
    return row[lang];
  };
  let out = '';
  for (const p of pieces(html)) {
    if (p.text !== undefined) {
      const [, lead, t, tail] = p.text.match(/^(\s*)([\s\S]*?)(\s*)$/);
      out += t ? lead + say(t) + tail : p.text;
    } else if (p.tag.startsWith('<meta') && !WORDY_META.test(p.tag)) {
      out += p.tag;
    } else {
      out += p.tag.replace(ATTRS, (all, name, value) => (value.trim() ? `${name}="${say(value)}"` : all));
    }
  }
  const one = (text, from, to) => {
    if (text.split(from).length !== 2) throw new Error(`expected one ${from}`);
    return text.replace(from, to);
  };
  if (!LOCALES[lang]) return out; // --list
  out = one(out, `<link rel="canonical" href="${SITE}/">`, `<link rel="canonical" href="${SITE}/${lang}">`);
  out = one(out, `<meta property="og:url" content="${SITE}/">`, `<meta property="og:url" content="${SITE}/${lang}">`);
  out = one(out, `<meta property="og:locale:alternate" content="${LOCALES[lang]}">`, `<meta property="og:locale:alternate" content="${LOCALES.en}">`);
  out = one(out, `<meta property="og:locale" content="${LOCALES.en}">`, `<meta property="og:locale" content="${LOCALES[lang]}">`);
  return out
    .replace('<html lang="en">', `<html lang="${lang}">`)
    .replace(' aria-current="page">English', '>English')
    .replace(`href="/${lang}" lang="${lang}"`, `href="/${lang}" lang="${lang}" aria-current="page"`);
}

const en = readFileSync(new URL('landing.html', pub), 'utf8');
if (process.argv.includes('--list')) {
  const all = new Set();
  translate(en, 'xx', all);
  console.log(JSON.stringify([...all], null, 1));
} else {
  const missing = new Set();
  const pages = LANGS.map((lang) => [lang, translate(en, lang, missing)]);
  if (missing.size) {
    console.error(`No translation yet for ${missing.size} text(s):\n${[...missing].map((t) => `  ${t}`).join('\n')}`);
    process.exit(1);
  }
  for (const [lang, html] of pages) writeFileSync(new URL(`landing.${lang}.html`, pub), html);
  console.log(`Wrote ${pages.map(([l]) => `landing.${l}.html`).join(', ')}.`);
}
