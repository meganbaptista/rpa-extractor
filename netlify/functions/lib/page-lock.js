// netlify/functions/lib/page-lock.js
//
// ONE PASSWORD FOR THE PAGES THAT SHOW REAL EMAIL (Megan, 2026-12-04: "It shows
// real email content, so it must not be viewable or triggerable by anyone with
// the URL"). Used by email-router-log, email-router-dryrun and
// classifier-model-test.
//
// The password lives in this site's own Blobs (store "page-lock", key
// "meta/key"), not a Netlify setting: the site is at its 4KB settings limit.
// Set or change it from the repo folder:
//   KEY=$(openssl rand -hex 24); netlify blobs:set page-lock meta/key "$KEY"; printf %s "$KEY" | pbcopy
// Changing it logs everyone out (the cookie is derived from it).
//
//   - No password stored (or one under 16 characters): every page stays locked.
//   - Right password: a 12-hour cookie, HttpOnly + Secure + SameSite=Strict, so
//     no other site can send it and page scripts cannot read it. It holds a
//     hash of the password, never the password.
//   - Wrong password: refused after a one-second wait.
//
// Usage in a page handler, FIRST, before anything is read:
//   const lock = await pageLock.guard(event, { path: '/.netlify/functions/<page>' });
//   if (lock) return lock;

const crypto = require('crypto');
const { getStore } = require('@netlify/blobs');

const COOKIE = 'pagelock';
const COOKIE_PATH = '/.netlify/functions/';
// Query parameters that DO something (spend, file, start). They are dropped on
// the redirect after logging in, so a link someone else sent cannot make the
// password box the trigger for an action.
const ACTION_PARAMS = ['apply', 'start'];

const store = () => getStore({
  name: 'page-lock',
  siteID: process.env.SITE_ID || process.env.NETLIFY_SITE_ID,
  token: process.env.NETLIFY_BLOBS_TOKEN,
});

const tokenFor = (key) => crypto.createHash('sha256').update(`page-lock:v1:${key}`).digest('hex');

function same(a, b) {
  const x = Buffer.from(String(a || ''), 'utf8');
  const y = Buffer.from(String(b || ''), 'utf8');
  return x.length === y.length && x.length > 0 && crypto.timingSafeEqual(x, y);
}

/** The cookie value the stored password gives, or null when none is set. */
async function expectedToken() {
  const key = String((await store().get('meta/key', { type: 'text' }).catch(() => null)) || '').trim();
  return key.length >= 16 ? tokenFor(key) : null;
}

function cookieValue(event) {
  const h = (event && event.headers) || {};
  const raw = h.cookie || h.Cookie || '';
  const hit = raw.split(';').map((c) => c.trim()).find((c) => c.startsWith(`${COOKIE}=`));
  return hit ? hit.slice(COOKIE.length + 1) : '';
}

function formBody(event) {
  if (!event || !event.body) return {};
  const raw = event.isBase64Encoded ? Buffer.from(event.body, 'base64').toString('utf8') : event.body;
  return Object.fromEntries(new URLSearchParams(raw));
}

const noStore = { 'cache-control': 'no-store' };

function loginPage(note) {
  return {
    statusCode: 401,
    headers: { 'content-type': 'text/html; charset=utf-8', ...noStore },
    body: `<html><head><meta charset="utf-8"><title>Locked</title></head>
<body style="font-family:-apple-system,Arial,sans-serif;font-size:14px;margin:40px">
<h3>This page needs the password</h3>${note ? `<p style="color:#b00">${note}</p>` : ''}
<form method="post"><input type="password" name="key" autofocus style="width:340px;padding:6px"> <button>Open</button></form></body></html>`,
  };
}

function queryWithout(q, drop) {
  const kept = Object.entries(q || {}).filter(([k]) => !drop.includes(k));
  return kept.length ? `?${new URLSearchParams(kept).toString()}` : '';
}

/**
 * null = allowed (a valid cookie). Otherwise the response to return: 403 when
 * no password is stored, the login box, or the redirect that sets the cookie.
 */
async function guard(event, { path }) {
  const wanted = await expectedToken();
  if (!wanted) {
    return { statusCode: 403, headers: { 'content-type': 'text/plain', ...noStore }, body: 'Locked: no password has been set for these pages.' };
  }
  const isPost = String((event && event.httpMethod) || '').toUpperCase() === 'POST';
  const form = isPost ? formBody(event) : {};
  if (isPost && form.key != null) {
    if (!same(tokenFor(String(form.key).trim()), wanted)) {
      await new Promise((r) => setTimeout(r, 1000));
      return loginPage('Wrong password.');
    }
    return {
      statusCode: 303,
      headers: {
        location: `${path}${queryWithout(event.queryStringParameters, ACTION_PARAMS)}`,
        'set-cookie': `${COOKIE}=${wanted}; Path=${COOKIE_PATH}; HttpOnly; Secure; SameSite=Strict; Max-Age=43200`,
        ...noStore,
      },
      body: '',
    };
  }
  if (!same(cookieValue(event), wanted)) return loginPage('');
  return null;
}

module.exports = { guard, formBody, _internal: { tokenFor, same, COOKIE } };
