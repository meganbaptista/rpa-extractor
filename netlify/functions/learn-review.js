// netlify/functions/learn-review.js
//
// EVERYTHING ELSE FROM A WEEKLY REVIEW (Megan, 2026-12-03: "keep them saved and
// viewable"). GET ?t=<signed token for { view: <date> }>: the week's saved list
// (lib/learn-digest: shown, waiting, for your information, items per deal).
// Read-only; records nothing.

const rt = require('./lib/intake-runtime');
const { verify } = require('./lib/learn-token');

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const list = (title, items) => (items && items.length ? `<h3 style="margin:22px 0 6px 0;font-weight:600">${esc(title)}</h3><ul>${items.map((x) => `<li style="margin:0 0 6px 0">${esc(x)}</li>`).join('')}</ul>` : '');

exports.handler = async (event) => {
  rt.connect(event);
  const store = rt.jobStore();
  const data = await verify(store, (event.queryStringParameters || {}).t);
  const week = data && data.view ? await store.get(`learn/weekly/${data.view}`, { type: 'json' }).catch(() => null) : null;
  const body = !week
    ? '<p>This link has expired.</p>'
    : list('Rules in the email', week.candidates) + list('Rules waiting until next week', week.waiting)
      + list('One-deal corrections (each kept as that deal\'s own test, never a rule)', week.oneDeal)
      + list('Reading misses (Keeva did not read something that was there)', week.readingMisses)
      + list('Rewordings', week.rewordings)
      + (week.perDeal && week.perDeal.length
        ? `<h3 style="margin:22px 0 6px 0;font-weight:600">Items needing a human decision, last 10 deals</h3><table style="border-collapse:collapse;font-size:14px">${week.perDeal.map((r) => `<tr><td style="padding:2px 14px 2px 0">${esc(new Date(r.at).toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' }))}</td><td style="padding:2px 14px 2px 0">${esc(String(r.deal).split(',')[0])}</td><td style="padding:2px 14px 2px 0;text-align:right">${r.n}</td><td>${r.writer === 'backup' ? 'backup wording' : 'writer'}</td></tr>`).join('')}</table>`
        : '')
      + `<p style="margin-top:20px">${esc(week.sentence || '')}</p>`;
  return {
    statusCode: 200,
    headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' },
    body: `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Keeva weekly review</title><body style="font-family:-apple-system,Helvetica,Arial,sans-serif;max-width:640px;margin:40px auto;padding:0 20px;color:#222;line-height:1.45"><h2 style="font-weight:600">Keeva weekly review${week ? `, ${esc(data.view)}` : ''}</h2>${body}</body>`,
  };
};
