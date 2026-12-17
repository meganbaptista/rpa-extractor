// netlify/functions/lib/intake-steps.js
//
// What each step of an intake job DOES. lib/intake-job.js decides WHEN; this
// file does the work, calling the same audit the Zap path uses
// (disclosure-intake-check-background.js `core`).
//
// Every dependency arrives in `ctx`, so the local replay (checks/intake-job-
// replay.js) runs these exact functions against an in-memory store and files on
// disk:
//   ctx = { store, job, step, attempt, core, strips, gmail, signature, alert,
//           stateStore, callbackUrl, canonicalAddress, auditList?, log }
//
// Each step returns `apply(job)`, which records what it learned on the job
// record when the step is marked done.

const J = require('./intake-job');
const rc = require('./revision-check');
const R = require('./buyer-revision');
const A = require('./package-assemble');
const RL = require('./revision-local');
const { buildRevisionEmail } = require('./buyer-email');
const { buildMime } = require('./mime');

const SHARE_LINK = /https?:\/\/(?:www\.)?(?:dropbox\.com\/(?:scl\/fo|scl\/fi|sh|s)\/[^\s"'<>)]+|drive\.google\.com\/(?:file\/d\/[A-Za-z0-9_-]+|open\?id=[A-Za-z0-9_-]+|uc\?[^\s"'<>)]*id=[A-Za-z0-9_-]+|drive\/(?:u\/\d+\/)?folders\/[A-Za-z0-9_-]+)[^\s"'<>)]*|docs\.google\.com\/document\/d\/[A-Za-z0-9_-]+[^\s"'<>)]*)/gi;
const DS = require('./drive-share');
const { auditSummary, postToKeeva } = require('./keeva-audit');

/**
 * Share links in an email body: Dropbox files/folders, Google Drive files AND
 * FOLDERS (2026-10-29: a Drive folder link was not read at all).
 * The HTML body first, because Gmail hard-wraps the plain body and splits a
 * 140-character Dropbox URL across lines (see disclosure-intake-share-links).
 * A Drive link carries `drive` ({ kind, id, resourceKey }): the load step opens
 * it as Megan's Google account (lib/drive-share.js), and keeps the public
 * direct-download URL only as the fallback for a file. WeTransfer still cannot
 * be fetched.
 */
/*
  A SIGNATURE'S OWN LINKS ARE NOT DISCLOSURES (100 Example Ave, 2026-11-23):
  Compass TCs sign off with "Download or bookmark our Agent Support Directory",
  a Google Drive file Keeva cannot open, so the review held the draft for a
  link that was never the package. A link whose words are about support,
  directories, the firm or marketing is skipped, in the HTML (its anchor
  text) and in the plain text (the words just before it).
*/
const SIGNATURE_LINK = /support directory|agent support|bookmark|directory|our website|careers|newsletter|unsubscribe|privacy|terms of (use|service)|linkedin|instagram|facebook|schedule (a|time)|calendly|review us|leave (a|us) review/i;
function shareLinks(html = '', text = '') {
  const found = new Map();
  const skip = new Set();
  const clean = (raw) => raw.replace(/&amp;/g, '&').replace(/[.,;]+$/, '');
  for (const m of String(html).matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    const words = m[2].replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    if (SIGNATURE_LINK.test(words)) skip.add(clean(m[1]));
  }
  for (const m of String(text).matchAll(SHARE_LINK)) {
    if (SIGNATURE_LINK.test(String(text).slice(Math.max(0, m.index - 80), m.index))) skip.add(clean(m[0]));
  }
  const add = (raw) => {
    const url = clean(raw);
    if (skip.has(url)) return;
    const drive = DS.parseDriveLink(url);
    const direct = drive && drive.kind === 'file' ? `https://drive.google.com/uc?export=download&id=${drive.id}` : url;
    const keyOf = drive ? `drive:${drive.id}` : direct;
    if (!found.has(keyOf)) found.set(keyOf, { name: `link ${found.size + 1}`, url: direct, ...(drive ? { drive } : {}) });
  };
  for (const m of String(html).matchAll(SHARE_LINK)) add(m[0]);
  for (const m of String(text).matchAll(SHARE_LINK)) add(m[0]);
  return [...found.values()];
}

/** Later replies in the thread, from someone else, with files or a link, and not labelled themselves. */
function laterReplies(thread, msg, me, labelId) {
  return (thread || []).filter((m) => m.id !== msg.id
    && Number(m.internalDate) > Number(msg.internalDate)
    && !(me && String((m.headers && m.headers.from) || '').toLowerCase().includes(me))
    && !(labelId && (m.labelIds || []).includes(labelId))
    && ((m.attachments || []).some(isPdfOrZip) || shareLinks(m.bodyHtml, m.bodyText).length > 0));
}

/**
 * EARLIER EMAILS IN THE THREAD WITH FILES, from someone else (2026-12-14): the
 * listing agent sent the disclosures PDF in one email, then the RFR, NHD and
 * receipts as a reply an hour later. The watcher runs ONE audit per
 * conversation, newest first, and its finish unlabels the whole thread, so the
 * first email never got a run and the draft asked for every disclosure it
 * held. Candidates only; load() drops any that already had a job of their own.
 */
function earlierDeliveries(thread, msg, me) {
  return (thread || []).filter((m) => m.id !== msg.id
    && Number(m.internalDate) < Number(msg.internalDate)
    && !(m.labelIds || []).includes('SENT')
    && !(me && String((m.headers && m.headers.from) || '').toLowerCase().includes(me))
    && ((m.attachments || []).some(isPdfOrZip) || shareLinks(m.bodyHtml, m.bodyText).length > 0));
}

const isPdfOrZip = (a) => /\.(pdf|zip)$/i.test(a.filename || '')
  || /application\/(pdf|zip|x-zip|x-zip-compressed)/i.test(a.mimeType || '');

// ---------------------------------------------------------------------------

const replyTime = (m) => new Date(Number(m.internalDate)).toLocaleString('en-US',
  { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

async function load(ctx) {
  const { store, job, core, gmail } = ctx;
  let documents = [];
  // What a Google Drive link held, or why it could not be read: shown with the run's report.
  const driveNotes = [];
  let msg = null;
  // A REPLY TO HER CORRECTIONS EMAIL is a revision: check the items she asked
  // for and draft the buyer reply (revcheck, revdraft) instead of auditing it
  // as a new package. A replay can preset job.source.revision.
  let revision = job.source.revision || null;
  if (job.source.localFiles) {
    const fs = require('fs');
    const path = require('path');
    documents = job.source.localFiles.map((p) => ({ name: path.basename(p), base64: fs.readFileSync(p).toString('base64') }));
  } else {
    msg = await gmail.getMessage(job.source.messageId);
    let replies = [msg];
    if (!revision && gmail.getThreadMessages) {
      try {
        const thread = await gmail.getThreadMessages(msg.threadId);
        const found = rc.findCorrectionsEmail(thread, msg);
        if (!found) {
          // LATER REPLIES WITH THE FILES (2026-10-28): the label
          // sat on the forwarded acceptance email, and the listing side's
          // disclosures came as a REPLY in the same thread (a Drive link), so the
          // run read only the purchase contract and called every disclosure
          // missing. A later reply from someone else that carries files or a
          // link is read too, unless it carries the label itself (then it is its
          // own run, and reading it here would draft twice).
          const me = String(process.env.GMAIL_IMPERSONATE_SUBJECT || process.env.GOOGLE_IMPERSONATE_SUBJECT || '').trim().toLowerCase();
          const later = laterReplies(thread, msg, me, job.source.labelId);
          if (later.length) {
            replies = [msg, ...later];
            ctx.log(`also reading ${later.length} later reply(ies) in the thread with files or a link: ${later.map((m) => (m.headers && m.headers.from) || m.id).join(', ')}`);
          }
          // And the EARLIER emails no run has audited (see earlierDeliveries).
          // One that had its own job was already answered: not read again.
          const earlier = [];
          for (const m of earlierDeliveries(thread, msg, me)) {
            const had = await J.readJob(store, J.jobIdFor(m.id)).catch(() => null);
            if (!had) earlier.push(m);
          }
          if (earlier.length) {
            replies = [...earlier, ...replies];
            ctx.log(`also reading ${earlier.length} earlier email(s) in the thread that no run has audited: ${earlier.map((m) => `${(m.headers && m.headers.subject) || m.id} (${replyTime(m)})`).join(', ')}`);
          }
        }
        if (found) {
          const split = rc.splitOurs(found.items);
          revision = { correctionsId: found.msg.id, correctionsDate: (found.msg.headers && found.msg.headers.date) || '', items: split.seller, ours: split.ours };
          // EVERY listing-side reply with files since her corrections email, up
          // to this one: corrections often come in more than one email (12273
          // A past deal, 2026-10-23: two emails, one thread), and a re-sent form
          // supersedes the earlier copy. The check sees
          // them all, each file labelled with its reply's time.
          const since = Number(found.msg.internalDate);
          replies = thread.filter((m) => !(m.labelIds || []).includes('SENT') && Number(m.internalDate) > since
            && Number(m.internalDate) <= Number(msg.internalDate) && (m.attachments || []).some(isPdfOrZip));
          if (!replies.some((m) => m.id === msg.id)) replies.push(msg);
          revision.replies = replies.map((m) => ({ id: m.id, at: Number(m.internalDate) }));
          ctx.log(`revision: answers the corrections email of ${revision.correctionsDate} (${found.items.length} item(s)); ${replies.length} reply(ies) with files since`);
        }
      } catch (err) {
        // Retry the step; on the last try carry on as a new package (the full
        // audit) rather than drop the delivery.
        if (ctx.attempt < J.MAX_ATTEMPTS) throw new Error(`could not read the thread: ${err.message}`);
        ctx.log(`could not read the thread on the last try, auditing as a new package: ${err.message}`);
        replies = [msg];
      }
    }
    for (const m of replies) {
      const label = replies.length > 1 ? `[reply ${replyTime(m)}] ` : '';
      for (const a of (m.attachments || []).filter(isPdfOrZip)) {
        const buf = await gmail.getAttachment(m.id, a.attachmentId);
        documents.push({ name: `${label}${a.filename}`, base64: buf.toString('base64') });
      }
      for (const l of shareLinks(m.bodyHtml, m.bodyText)) {
        if (!l.drive) { documents.push({ ...l, name: `${label}${l.name}` }); continue; }
        // GOOGLE DRIVE: opened as Megan's account; a folder walked like a Dropbox zip.
        const got = await DS.expandDriveLink(l.drive, { maxDocBytes: core.MAX_DOC_BYTES, maxTotalBytes: core.MAX_UNZIP_TOTAL_BYTES, isBlocked: core.isBlockedName })
          .catch((err) => ({ docs: [], notes: [{ name: 'Google Drive link', reason: `could not be read: ${err.message}` }], failed: true }));
        documents.push(...got.docs.map((d) => ({ ...d, name: `${label}${d.name}` })));
        driveNotes.push(...got.notes);
        // A single FILE the account cannot open may still be public: try the direct download.
        if (got.failed && l.drive.kind === 'file') documents.push({ name: `${label}${l.name}`, url: l.url });
        ctx.log(`Google Drive ${l.drive.kind} ${l.drive.id}: ${got.docs.length} file(s) read${got.failed ? ' (could not be opened)' : ''}`);
      }
    }
  }

  const report = [...driveNotes];
  const docs = await core.loadDocuments(documents, report);
  const meta = [];
  for (let n = 0; n < docs.length; n++) {
    const buf = Buffer.from(docs[n].base64, 'base64');
    const pages = await core.pdfPageCount(buf);
    await J.putDoc(store, job.id, n, buf);
    meta.push({ n, name: docs[n].name, pages, bytes: buf.length });
  }
  ctx.log(`loaded ${meta.length} file(s), ${meta.reduce((s, d) => s + d.pages, 0)} page(s); `
    + `${report.filter((r) => !r.info).length} not reviewed`);
  // FILES NOT AUDITED ARE STILL KEPT (reports skipped by name, files too large
  // to review), as doc/<id>/x<k>, so the buyer package can be built from the
  // job alone. Not reviewed, not counted in page accounting.
  const extras = [];
  for (const r of report) {
    if (!r.bytes) continue;
    const key = `x${extras.length}`;
    await J.putDoc(store, job.id, key, r.bytes);
    extras.push({ key, name: r.name, bytes: r.bytes.length, reason: r.reason });
  }
  if (extras.length) ctx.log(`kept ${extras.length} file(s) not audited: ${extras.map((e) => e.name).join(', ')}`);
  return (j) => {
    j.docs = meta;
    j.skipped = report.filter((r) => !r.info);
    j.archives = report.filter((r) => r.info);
    j.extras = extras;
    // A share link that could not be opened: the run never saw those files.
    // ANY share link, not only Drive (2026-11-23: a link
    // that would not download held VLQ, SFLS, MCA and SBSA, and the review
    // listed all four as still needed).
    j.linkUnread = [
      ...driveNotes.filter((n) => !n.info && /could not be (?:opened|read)|could not be listed/.test(n.reason)),
      ...report.filter((r) => !r.info && !driveNotes.includes(r) && /could not be downloaded|link failed/i.test(r.reason || '')),
    ].map((n) => `${n.name}: ${n.reason}`);
    if (revision && meta.length) j.revision = revision;
    J.addSteps(j, !meta.length ? ['finish'] : (revision ? ['revcheck', 'revdraft'] : ['map', 'plan']));
  };
}

/**
 * Every page of every file, matched to a form by its header/footer, or listed
 * as unmatched. A file whose pages cannot be read is retried with the step; on
 * the LAST attempt it is recorded as not page-checked instead, so one bad file
 * cannot stop the whole delivery.
 */
async function map(ctx) {
  const { store, job, strips } = ctx;
  const lastTry = ctx.attempt >= J.MAX_ATTEMPTS;
  const out = {};
  for (const d of job.docs) {
    try {
      const buf = await J.getDoc(store, job.id, d.n);
      const rows = await strips.readAllStrips(buf, d.pages, d.name);
      // readStripsFor does NOT throw when a batch of pages fails (an API error,
      // a bad key): it returns those pages marked `unread`, and the span logic
      // then GUESSES where forms begin. Found on the first replay, 2026-10-21,
      // when every call 401'd and the step still "succeeded". An unread page is
      // a failure here: retry the step, and on the last try report the pages
      // as unmatched rather than accept a guess.
      const unread = rows.filter((r) => r.unread).map((r) => r.page);
      if (unread.length && !lastTry) {
        throw new Error(`${d.name}: ${unread.length} page(s) could not be read (${J.compactPages(unread)})`);
      }
      const forms = strips.documentsFromStrips(rows.filter((r) => !r.unread));
      out[d.n] = {
        forms: forms.map((f) => ({
          name: f.title || f.carCode || f.footerName || '',
          code: f.carCode || '',
          pages: f.pages,
          notes: f.notes || [],
        })),
        unclaimed: strips.unclaimedPages(forms, d.pages),
      };
    } catch (err) {
      if (!lastTry) throw err;
      ctx.log(`page reading failed for ${d.name} on the last try, recording it as not page-checked: ${err.message}`);
    }
  }
  await J.putOut(store, job.id, 'map', out);
  return null;
}

async function loadDocObjects(ctx) {
  const objs = [];
  for (const d of ctx.job.docs) {
    const buf = await J.getDoc(ctx.store, ctx.job.id, d.n);
    objs.push({ name: d.name, base64: buf.toString('base64'), _n: d.n });
  }
  return objs;
}

async function plan(ctx) {
  const objs = await loadDocObjects(ctx);
  const batches = await ctx.core.planBatches(objs);
  const lite = batches.map((b) => b.map((d) => ({ n: d._n, skipBooklet: d._skipBookletStatement === true, skipPages: d._skipPages || [] })));
  await J.putOut(ctx.store, ctx.job.id, 'plan', lite);
  ctx.log(`${lite.length} batch(es): ${lite.map((b) => b.length).join(', ')} file(s)`);
  const steps = [];
  for (let i = 0; i < lite.length; i++) steps.push(`identify:${i}`, `review:${i}`);
  steps.push('finish');
  return (j) => J.addSteps(j, steps);
}

async function batchDocs(ctx, i) {
  const lite = await J.getOut(ctx.store, ctx.job.id, 'plan');
  const byN = new Map(ctx.job.docs.map((d) => [d.n, d]));
  const out = [];
  for (const b of lite[i]) {
    const buf = await J.getDoc(ctx.store, ctx.job.id, b.n);
    const d = { name: byN.get(b.n).name, base64: buf.toString('base64') };
    if (b.skipBooklet) d._skipBookletStatement = true;
    if (b.skipPages && b.skipPages.length) d._skipPages = b.skipPages;
    out.push(d);
  }
  return out;
}

async function identify(ctx, i) {
  const r = await ctx.core.identifyForms(await batchDocs(ctx, i));
  await J.putOut(ctx.store, ctx.job.id, `identify:${i}`, r);
  ctx.log(`batch ${i + 1}: ${(r.forms || []).length} form(s)`);
  return null;
}

async function review(ctx, i) {
  const docs = await batchDocs(ctx, i);
  // The map's question-and-answer forms are always reviewed (100 Example Ave: the picker skipped the SPQ and TDS).
  const map = (await J.getOut(ctx.store, ctx.job.id, 'map').catch(() => null)) || {};
  const lite = (await J.getOut(ctx.store, ctx.job.id, 'plan')) || [];
  const qa = (ctx.core.QA_FORM_CODES) || new Set(['TDS', 'SPQ', 'ESD', 'FHDS', 'LPD', 'WCMD', 'WHSD', 'SFLS']);
  (lite[i] || []).forEach((b, k) => {
    const forms = ((map[b.n] || map[String(b.n)] || {}).forms) || [];
    const must = [...new Set(forms.filter((f) => qa.has(String(f.code || '').toUpperCase())).flatMap((f) => f.pages || []))];
    if (must.length && docs[k]) docs[k]._mustPages = must;
  });
  /*
    A PREVIOUS SALE'S COPY IS NEVER REVIEWED (plain facts, 2026-12-03): identify
    reported where each form sits; the pages of a copy whose own seller
    signature date makes it a prior sale's are skipped, even when this sale's
    copy of the same form is in the package (skip wins over must-review).
  */
  if (ctx.core.priorSalePages) {
    const idr = await J.getOut(ctx.store, ctx.job.id, `identify:${i}`).catch(() => null);
    let old = ctx.core.priorSalePages(idr && idr.forms, Date.now());
    // Old by age: is it this deal's own seller? Asked only when there is something to skip.
    if (old.size) {
      const at = ctx.canonicalAddress((idr && idr.propertyAddress) || ctx.job.source.propertyAddress || '');
      const sellers = await require('./keeva-audit').keevaSellers(ctx.store, at, ctx.log);
      if (sellers.length) old = ctx.core.priorSalePages(idr.forms, Date.now(), sellers);
    }
    for (const d of docs) {
      const pages = old.get(d.name);
      if (!pages || !pages.length) continue;
      d._skipPages = [...new Set([...(d._skipPages || []), ...pages])];
      if (d._mustPages) d._mustPages = d._mustPages.filter((n) => !pages.includes(n));
      ctx.log(`batch ${i + 1}: ${d.name} pages ${pages[0]}-${pages[pages.length - 1]} are a previous sale's copy: not reviewed`);
    }
  }
  const r = await ctx.core.reviewAnswers(docs);
  await J.putOut(ctx.store, ctx.job.id, `review:${i}`, r);
  ctx.log(`batch ${i + 1}: ${(r.responseFlags || []).length} answer flag(s)`);
  return null;
}

// ---------------------------------------------------------------------------
// finish: reconcile, then deliver. Side effects (callback, draft, label) are
// recorded as they happen, so a retried finish never repeats one.
// ---------------------------------------------------------------------------

/*
  THE "ADDITIONAL DWELLING UNITS" HEADER BOX, NAMED SO THE AGENT CAN FIND IT
  (Megan, 2026-11-24: "i dont mind chasing it, but there is no
  reference to what question they need to change"). The review called it
  "additional dwelling units" and "ADU box" (two lines for one box) and asked
  for "Yes" on a checkbox. It becomes ONE ask on the page 1 box: check it.
*/
const isHeaderAduBox = (f) => {
  const item = String((f && f.item) || '');
  const why = String((f && f.reason) || '');
  // "Additional units" too (100 Example Dr, 2026-12-02: "TDS Additional units, and SPQ Additional units are marked blank").
  return /additional (?:dwelling )?units?\b|\badus?\b\s*box/i.test(item) || (/\badus?\b|additional dwelling/i.test(item + ' ' + why) && /header box/i.test(why));
};

function aduHeaderBox(f) {
  if (!isHeaderAduBox(f)) return f;
  const in8E = /\b8E\b/i.test(String(f.reason || ''));
  return {
    ...f, item: 'page 1 "Additional Dwelling Units" box', marked: 'unchecked', should_be: 'checked',
    reason: `the property has an ADU${in8E ? ' (disclosed in SPQ 8E)' : ''}; the box at the top of page 1 is not checked`,
    // Megan's words, word for word (2026-11-24): never reworded by the writer.
    fixed_line: 'SPQ Top of page (above section 1): box to be checked since there are additional dwelling units.',
  };
}

/*
  B. NEVER "NO EXPLANATION" WHEN THE REVIEW FOUND IT (2026-11-24):
  the same review said SPQ 7F was explained on the seller's addendum AND that it
  had no explanation, and the email asked for it. A "no explanation" flag on an
  item the review also found explained on an addendum is dropped.

  C. WHAT THE FORM SAYS IS OWED (Megan, 2026-11-24, with the form; made general
  2026-12-03, group 2):
    - a follow-up the form prints as applying only "If yes to" a sub-question
      is not owed when that sub-question is No (lib/form-conditions: SPQ 7F's
      Notes 1 and 2 apply only "If yes to F(1)"); when it is Yes they are asked;
    - a date in the seller's explanation said to fall after the form was signed
      goes to "Needs a human glance", never asked and never dropped (Megan,
      2026-12-03: "don't treat it as a typo");
    - permit copies count as sent when the package holds a permits document.
*/
const { followUpNotOwed, restsOnlyOnEveryBuyerForm, uncheckedTdsBoxIsAnAnswer, fhdsSection2BeyondAMark } = require('./form-conditions');
const { itemCode } = require('./item-code');
// A date in the seller's own explanation said to fall after the form was signed: a person checks it (glance).
const POST_DATED = /\bpost-?dated?\b|\bafter\b[^.;]{0,40}\b(?:sign(?:ed|ing|ature)?)\b|\bin\s+the\s+future\b|\bfuture\s+date\b/i;
const keyOfItem = (f) => `${String((f && f.form) || '').trim().toUpperCase()}|${String((f && f.item) || '').replace(/\s+/g, '').toUpperCase()}`;
/*
  ONE SPQ FACT, ONE LINE (Megan, 2026-12-03: when one SPQ answer makes two TDS
  boxes look wrong - a spa heater on the SPQ against both "Hot Tub/Spa" and
  "Pool/Spa Heater" - ask "both boxes in one line"). TDS Section II A box asks
  that rest on the same SPQ item (matched by its item code) become ONE ask that
  names every box. A box resting on its own SPQ item is asked as it is.
*/
const isTdsBox = (f) => f && /^tds$/i.test(String(f.form || '').trim()) && /^II\s*A\b/i.test(String(f.item || '').trim()) && f.issue === 'answer_contradicts_package';
const spqItemCited = (f) => {
  const m = /\bSPQ\s*(?:item\s*)?(\d{1,2}\s*[A-Z](?:\s*\(\s*\d+\s*\))?)/i.exec(`${f.reason || ''} ${f.other_form || ''}`);
  return m ? itemCode('SPQ', m[1]) : '';
};
function oneLinePerSpqFact(flags) {
  const groups = new Map();
  for (const f of flags) {
    if (!isTdsBox(f)) continue;
    const k = spqItemCited(f);
    if (k) groups.set(k, [...(groups.get(k) || []), f]);
  }
  const merged = new Set();
  const out = [];
  for (const f of flags) {
    if (merged.has(f)) continue;
    const k = isTdsBox(f) ? spqItemCited(f) : '';
    const g = k ? groups.get(k) : null;
    if (!g || g.length < 2) { out.push(f); continue; }
    g.forEach((x) => merged.add(x));
    const boxes = [...new Set(g.map((x) => String(x.item).replace(/^II\s*A\s*/i, '').trim()))].sort();
    // The SPQ fact once (the part before ", but the ... box is not checked"), then every box.
    const fact = String(g[0].reason || '').split(/,?\s+but\s+(?:the\s+)?(?:TDS\s+)?\S/i)[0].replace(/[.\s]+$/, '');
    out.push({ ...g[0], item: `II A ${boxes.join(' and ')}`, boxes, reason: `${fact}, but the TDS ${boxes.join(' and ')} boxes are not checked` });
  }
  return out;
}

function answeredElsewhere(flags, fileNames = []) {
  flags = oneLinePerSpqFact(flags);
  const onAddendum = new Set(flags.filter((f) => f && f.issue === 'explanation_on_addendum').map(keyOfItem));
  const permitsFile = fileNames.some((n) => /\bpermits?\b/i.test(String(n || '')));
  return flags.filter((f) => {
    if (!f) return false;
    const why = String(f.reason || '');
    if (f.issue === 'yes_no_explanation' && onAddendum.has(keyOfItem(f))) return false;
    /*
      E. A FORM EVERY BUYER RECEIVES IS NEVER EVIDENCE (Megan, 2026-11-24: SPQ
      14A chased because a BHAA was in the package; the BHAA "goes to every
      buyer, HOA or not"; made general 2026-12-03, group 2). A flag resting only
      on the presence of one of those advisories (lib/form-conditions
      EVERY_BUYER_GETS) is dropped; real evidence (a Yes, dues, CC&Rs, the
      prelim, HOA papers, a report) still stands.
    */
    /*
      AN UNCHECKED TDS BOX MEANS "NOT ON THE PROPERTY" (Megan, 2026-11-24; made
      general 2026-12-03, group 2): lib/form-conditions uncheckedTdsBoxIsAnAnswer.
      Asked only when something outside the TDS II A list says the item exists;
      a checked box with its own detail blank is still asked.
    */
    if (uncheckedTdsBoxIsAnAnswer(f)) return false;
    // FHDS Section 2 only needs a Yes or No mark: cross-checks between its lines and explanations are never asked (lib/form-conditions).
    if (fhdsSection2BeyondAMark(f)) return false;
    if (restsOnlyOnEveryBuyerForm(f)) return false;
    if (followUpNotOwed(f)) return false;
    if (f.issue === 'explanation_unclear' && POST_DATED.test(why)) { f.route = 'glance'; f.route_why = "the seller's date falls after the form was signed: check it before asking"; }
    if (permitsFile && f.issue === 'detail_incomplete' && /\bpermits?\b/i.test(why) && /cop(?:y|ies)|attach|provided/i.test(why)) return false;
    return true;
  });
}

/** The Residential Earthquake Risk Disclosure Statement, however the review names it ("Earthquake", "RERDS"). */
const isEarthquakeStatement = (form) => /^(residential\s+)?(eq|earthquake)(\s+risk)?(\s+disclosure)?(\s+statement)?$|\brerds\b/i.test(String(form || '').trim());

/**
 * THE STORED BATCHES, MERGED (the start of finish): each batch's identify and
 * review, with the same filters as live (a prior sale's flags, the earthquake
 * statement, answered elsewhere, the ADU header box). Its own function so the
 * regression tests (tests/run.js) run exactly what live runs on a stored review.
 */
async function mergeStoredBatches({ core, docs, lite, getOut, log = () => {}, now = Date.now(), sellersFor = async () => [] }) {
  const byN = new Map(docs.map((d) => [d.n, d]));
  const batches = lite.map((b) => b.map((x) => ({ name: byN.get(x.n).name })));
  const outcomes = [];
  const reviewed = {};
  let sellers = null;
  for (let i = 0; i < lite.length; i++) {
    const idr = await getOut(`identify:${i}`);
    const rev = await getOut(`review:${i}`);
    if (rev && rev.reviewedPages) {
      for (const [name, pages] of Object.entries(rev.reviewedPages)) reviewed[name] = (reviewed[name] || []).concat(pages);
    }
    if (!idr) { outcomes.push({ ok: false, err: new Error('identify gave up') }); continue; }
    // An earlier sale's forms (signed over a year ago) are not this seller's
    // answers: their review flags are dropped (the 2018 TDS).
    if (rev && Array.isArray(rev.responseFlags) && core.historicalFormCodes) {
      let old = core.historicalFormCodes(idr.forms, now);
      if (old.size) {
        if (!sellers) sellers = await sellersFor(idr.propertyAddress || '');
        old = core.historicalFormCodes(idr.forms, now, sellers);
      }
      const keep = rev.responseFlags.filter((f) => !old.has(String((f && f.form) || '').trim().toUpperCase()));
      if (keep.length < rev.responseFlags.length) log(`batch ${i + 1}: ${rev.responseFlags.length - keep.length} flag(s) on a prior sale's forms (${[...old].join(', ')}) dropped`);
      rev.responseFlags = keep;
    }
    // THE EARTHQUAKE STATEMENT IS NEVER CHASED (Megan, 2026-11-24, 2238 W 28th
    // St: "as long as they check the boxes we are fine. we look super AI doing
    // that"). Its answers are never sent back for revision.
    if (rev && Array.isArray(rev.responseFlags)) {
      rev.responseFlags = answeredElsewhere(rev.responseFlags, docs.map((d) => d.name));
      const keep = rev.responseFlags.filter((f) => !isEarthquakeStatement(f && f.form)).map(aduHeaderBox);
      if (keep.length < rev.responseFlags.length) log(`batch ${i + 1}: ${rev.responseFlags.length - keep.length} flag(s) on the Earthquake statement dropped`);
      rev.responseFlags = keep;
    }
    const settled = rev ? { status: 'fulfilled', value: rev } : { status: 'rejected', reason: new Error('review gave up') };
    outcomes.push({ ok: true, r: core.combineIdentifyReview(idr, settled) });
  }
  return { merged: core.mergeBatchResults(batches, outcomes), reviewed, lite };
}

async function finish(ctx) {
  const { store, job, core } = ctx;
  const live = job.mode === 'live';

  if (!job.docs.length) {
    const why = job.skipped.length ? job.skipped.map((s) => `${s.name} (${s.reason})`).join('; ') : 'no PDF, zip or share link in the email';
    await ctx.alert(`intake-empty:${job.id}`,
      `Nothing reviewable in "${job.source.subject}" from ${job.source.from}: ${why}. Check the email by hand.`);
    if (live) await removeLabel(ctx);
    return (j) => { j.status = 'done'; j.outcome = 'nothing reviewable'; };
  }

  const lite = (await J.getOut(store, job.id, 'plan')) || [];
  const { merged, reviewed } = await mergeStoredBatches({ core, docs: job.docs, lite, getOut: (k) => J.getOut(store, job.id, k), log: ctx.log,
    sellersFor: (addr) => require('./keeva-audit').keevaSellers(store, ctx.canonicalAddress(addr || job.source.propertyAddress || ''), ctx.log) });

  const address = ctx.canonicalAddress(merged.propertyAddress || job.source.propertyAddress || '');
  if (!address) throw new Error('could not read a property address from the documents');

  // The per-deal received set, accumulated across emails exactly as the Zap path
  // does. Shadow mode reads it but never writes it.
  const key = core.normalizeAddress(address);
  const prior = (await ctx.stateStore.get(key, { type: 'json' })) || { address, received: [] };
  const received = core.mergeForms(prior.received, merged.forms);
  if (live) await ctx.stateStore.setJSON(key, { address, received, updatedAt: Date.now() });

  const maps = (await J.getOut(store, job.id, 'map')) || {};
  const acct = J.pageAccounting(job.docs, maps, reviewed);
  const gaps = acct.unclaimed.length || acct.unmapped.length || job.skipped.length || job.gaveUp.length;
  const acctText = J.accountingText(acct, job.skipped, job.gaveUp);

  const effects = (await J.getOut(store, job.id, 'finish-effects')) || {};
  const saveEffects = () => J.putOut(store, job.id, 'finish-effects', effects);

  const deliver = async (payload) => {
    // A LINK WE COULD NOT OPEN: what it held was never read, so the "still
    // needed" list may name forms that were sent (100 Example Ave). Said
    // first, on the card and in Keeva, before the list.
    if ((job.linkUnread || []).length) {
      const warn = `A link in the email could not be opened, so its files were NOT reviewed. Anything listed as still needed may be in that link: check it before requesting. (${job.linkUnread.join('; ')})`;
      payload.ps_comment = `${warn}\n\n${payload.ps_comment || ''}`;
      payload.ps_comment_md = `**${warn}**\n\n${payload.ps_comment_md || ''}`;
      payload.link_unread_warning = warn;
    }
    // Megan reads the PS card, not the logs: the page accounting goes on it.
    if (gaps) {
      payload.ps_comment = `${payload.ps_comment || ''}\n\nINTAKE CHECK\n${acctText}`;
      payload.ps_comment_md = `${payload.ps_comment_md || ''}\n\n**INTAKE CHECK**\n${acctText}`;
    }
    await J.putOut(store, job.id, 'payload', payload);
    if (!live) {
      if (!effects.trialDraft && ctx.gmail) {
        effects.trialDraft = await trialDraft(ctx, payload, address, acct, acctText);
        await saveEffects();
      }
      return;
    }
    if (!effects.callback) {
      await core.sendCallback(ctx.callbackUrl, payload);
      effects.callback = Date.now(); await saveEffects();
    }
    // A DRIVE LINK WE COULD NOT OPEN means the files were never read, so
    // "everything is missing" is wrong: no request goes to the agent; Megan is
    // told why instead (2026-10-28, drafted a 15-item request).
    if (!effects.draft && (job.linkUnread || []).length) {
      await ctx.alert(`intake-link-unread:${job.id}`,
        `${address}: a link in the listing side's email could not be opened, so its files were not reviewed and no request was drafted. ${job.linkUnread.join('; ')}. Share it with your account, or download the files and send them to yourself (or drop them in the deal's "Disclosures to Review" folder).`);
      effects.draft = 'held: link unread'; await saveEffects();
    }
    if (!effects.draft && payload.chase_email_body_html) {
      const draft = await ctx.gmail.createDraft({
        to: job.source.fromIsUs ? '' : job.source.from,
        subject: `Re: ${String(job.source.subject || '').replace(/^\s*(re:\s*)+/i, '')}`,
        htmlBody: ctx.signature.withSignature(payload.chase_email_body_html, await ctx.signature.liveSignature(ctx.gmail)),
        threadId: job.source.threadId,
        inReplyTo: job.source.rfcMessageId || '',
      });
      effects.draft = (draft && draft.id) || 'created'; await saveEffects();
      // PART 1 (2026-12-02): what Keeva drafted, kept for the comparison with what is actually sent. Never in the way.
      try {
        const rec = require('./draft-record').buildRecord({
          jobId: job.id, address, threadId: job.source.threadId || '', draftId: (draft && draft.id) || '',
          body: payload.chase_email_body || '', composed: payload.email_record || {},
        });
        await store.setJSON(`learn/draft/${job.id}`, rec);
      } catch (err) { ctx.log(`draft record not saved: ${err.message}`); }
    }
    // And into Keeva, the record the team can see when the email snags (keeva-audit). Never in the way.
    if (!effects.keeva) {
      try {
        if (await postToKeeva(store, auditSummary({ payload, address, job, effects }), ctx.log)) { effects.keeva = Date.now(); await saveEffects(); }
      } catch (err) { ctx.log(`keeva-audit: ${err.message}`); }
    }
  };

  const payload = await core.reconcileAndCallback(
    address, received, ctx.auditList || '', ctx.callbackUrl,
    merged.responseFlags, merged.keyAnswers, job.source.threadId, merged.dropped,
    merged.reviewIncomplete, job.source.fromName || '',
    {
      skipClaim: true,
      deliver,
      // This deal's sellers: their own year-old forms are not a previous sale's.
      sellerNames: await require('./keeva-audit').keevaSellers(store, address, ctx.log),
      // No row on the audit-list sheet (Keeva-only escrows): ask Keeva for the deal's disclosure checklist.
      auditListFallback: (addr) => require('./keeva-audit').keevaAuditList(store, addr),
      extraPayload: {
        intake_job_id: job.id,
        page_accounting_text: acctText,
        page_accounting_alert: gaps ? acctText : '',
      },
    },
  );

  if (live && !effects.label) { await removeLabel(ctx); effects.label = Date.now(); await saveEffects(); }
  if (gaps) {
    await ctx.alert(`intake-gaps:${job.id}`,
      `${address}: the intake finished but some of the package was not fully checked.\n${acctText}`);
  }
  return (j) => {
    j.address = address;
    // The buyer package (lib/package-job.js) runs next and closes the job.
    J.addSteps(j, ['package']);
    j.outcome = payload
      ? `${payload.overall_status}: ${payload.still_needed_count} to request, ${payload.response_flags_count} answer flag(s)`
      : 'finished';
  };
}

/**
 * SHADOW MODE: the result as a draft Megan can open, NOT in the thread.
 *
 * Two drafts in one thread cannot both be seen on her computer (Megan,
 * 2026-10-21: "i have to go into my phone and pull it up"), so the trial draft
 * stands alone in Drafts, with no recipient (Send does nothing), a [TRIAL]
 * subject, a box saying how the run went, then the exact reply live mode would
 * have drafted. INTAKE_TRIAL_LABELS (default "Megan,Edelyn") are put on it; a
 * label Gmail refuses is logged, never fatal.
 */
async function trialDraft(ctx, payload, address, acct, acctText) {
  const { job, gmail } = ctx;
  const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const mins = Math.max(1, Math.round((Date.now() - (job.createdAt || Date.now())) / 60000));
  const box = '<div style="border:2px solid #b45309;padding:10px 12px;margin-bottom:16px;font-family:Arial,sans-serif;font-size:13px">'
    + '<b>TRIAL RUN OF THE NEW INTAKE (not sent, nothing changed)</b><br>'
    + `Email: "${esc(job.source.subject)}" from ${esc(job.source.from)}<br>`
    + `Finished in about ${mins} min. ${acct.claimed} of ${acct.total} pages matched to a form.<br>`
    + esc(acctText).replace(/\n/g, '<br>')
    + '<br><br>Below is the reply it would have drafted. Compare it with the draft in the email thread.</div>';
  const body = payload.chase_email_body_html || '<p>(no reply: nothing to chase)</p>';
  const draft = await gmail.createDraft({
    to: '',
    subject: `[TRIAL] ${address} - new intake result`,
    htmlBody: box + body,
  });
  const messageId = draft && draft.message && draft.message.id;
  const names = String(process.env.INTAKE_TRIAL_LABELS || 'Megan,Edelyn').split(',').map((s) => s.trim()).filter(Boolean);
  if (messageId && names.length) {
    try {
      const ids = (await Promise.all(names.map((n) => gmail.labelId(n)))).filter(Boolean);
      if (ids.length) await gmail.modifyMessage(messageId, { add: ids });
      if (ids.length < names.length) ctx.log(`trial draft: some labels not found in Gmail (${names.join(', ')})`);
    } catch (err) {
      ctx.log(`trial draft created, but labelling it failed: ${err.message}`);
    }
  }
  return (draft && draft.id) || 'created';
}

// ---------------------------------------------------------------------------
// REVISIONS (phase 3): the listing side's reply to her corrections email.
// ---------------------------------------------------------------------------

function revisionModel(content) {
  const { callClaude } = require('./claude');
  return callClaude({
    fn: 'disclosure-revision',
    model: process.env.INTAKE_MODEL || 'claude-opus-4-8',
    content,
    maxTokens: 16000,
  });
}

/** Each item of her corrections email, checked by two reads (lib/revision-check.js). */
async function revcheck(ctx) {
  const { store, job } = ctx;
  const files = [];
  for (const d of job.docs) files.push({ n: d.n, name: d.name, pages: d.pages, base64: (await J.getDoc(store, job.id, d.n)).toString('base64') });
  const r = await rc.checkRevisions({ items: job.revision.items, files, callModel: ctx.revisionModel || revisionModel });
  await J.putOut(store, job.id, 'revcheck', r);
  const count = (st) => r.items.filter((v) => v.status === st).length;
  ctx.log(`${count('fixed')} fixed, ${count('open')} open, ${count('unclear')} to check`);
  return null;
}

/**
 * The buyer reply, with the check on top in red. SHADOW: a standalone
 * "[TRIAL]" draft addressed to Megan only (Megan, 2026-10-22), nothing saved
 * to Drive. LIVE: a reply in the package thread to its recipients, the PDF
 * saved beside the package, and the label removed.
 */
async function revdraft(ctx) {
  const { store, job, gmail } = ctx;
  const live = job.mode === 'live';
  const rev = await J.getOut(store, job.id, 'revcheck');
  const effects = (await J.getOut(store, job.id, 'finish-effects')) || {};
  const saveEffects = () => J.putOut(store, job.id, 'finish-effects', effects);
  const address = ctx.canonicalAddress(rev.address || '') || rev.address || '';
  const tally = ['fixed', 'open', 'unclear'].map((st) => rev.items.filter((v) => v.status === st).length);
  const finished = (j) => {
    j.address = address;
    j.status = 'done';
    j.outcome = `revision: ${tally[0]} fixed, ${tally[1]} still open, ${tally[2]} to check`;
  };

  // job.redraft: correct the buyer draft already made, in place (restart tool).
  if (!effects.draft || job.redraft) {
    const pkg = address ? await R.findSentPackage(gmail, address) : null;
    // Purchase-agreement documents never go to the buyers: filed as FX (if
    // their fix came back) and left out of the update (lib/revision-check.js).
    const contractNs = new Set(rev.ordered.filter((f) => rc.contractCode(f)).map((f) => f.n));
    const contractFiled = [];
    const items0 = rev.items.filter((v) => !contractNs.has(v.n));
    const ordered0 = rev.ordered.filter((f) => !contractNs.has(f.n));
    // Package rules inside each file (rc.pagesToSend): no DSDT / BIE / BIW
    // pages, and only the changed pages of a long report (the
    // whole NHD report went to the buyer for one signature).
    const sel = new Map(); const pageNotes = [];
    for (const f of ordered0) {
      const fixPages = items0.filter((v) => v.n === f.n && v.page).map((v) => Number(v.page));
      let texts = [];
      try { texts = await ctx.core.pdfPageTexts(await J.getDoc(store, job.id, f.n)); } catch (err) { texts = []; }
      let formPages = null;
      if (rc.needsPageMap(f, texts) && ctx.strips) {
        try {
          const buf = await J.getDoc(store, job.id, f.n);
          const rows = await ctx.strips.readAllStrips(buf, f.pages, f.name);
          formPages = ctx.strips.documentsFromStrips(rows.filter((x) => !x.unread)).map((d) => ({ name: d.title || d.carCode || d.footerName || '', pages: d.pages }));
        } catch (err) { ctx.log(`page map for ${f.name} failed: ${err.message}`); }
      }
      const r = rc.pagesToSend(f, texts, fixPages, formPages);
      sel.set(f.n, r.pages);
      if (r.dropped.length) pageNotes.push(`${String(f.name).replace(/^\[reply [^\]]*\]\s*/, '')}: left out ${r.dropped.join(', ')}.`);
    }
    const ordered = ordered0.map((f) => ({ ...f, pages: sel.get(f.n).length }));
    const items = items0.map((v) => (v.n != null && sel.has(v.n) && v.page && sel.get(v.n).includes(Number(v.page))
      ? { ...v, page: sel.get(v.n).indexOf(Number(v.page)) + 1 } : v));
    // Only the files that carry a fix go to the buyer (Megan, 2026-10-22).
    const plan = rc.attachmentPlan(items, ordered);
    const fileBytes = async (f) => {
      const buf = await J.getDoc(store, job.id, f.n);
      const want = sel.get(f.n);
      return want.length === rev.ordered.find((x) => x.n === f.n).pages ? buf : R.pickPages(buf, want, { render: ctx.core.renderPagesAsImages });
    };
    let pdf = await R.mergePdfs(await Promise.all(plan.attached.map(fileBytes)), {
      render: ctx.core.renderPagesAsImages, pageCount: ctx.core.pdfPageCount, names: plan.attached.map((f) => f.name),
    });
    // THE SAME BLANK-PAGE NET AS THE PACKAGE (2026-10-26: all
    // 11 merged pages came out blank while the originals read fine). Every page
    // is rendered; a blank one whose original is not is rebuilt from an image
    // of the original, and a page still blank after that is said loudly.
    const blankNotes = []; const blankProblems = [];
    try {
      const sources = [];
      plan.attached.forEach((f, i) => { for (let p = 1; p <= pdf.parts[i]; p++) sources.push({ src: { type: 'file', n: f.n }, page: (sel.get(f.n) || [])[p - 1] || p, label: f.name }); });
      const deps = {
        render: ctx.core.renderPagesAsImages, pageCount: ctx.core.pdfPageCount, pageTexts: ctx.core.pdfPageTexts,
        getBytes: (src) => J.getDoc(store, job.id, src.n),
      };
      const texts = new Map();
      const textOf = async (src, page) => {
        if (!texts.has(src.n)) texts.set(src.n, await ctx.core.pdfPageTexts(await deps.getBytes(src)));
        return ((texts.get(src.n) || []).find((t) => t.num === page) || {}).text || '';
      };
      const r = await A.checkAndRepair({ bytes: pdf.bytes, pages: pdf.pages, sources }, deps, textOf, 'revised PDF', blankNotes, blankProblems);
      pdf = { ...pdf, bytes: r.built.bytes };
      if (!r.checked) blankNotes.push('The blank-page check could not run: open the revised PDF and look before sending.');
    } catch (err) {
      blankNotes.push(`The blank-page check failed (${err.message}): open the revised PDF and look before sending.`);
    }
    // LOCAL AREA DISCLOSURES FROM OUR OWN PACKAGE when still open and the form
    // asks the seller nothing (lib/revision-local.js; Megan 2026-10-26/27).
    const localNotes = [];
    let localAdded = [];
    const lc = RL.localItems(rev.items);
    if (live && address && lc.ours.length) {
      try {
        const got = await RL.fromOurPackage(address, {
          drive: ctx.drive, findDealFolder: R.findDealFolder, pageTexts: ctx.core.pdfPageTexts, strips: ctx.strips,
          pickPages: R.pickPages, render: ctx.core.renderPagesAsImages, pageCount: ctx.core.pdfPageCount,
        });
        if (got.bytes) {
          const start = pdf.pages + 1;
          const merged = await R.mergePdfs([pdf.bytes, got.bytes], { render: ctx.core.renderPagesAsImages, pageCount: ctx.core.pdfPageCount, names: ['revised pages', 'local area disclosures'] });
          pdf = { ...pdf, bytes: merged.bytes, pages: merged.pages };
          localAdded = lc.ours.map((v) => ({ ...v, status: 'fixed', n: null, mergedPage: start, buyerLine: RL.buyerLine(v.item), addedByUs: true }));
          localNotes.push(`Added the local area disclosures ourselves from ${got.source} (the listing side has not sent them): pages ${start}-${pdf.pages}, check the address on page ${start}.`);
        } else {
          localNotes.push(`The local area disclosures are still open and ours could not be added: ${got.why}.`);
        }
      } catch (err) {
        localNotes.push(`The local area disclosures are still open and ours could not be added: ${err.message}.`);
      }
    }
    if (lc.theirs.length) localNotes.push(`${lc.theirs.map((v) => v.item).join(', ')}: the seller fills this one in, so it stays a request to the listing side.`);
    effects.localAdded = localAdded.map((v) => v.item);
    const verdicts = plan.verdicts.map((v) => localAdded.find((a) => a.item === v.item) || v);
    const inputs = rc.emailInputs(verdicts, plan.attached);
    const greeting = pkg ? rc.greetingFrom(pkg.original) : '';
    const built = buildRevisionEmail({ greeting, ...inputs, totalPages: pdf.pages });
    const notes = [];
    let banner = '';
    // Several replies with revisions in one thread (on one deal: a 3:17
    // reply with one seller's signature, a 3:39 reply signed by both). Megan:
    // the older draft says it is superseded; a newer one says what it replaces.
    try {
      const sentAt = Number(job.source.receivedAt || 0);
      const deliveries = (await gmail.getThreadMessages(job.source.threadId))
        .filter((m) => !(m.labelIds || []).includes('SENT') && m.id !== job.source.messageId
          && Number(m.internalDate) > Date.parse(job.revision.correctionsDate || 0) && (m.attachments || []).some(isPdfOrZip));
      const when = (m) => new Date(Number(m.internalDate)).toLocaleString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
      const later = deliveries.filter((m) => Number(m.internalDate) > sentAt);
      const earlier = deliveries.filter((m) => Number(m.internalDate) < sentAt);
      if (later.length) banner = `SUPERSEDED: a later reply with revisions arrived (${later.map(when).join(', ')}). Its draft checks every reply together; use that one, not this.`;
      else if (earlier.length) notes.push(`This checks every reply since your corrections email together (${[...earlier, { internalDate: sentAt }].map(when).join(', ')}); it replaces any draft made for the earlier one${earlier.length > 1 ? 's' : ''}.`);
    } catch (err) {
      ctx.log(`could not compare with other replies in the thread: ${err.message}`);
    }
    notes.push(greeting ? `Greeting copied from your package email ("${greeting}").` : 'No greeting was found in your package email; add one.');
    notes.push('Only the items in your corrections email were checked; a new form in this delivery was not audited.');
    if ((job.revision.ours || []).length) notes.push(`Yours to add (you said so in your email, not checked and not in the buyer email): ${job.revision.ours.join('; ')}.`);
    if (plan.left.length) notes.push(`Not attached (no fix in them): ${plan.left.map((f) => f.name).join(', ')}.`);
    if (live && address && contractNs.size) {
      const deal = await R.findDealFolder(ctx.drive, address);
      for (const f of rev.ordered.filter((x) => contractNs.has(x.n))) {
        const code = rc.contractCode(f);
        const fixed = rev.items.some((v) => v.n === f.n && v.status === 'fixed');
        if (code === 'COUNTER' || !fixed) continue;
        const name = `FX - ${code}.pdf`;
        if (await R.saveToDealFolder(ctx.drive, deal, name, await J.getDoc(store, job.id, f.n))) contractFiled.push(name);
      }
    }
    for (const f of rev.ordered.filter((x) => contractNs.has(x.n))) {
      const code = rc.contractCode(f);
      const filed = contractFiled.find((n) => n === `FX - ${code}.pdf`);
      notes.push(code === 'COUNTER'
        ? `${f.name} is a counter offer: not sent to the buyers, it is yours to handle.`
        : `${f.name} is a purchase-agreement document: not sent to the buyers${filed ? `; saved in the deal folder as "${filed}", tick it on the compliance list` : '; file it if it is fully signed'}.`);
    }
    notes.push(...pageNotes, ...localNotes);
    notes.push(...blankNotes);
    if (blankProblems.length) notes.push(`DO NOT SEND AS IS: ${blankProblems.join('; ')}.`);
    if (pdf.rebuilt.length) notes.push(`Damaged file(s) rebuilt as page images so they could be attached: ${pdf.rebuilt.join(', ')}. Check they read clearly.`);
    if (!address) notes.push('The property address could not be read from the revised forms.');
    else if (!pkg) notes.push(`No sent "Seller Disclosure Package" email was found for ${address}, so this is not in the buyer thread and has no recipients.`);
    if (built.warnings.length) notes.push(`The buyer email was not written: ${built.warnings.join('; ')}.`);
    const note = rc.checkNoteHtml({ verdicts: verdicts.concat(rev.items.filter((v) => contractNs.has(v.n))), correctionsDate: job.revision.correctionsDate, extra: notes, banner });
    const html = ctx.signature.withSignature(note + (built.html || ''), await ctx.signature.liveSignature(gmail));
    // Named like her deal folder: the address read from the forms can drop
    // the "St" (100 Example Ave, 2026-10-26).
    const dealForName = live && address ? await R.findDealFolder(ctx.drive, address).catch(() => null) : null;
    const pdfName = `Revised Disclosures - ${(dealForName && dealForName.folder && dealForName.folder.name) || address || 'unknown address'}.pdf`;

    let d;
    if (live) {
      if (address) {
        const deal = dealForName || await R.findDealFolder(ctx.drive, address);
        effects.savedToDrive = await R.saveToDealFolder(ctx.drive, deal, pdfName, pdf.bytes);
      }
      d = await R.createRevisionDraft(gmail, {
        pkg, html, pdfName, pdfBytes: pdf.bytes, labels: ['Buyer Disclosures', 'Edelyn'],
        inThread: !!(pkg && built.html), to: '', replaceDraftId: job.redraft && effects.draft && effects.draft !== 'created' ? effects.draft : '',
      });
    } else {
      const me = String(process.env.GMAIL_IMPERSONATE_SUBJECT || process.env.GOOGLE_IMPERSONATE_SUBJECT || '').trim();
      const labels = String(process.env.INTAKE_TRIAL_LABELS || 'Megan,Edelyn').split(',').map((x) => x.trim()).filter(Boolean);
      d = await R.createRevisionDraft(gmail, {
        pkg, html, pdfName, pdfBytes: pdf.bytes, labels, inThread: false, to: me, subjectPrefix: '[TRIAL] ',
      });
    }
    effects.draft = d.draftId || 'created';
    await saveEffects();
    await J.putOut(store, job.id, 'revdraft', { draftId: d.draftId, headers: d.headers, labelled: d.labelled, pdfName, pdfPages: pdf.pages, warnings: built.warnings, notes });
  }
  // THE FOLLOW-UP TO THE LISTING SIDE for what is still open, as a reply in
  // their thread to the people her corrections email went to. Its own effect
  // key, so a re-run that already made the buyer draft makes only this.
  if (!effects.followUp) {
    const open = rev.items.filter((v) => v.status === 'open' && !(effects.localAdded || []).includes(v.item)).map((v) => v.item);
    if (!open.length) {
      effects.followUp = 'nothing open';
    } else {
      const corr = await gmail.getMessage(job.revision.correctionsId).catch(() => null);
      const ch = (corr && corr.headers) || {};
      const html = ctx.signature.withSignature(rc.followUpHtml({ greeting: corr ? rc.greetingFrom(corr) : '', open }),
        await ctx.signature.liveSignature(gmail));
      const subject = `Re: ${String(job.source.subject || '').replace(/^\s*(re:\s*)+/i, '')}`;
      const me = String(process.env.GMAIL_IMPERSONATE_SUBJECT || process.env.GOOGLE_IMPERSONATE_SUBJECT || '').trim();
      const headers = live
        ? { To: ch.to || job.source.from, Cc: ch.cc || '', Subject: subject, 'In-Reply-To': job.source.rfcMessageId, References: job.source.rfcMessageId }
        : { To: me, Subject: `[TRIAL] ${subject}` };
      const created = await gmail.createDraftRaw(buildMime({ headers, html }), live ? { threadId: job.source.threadId } : {});
      effects.followUp = (created && created.id) || 'created';
      ctx.log(`follow-up to the listing side drafted: ${open.length} open item(s)`);
    }
    await saveEffects();
  }
  if (live && !effects.label) { await removeLabel(ctx); effects.label = Date.now(); await saveEffects(); }
  return finished;
}

/*
  THE LABEL COMES OFF THE WHOLE CONVERSATION (Megan, 2026-10-29: "I add the
  label on what I need, you do your work, and then unlabel it. if its unlabeled
  then a new email in that thread shouldnt get accidentally audited"). Labelling
  a conversation in Gmail labels every email in it; taking it off only the one
  audited left the rest labelled (1826 W. 78th had four), each a later audit
  waiting to happen.
*/
async function removeLabel(ctx) {
  const { job, gmail } = ctx;
  if (!job.source.labelId || !gmail) return;
  if (job.source.threadId && gmail.modifyThread) {
    try { await gmail.modifyThread(job.source.threadId, { remove: [job.source.labelId] }); return; }
    catch (err) { ctx.log && ctx.log(`could not unlabel the conversation (${err.message}); unlabelling the email`); }
  }
  await gmail.modifyMessage(job.source.messageId, { remove: [job.source.labelId] });
}

async function run(name, ctx) {
  const [kind, idx] = name.split(':');
  const i = idx === undefined ? undefined : Number(idx);
  switch (kind) {
    case 'load': return load(ctx);
    case 'map': return map(ctx);
    case 'plan': return plan(ctx);
    case 'identify': return identify(ctx, i);
    case 'review': return review(ctx, i);
    case 'finish': return finish(ctx);
    case 'package': return require('./package-job').packageStep(ctx);
    case 'revcheck': return revcheck(ctx);
    case 'revdraft': return revdraft(ctx);
    default: throw new Error(`unknown step ${name}`);
  }
}

module.exports = {
  isEarthquakeStatement, isHeaderAduBox, aduHeaderBox, answeredElsewhere, run, shareLinks, isPdfOrZip, laterReplies, earlierDeliveries, mergeStoredBatches };
