import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

// Passwords are kept only as scrypt hashes: slow to compute on purpose, with a salt of their own,
// so a leaked database does not give the passwords back. The cost is stored with each hash, so it
// can be raised later without breaking the passwords already saved.
const COST = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const LENGTH = 32;

export const PASSWORD_MIN = 10;
export const PASSWORD_MAX = 200;

const derive = (password, salt, { N, r, p }) =>
  new Promise((resolve, reject) =>
    scrypt(password.normalize('NFC'), salt, LENGTH, { N, r, p, maxmem: COST.maxmem }, (e, key) => (e ? reject(e) : resolve(key))));

/** What to store for a password: `scrypt$N$r$p$salt$hash`. */
export async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await derive(password, salt, COST);
  return ['scrypt', COST.N, COST.r, COST.p, salt.toString('base64'), key.toString('base64')].join('$');
}

// Checked against when there is no account, so an unknown email takes as long as a wrong password.
const NOBODY = hashPassword(randomBytes(16).toString('hex'));

/** Whether `password` matches `stored`. A missing `stored` still costs a full hash and says no. */
export async function checkPassword(password, stored) {
  const parts = (stored ?? (await NOBODY)).split('$');
  const [N, r, p] = parts.slice(1, 4).map(Number);
  const salt = Buffer.from(parts[4], 'base64');
  const want = Buffer.from(parts[5], 'base64');
  const got = await derive(String(password), salt, { N, r, p });
  return Boolean(stored) && got.length === want.length && timingSafeEqual(got, want);
}

/** Why a password can't be used, or null. */
export function passwordProblem(password) {
  if (typeof password !== 'string' || [...password].length < PASSWORD_MIN) return `the password must have at least ${PASSWORD_MIN} characters`;
  if (password.length > PASSWORD_MAX) return `the password can have at most ${PASSWORD_MAX} characters`;
  return null;
}

/** The email in the form it is stored, or null if it does not look like one. */
export function cleanEmail(email) {
  if (typeof email !== 'string') return null;
  const e = email.trim().toLowerCase();
  return e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
}
