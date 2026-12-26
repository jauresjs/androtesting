import { createPublicKey, verify } from 'node:crypto';

const KEYS_URL = 'https://www.googleapis.com/oauth2/v3/certs';
const ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const CLOCK_SLACK = 5 * 60; // seconds our clock may differ from Google's

/** The token is not one we may trust. Anything else thrown here means Google could not be reached. */
export class BadGoogleToken extends Error {}
const bad = (why) => { throw new BadGoogleToken(why); };

/**
 * Checks the ID token the host app got from "Continue with Google": signed by Google, made for
 * this app, still fresh, and answering the nonce we handed out. Gives who signed in.
 * `clientId` is the *web* client ID from Google Cloud. It is not a secret.
 */
export function googleSignIn(clientId, { fetchKeys = fetchGoogleKeys, now = Date.now } = {}) {
  let keys = new Map();
  let until = 0; // when Google says to fetch its keys again
  let fetched = -Infinity;

  async function keyFor(kid) {
    // A key we have never seen may be new. At most one extra look a minute, so made-up ids cost nothing.
    if (now() >= until || (!keys.has(kid) && now() - fetched > 60_000)) {
      const fresh = await fetchKeys();
      fetched = now();
      until = now() + fresh.maxAgeMs;
      keys = new Map(fresh.keys.filter((k) => k.kty === 'RSA').map((k) => [k.kid, createPublicKey({ key: k, format: 'jwk' })]));
    }
    return keys.get(kid) ?? bad('signed with an unknown key');
  }

  return {
    clientId,
    async verify(token, nonce) {
      const parts = typeof token === 'string' && token.length < 10_000 ? token.split('.') : [];
      if (parts.length !== 3) bad('not a token');
      const head = decode(parts[0]);
      const claims = decode(parts[1]);
      if (head.alg !== 'RS256') bad('unexpected signature type');
      const key = await keyFor(head.kid);
      if (!verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), key, Buffer.from(parts[2], 'base64url'))) bad('the signature is wrong');
      const seconds = now() / 1000;
      if (!ISSUERS.includes(claims.iss)) bad('not from Google');
      if (claims.aud !== clientId) bad('made for another app');
      if (!(claims.exp > seconds - CLOCK_SLACK)) bad('expired');
      if (claims.nonce !== nonce) bad('not an answer to this sign-in');
      if (typeof claims.sub !== 'string' || !claims.sub) bad('no account in it');
      if (typeof claims.email !== 'string' || claims.email_verified !== true) bad('no confirmed email address');
      return { sub: claims.sub, email: claims.email.slice(0, 320), name: String(claims.name ?? '').slice(0, 100) };
    },
  };
}

function decode(part) {
  let value;
  try { value = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { bad('not a token'); }
  return value && typeof value === 'object' ? value : bad('not a token');
}

async function fetchGoogleKeys() {
  const res = await fetch(KEYS_URL, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`Google's keys: ${res.status}`);
  const maxAge = Number(/max-age=(\d+)/.exec(res.headers.get('cache-control') ?? '')?.[1] ?? 3600);
  return { keys: (await res.json()).keys, maxAgeMs: Math.min(maxAge, 86_400) * 1000 };
}
