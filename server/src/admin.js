import { Store } from './store.js';
import { dataDir } from './config.js';
import { monthOf, monthSpan } from './store.js';
import { cleanEmail, hashPassword } from './password.js';
import { randomBytes } from 'node:crypto';

const minutes = (ms) => (ms / 60_000).toFixed(1);

const [command, ...rest] = process.argv.slice(2);
const store = new Store(dataDir);
if (command === 'add-developer' && rest.length) {
  console.log(`API key (shown only once): ${store.addDeveloper(rest.join(' ')).key}`);
} else if (command === 'hosts') {
  for (const o of store.adminHosts()) {
    console.log(`${o.approved ? 'approved' : 'WAITING '}  ${new Date(o.created).toISOString().slice(0, 10)}  ${o.email}  ${o.phones.map((p) => p.model).join(', ')}`);
  }
} else if (command === 'usage' && (!rest[0] || rest[0] === '--csv' || monthSpan(rest[0]))) {
  const month = monthSpan(rest[0] ?? '') ? rest[0] : monthOf(Date.now());
  const r = store.monthReport(month);
  if (rest.includes('--csv')) {
    // Seconds, so a spreadsheet can apply any price per minute.
    console.log('kind,id,name,tests,seconds');
    for (const d of r.developers) console.log(['developer', d.id, csv(d.name), d.tests, d.ms / 1000].join(','));
    for (const p of r.phones) console.log(['phone', p.id, csv(p.model), p.tests, p.ms / 1000].join(','));
  } else {
    console.log(`Testing time in ${month} (UTC)\n\nDevelopers (to bill):`);
    for (const d of r.developers) console.log(`  ${minutes(d.ms).padStart(8)} min  ${String(d.tests).padStart(4)} tests  ${d.name}`);
    if (!r.developers.length) console.log('  none');
    console.log('\nPhones (to pay their hosts):');
    for (const p of r.phones) console.log(`  ${minutes(p.ms).padStart(8)} min  ${String(p.tests).padStart(4)} tests  ${p.model} (${p.id})`);
    if (!r.phones.length) console.log('  none');
  }
} else if (command === 'developers') {
  for (const d of store.developers()) {
    console.log(`${d.approved ? 'approved' : 'WAITING '}  ${new Date(d.created).toISOString().slice(0, 10)}  ${d.email ?? '(API key only)'}  ${d.name}`);
  }
} else if (command === 'approve' && cleanEmail(rest[0])) {
  if (store.approve(cleanEmail(rest[0]))) console.log(`${cleanEmail(rest[0])} can now upload apps and run tests.`);
  else { console.error('No account has that email.'); process.exitCode = 1; }
} else if ((command === 'make-admin' || command === 'remove-admin') && cleanEmail(rest[0])) {
  if (store.makeAdmin(cleanEmail(rest[0]), command === 'make-admin')) {
    console.log(command === 'make-admin' ? `${cleanEmail(rest[0])} now sees the Admin page on the website.` : `${cleanEmail(rest[0])} is no longer an admin.`);
  } else { console.error('No account has that email.'); process.exitCode = 1; }
} else if (command === 'reset-password' && cleanEmail(rest[0])) {
  // Until the server can send email: give the person this password some other way, and they change it.
  const login = store.loginOf(cleanEmail(rest[0]));
  if (!login) { console.error('No account has that email.'); process.exitCode = 1; }
  else {
    const temporary = randomBytes(12).toString('base64url');
    store.setPassword(login.id, await hashPassword(temporary));
    store.endSessions(login.id);
    console.log(`Temporary password (shown only once): ${temporary}\nThey should change it under Account after signing in.`);
  }
} else {
  console.error('Usage:\n  npm run admin -- add-developer <name>\n  npm run admin -- hosts\n  npm run admin -- usage [YYYY-MM] [--csv]\n  npm run admin -- developers\n  npm run admin -- approve <email>\n  npm run admin -- make-admin <email>\n  npm run admin -- remove-admin <email>\n  npm run admin -- reset-password <email>');
  process.exitCode = 1;
}
store.close();

function csv(text) {
  // Quoted, and never starting with a formula character, so a spreadsheet shows it as plain text.
  return `"${String(text).replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
}
