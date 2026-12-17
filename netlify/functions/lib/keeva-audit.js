// netlify/functions/lib/keeva-audit.js
//
// THE AUDIT WRITES INTO KEEVA TOO (Megan, 2026-11-03: "we dont actually read
// it on the card, unless it snags and doesn't go to the gmail chain. It should
// write into Keeva as well though"). After a live run delivers, its summary is
// posted to Keeva (functions/audit-result there), which shows it on the deal.
//
// The key: a random key, kept in this site's storage (meta/keeva-audit), whose
// fingerprint Keeva keeps. The address: Keeva's own unless the blob names one. No key = skipped, logged. Never in the way: a failure here is
// logged and the run carries on.

const lines = (v) => String(v || '').split('\n').map((x) => x.trim()).filter(Boolean)

/** The summary Keeva keeps, from the run's payload. */
function auditSummary({ payload, address, job, effects }) {
  return {
    jobId: job.id,
    at: new Date().toISOString(),
    address,
    source: { subject: (job.source && job.source.subject) || '', from: (job.source && (job.source.fromName || job.source.from)) || '' },
    status: payload.overall_status || '',
    summary: payload.summary || '',
    stillNeeded: lines(payload.still_needed_lines || payload.still_needed_text && String(payload.still_needed_text).split(', ').join('\n')),
    outdated: lines(payload.outdated_versions_lines),
    flags: lines(payload.response_flags_lines),
    // A link that could not be opened goes first: the still-needed list may be wrong.
    verify: [...(payload.link_unread_warning ? [payload.link_unread_warning] : []), ...lines(payload.verify_lines)],
    draftMade: Boolean(effects && effects.draft && !/^held/.test(String(effects.draft))),
  };
}

const KEEVA_URL = 'https://app.mykeeva.com/.netlify/functions/audit-result';

async function postToKeeva(store, summary, log = console.log) {
  /*
    THE KEY LIVES IN THIS SITE'S OWN STORAGE (`meta/keeva-audit` { key, url? }),
    not a Netlify setting: KEEVA_AUDIT_KEY pushed the site past Netlify's 4KB
    limit on settings and every deploy failed (2026-11-03). The setting is
    still read if present, for a site with room.
  */
  const conf = store ? await store.get('meta/keeva-audit', { type: 'json' }).catch(() => null) : null;
  const key = ((conf && conf.key) || process.env.KEEVA_AUDIT_KEY || '').trim();
  if (!key) { log('[keeva-audit] no key (meta/keeva-audit), skipped'); return false; }
  const url = ((conf && conf.url) || process.env.KEEVA_AUDIT_URL || KEEVA_URL).trim();
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-keeva-audit-key': key }, body: JSON.stringify(summary) });
  if (!res.ok) throw new Error(`Keeva answered ${res.status}`);
  return true;
}

/*
  WHICH SIDE WE ARE ON, ASKED OF KEEVA (Megan, 2026-11-05, 8855 St. Ives Drive:
  the side came from her income sheet, which never read its 2027 tab; "should
  we move it somewhere else?"). Keeva's functions/deal-side answers from the
  deal's own intake, with the same key as the audit. 'buyer' | 'seller' |
  'dual', or null when Keeva has no deal at that address (or cannot be asked).
*/
async function keevaSide(store, address) {
  const conf = store ? await store.get('meta/keeva-audit', { type: 'json' }).catch(() => null) : null;
  const key = ((conf && conf.key) || process.env.KEEVA_AUDIT_KEY || '').trim();
  if (!key || !address) return null;
  const base = ((conf && conf.url) || process.env.KEEVA_AUDIT_URL || KEEVA_URL).trim().replace(/audit-result\/?$/, 'deal-side');
  const res = await fetch(`${base}?address=${encodeURIComponent(address)}`, { headers: { 'x-keeva-audit-key': key } });
  if (!res.ok) throw new Error(`Keeva answered ${res.status}`);
  const data = await res.json().catch(() => ({}));
  return ['buyer', 'seller', 'dual'].includes(data.side) ? data.side : null;
}

