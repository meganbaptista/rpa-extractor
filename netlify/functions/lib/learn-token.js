// netlify/functions/lib/learn-token.js
//
// SIGNED, EXPIRING LINKS FOR THE WEEKLY REVIEW (Megan, 2026-12-02: "a signed,
// expiring token per correction (no login needed, no real data in the URL)").
// The token carries only a random correction id, the decision and an expiry,
// signed with a secret kept in this site's own storage (meta/learn-secret),
// never a Netlify setting and never in code.

const crypto = require('crypto');

const b64 = (buf) => Buffer.from(buf).toString('base64url');

async function secretOf(store) {
  const have = await store.get('meta/learn-secret', { type: 'json', consistency: 'strong' }).catch(() => null);
  if (have && have.secret) return have.secret;
  const secret = crypto.randomBytes(32).toString('base64url');
  await store.setJSON('meta/learn-secret', { secret, at: new Date().toISOString() });
  return secret;
}

/** A link token for { id, decision } (or any small object), good for `days`. */
async function sign(store, data, days = 14) {
  const body = b64(JSON.stringify({ ...data, exp: Date.now() + days * 86400000 }));
  const mac = crypto.createHmac('sha256', await secretOf(store)).update(body).digest('base64url');
  return `${body}.${mac}`;
}

/** The token's data when the signature is right and it has not expired, else null. */
async function verify(store, token) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', await secretOf(store)).update(body).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(want);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  let data;
  try { data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); } catch { return null; }
  return data && data.exp > Date.now() ? data : null;
}

module.exports = { sign, verify };