/*
  THE DISCLOSURE CHECKLIST, ASKED OF KEEVA (Megan, 2026-12-02):
  a Keeva-only escrow has no row on the Process Street audit-list sheet, so the
  audit stopped with "No audit list". Keeva's deal-side answers with the deal's
  own disclosure checklist (?list=1), same key: { list, keevaOnly } with the
  open rows one per line ('' when nothing is outstanding); null when Keeva has
  no deal at that address (or its list cannot be built).
*/
async function keevaAuditList(store, address) {
  const conf = store ? await store.get('meta/keeva-audit', { type: 'json' }).catch(() => null) : null;
  const key = ((conf && conf.key) || process.env.KEEVA_AUDIT_KEY || '').trim();
  if (!key || !address) return null;
  const base = ((conf && conf.url) || process.env.KEEVA_AUDIT_URL || KEEVA_URL).trim().replace(/audit-result\/?$/, 'deal-side');
  const res = await fetch(`${base}?address=${encodeURIComponent(address)}&list=1`, { headers: { 'x-keeva-audit-key': key } });
  if (!res.ok) throw new Error(`Keeva answered ${res.status}`);
  const data = await res.json().catch(() => ({}));
  if (!data.id || typeof data.auditList !== 'string') return null;
  // Which deal answered: a Keeva-only deal (kl_) or a Process Street run, so the audit knows which list leads.
  // The deal's year built and fire zone ride along (2026-12-03, the FHDS rules), when Keeva has them.
  return { list: data.auditList.trim(), keevaOnly: /^kl_/.test(String(data.id)), context: data.context || null };
}

/**
 * WHAT THE BUYER PACKAGE NEEDS, FROM KEEVA'S COMPLIANCE TAB (2026-12-03): every
 * Disclosures and Purchase Docs row and our brokerage (Keeva's deal-side
 * ?package=1). { inputs, keevaOnly } or null when Keeva has no answer.
 */
async function keevaPackageInputs(store, address) {
  const conf = store ? await store.get('meta/keeva-audit', { type: 'json' }).catch(() => null) : null;
  const key = ((conf && conf.key) || process.env.KEEVA_AUDIT_KEY || '').trim();
  if (!key || !address) return null;
  const base = ((conf && conf.url) || process.env.KEEVA_AUDIT_URL || KEEVA_URL).trim().replace(/audit-result\/?$/, 'deal-side');
  const res = await fetch(`${base}?address=${encodeURIComponent(address)}&package=1`, { headers: { 'x-keeva-audit-key': key } });
  if (!res.ok) throw new Error(`Keeva answered ${res.status}`);
  const data = await res.json().catch(() => ({}));
  if (!data.id || !data.packageInputs) return null;
  return { inputs: require('./package-inputs').fromKeeva(data.packageInputs), keevaOnly: /^kl_/.test(String(data.id)) };
}

/**
 * THE DEAL'S SELLERS, FROM KEEVA (2026-12-16): tells this seller's year-old
 * disclosures from a previous sale's. [] when Keeva has no deal at that address
 * yet, no seller on it, or cannot be asked: the age rule then stands alone.
 */
async function keevaSellers(store, address, log = console.log) {
  try {
    const conf = store ? await store.get('meta/keeva-audit', { type: 'json' }) : null;
    const key = ((conf && conf.key) || process.env.KEEVA_AUDIT_KEY || '').trim();
    if (!key || !address) return [];
    const base = ((conf && conf.url) || process.env.KEEVA_AUDIT_URL || KEEVA_URL).trim().replace(/audit-result\/?$/, 'deal-side');
    const res = await fetch(`${base}?address=${encodeURIComponent(address)}&sellers=1`, { headers: { 'x-keeva-audit-key': key } });
    if (!res.ok) throw new Error(`Keeva answered ${res.status}`);
    const data = await res.json();
    return Array.isArray(data.sellerNames) ? data.sellerNames.map((n) => String(n || '').trim()).filter(Boolean) : [];
  } catch (err) {
    log(`Keeva's sellers not read for ${address}: ${err.message}`);
    return [];
  }
}

module.exports = { auditSummary, postToKeeva, keevaSide, keevaAuditList, keevaSellers, keevaPackageInputs };
