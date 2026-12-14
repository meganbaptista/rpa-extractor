// netlify/functions/lib/package-dropins.js
//
// WHAT WE ADD to a buyer package from the deal folder (stage 2 of the automatic
// buyer package). Pure: the caller lists the deal folder's TOP level (never a
// subfolder: those are already uploaded to the broker platform), reads page
// texts, and maps the Audit Disclosures template with the page-strip reader
// (its text layer is font-broken: a past deal's reads as "!"#$"). The
// rulebook, as Megan set it 2026-10-21..23:
//
//   - Property Profile and MLS CLIENT TO SIGN from the deal folder, unless the
//     listing side sent their own with the SFLS (the planner decides that).
//     An MLS page that is only a footer is dropped (she removed it on Star
//     Catcher).
//   - Our agent's AVID whenever one is IN the deal folder, blank included
//     ("our blank BA AVID; blank is correct"); none in Drive = go without it
//     ("if we have no AVID in drive, that means we have not received the
//     AVID, so we just go without it").
//   - The "Blank AAA AC ABA" file, whatever agency forms it holds.
//   - Our brokerage's pages from the template, matching the BUYER agent's
//     brokerage, unless our buyer already signed them with the offer (a
// "(NEED S)" file: 100 Example Ave Side/Anvil forms).
//   - Standard forms the compliance list wants that the listing side did not
//     send: from the template, EXCEPT the DIA (never). The LPD is really the
//     listing side's to give, so it is noted for Megan.
//   - Seller reports saved in the deal folder that did not come in this
//     delivery (Wilson's Termite Inspection.pdf): added with the reports and
//     warned, since they did not come with the delivery. Copies of delivered
//     files are caught by the assembler's duplicate check.
//
// Input:
//   dealFiles: [{ id, name, pages, texts?: [{ num, text }] }]    top level, PDFs
//   template:  { id, name, forms: [{ code, name, pages }], texts? } | null   (strip map + page texts)
//   deliveredCodes: ['TDS', 'SPQ', ...]   C.A.R. codes the listing side sent
//   wantedCodes:    ['BHAA', 'LPD', ...]  the compliance list's forms (null = unknown)
//   buyerBrokerage: 'Compass'
// Output: { dropIns, reports, warnings, notes }

/*
  A FIRM NAME MATCHES WITH OR WITHOUT ITS APOSTROPHE (Megan, 2026-12-14): the
  firm word is taken letters-only ("Sotheby's" -> "Sothebys"), so the file
  name or page it is looked for in drops its apostrophes too. Before this,
  "SOTHEBY'S DISCLOSURES.pdf" never matched and a Sotheby's buyer package went
  without our brokerage's forms.
*/
const unApos = (v) => String(v || '').replace(/['\u2018\u2019`]/g, '');
const OUR_OUTPUT = /^(disclosures - |audit disclosures|seller report - |buyer report - |fx - |fx\b|rfr\b|receipt for reports|natural hazard disclosure report - |preliminary title report - )/i;
const REPORT = /termite|wood destroying|pest|inspection|permit|roof|sewer|chimney|mold|home warranty|restoration|mitigation|survey|report/i;
const NOT_A_SELLER_REPORT = /prelim|title|natural hazard|\bnhd\b|escrow|\bemd\b|comm\b|commission|page 17|mls|property profile|realist|matrix|tax|trust|grant deed|vesting|buyer/i;
const NEVER_FROM_TEMPLATE = new Set(['DIA', 'DSDT']);
// The only standard forms we add from the template when the listing side did
// not send them: the ones Megan has approved adding (Scenic: BHAA, LPD; Wilson:
// WFDA; SBSA is the same kind of advisory). Wilson's list also wanted MCA and a
// Trust Advisory, and her approved package did NOT add them: so a wanted form
// outside this list is only noted, never added.
const TEMPLATE_OK = new Set(['BHAA', 'LPD', 'WFDA', 'SBSA']);

// Template forms that are C.A.R. standards (anything else on the template,
// after the C.A.R. forms, is the brokerage's own pages or local area forms).
// (one deal: "SAN FERNANDO VALLEY LOCAL AREA DISCLOSURE ADVISORY" was
// taken for brokerage pages.) Local area forms are the listing side's to send:
// never added from the template (her approved Wilson package left it out).
const LOCAL_AREA = /local area disclosure|addendum to seller property questionnaire/i;

const words = (t) => String(t || '').replace(/[^A-Za-z]+/g, ' ').trim().split(' ').filter((w) => w.length > 2).length;
const range = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

function pickFile(files, rx) {
  return files.filter((f) => rx.test(f.name || '')).sort((a, b) => (b.modifiedTime || '').localeCompare(a.modifiedTime || ''))[0] || null;
}

function planDropIns({ dealFiles = [], template = null, deliveredCodes = [], wantedCodes = null, buyerBrokerage = '' }) {
  const dropIns = { profile: null, mls: null, ourAvid: null, ourBrokerage: [], forms: [] };
  const reports = [];
  const warnings = [];
  const notes = [];
  const pdfs = dealFiles.filter((f) => /\.pdf$/i.test(f.name || ''));
  const delivered = new Set(deliveredCodes.map((c) => String(c).toUpperCase()));

  // Property Profile + MLS.
  // At the top, or (Megan 2026-10-23: "sometimes it ends up there") in the FX
  // PURCHASE AGREEMENT subfolder as "Property Profile" / "FX - Property Profile".
  const profile = pickFile(pdfs.filter((f) => !f.inFx), /^property profile\b/i)
    || pickFile(pdfs.filter((f) => f.inFx), /^(fx\s*-\s*)?property profile\b/i);
  if (profile) dropIns.profile = { type: 'drive', id: profile.id, name: profile.name };
  const mls = pickFile(pdfs, /^mls client to sign\b/i);
  if (mls) {
    let pages = null;
    if (mls.texts && mls.texts.length > 1) {
      const real = mls.texts.filter((t) => words(t.text) >= 30).map((t) => t.num);
      if (real.length && real.length < mls.texts.length) {
        pages = real;
        notes.push(`MLS CLIENT TO SIGN: left out page(s) ${mls.texts.filter((t) => !real.includes(t.num)).map((t) => t.num).join(', ')} (footer only)`);
      }
    }
    dropIns.mls = { type: 'drive', id: mls.id, name: mls.name, ...(pages ? { pages } : {}) };
  } else if (!profile) {
    warnings.push('no Property Profile or MLS CLIENT TO SIGN in the deal folder: the package goes without them unless the listing side sent theirs');
  }

  // Our agent's AVID: whatever is in the deal folder (blank is correct).
  const avid = pickFile(pdfs, /\bavid\b/i);
  if (avid) dropIns.ourAvid = { type: 'drive', id: avid.id, name: avid.name };

  // Agency forms file. Never two copies: when the listing side already sent
  // the same form (on one deal: their AAA naming OUR agents, seller-signed),
  // ours is not added. What the file holds is read from its page titles.
  const agency = pickFile(pdfs, /^blank\s+(aaa|ac|aba)\b/i);
  const agencyCodes = agency && agency.codes && agency.codes.length ? [...new Set(agency.codes)] : agency && agency.texts ? [
    agency.texts.some((t) => /additional agent acknowledg/i.test(t.text)) && 'AAA',
    agency.texts.some((t) => /affiliated business arrangement/i.test(t.text)) && 'ABA',
    agency.texts.some((t) => /agency (?:law )?confirmation|confirmation of (?:real estate )?agency/i.test(t.text)) && 'AC',
  ].filter(Boolean) : [];
  const agencyDup = agencyCodes.length && agencyCodes.every((c) => delivered.has(c));
  if (agency && agencyDup) notes.push(`${agency.name.replace(/(\.pdf)+$/i, '')} not added: the listing side sent the same form (${agencyCodes.join(', ')}); never two copies, check theirs names our agents`);
  else if (agency && agencyCodes.some((c) => delivered.has(c))) warnings.push(`${agency.name.replace(/(\.pdf)+$/i, '')} added, but the listing side also sent ${agencyCodes.filter((c) => delivered.has(c)).join(', ')}: check for a duplicate`);
  if (agency && !agencyDup) dropIns.ourBrokerage.push({ label: agency.name.replace(/(\.pdf)+$/i, ''), src: { type: 'drive', id: agency.id, name: agency.name }, pages: null });

  // Our brokerage's own file in the deal folder ("Equity Union DISC.pdf") beats
  // the template's pages: it is the buyer agent's firm by name.
  // The firm's first real word: "The Agency" -> "Agency" (3345 Rubio's
  // "AGENCY AFFILIATE DISCLOSURE.pdf" was missed matching on "The").
  const firmWord = String(buyerBrokerage || '').replace(/^\s*the\s+/i, '').split(/\s+/)[0];
  const firmFile = firmWord ? pdfs.find((f) => new RegExp(`^${firmWord.replace(/[^A-Za-z0-9]/g, '')}\\b.*\\b(disc|disclosures?)\\b`, 'i').test(unApos(f.name))) : null;

  // Template: our brokerage pages + missing standard forms.
  /*
    SIGNED WITH THE OFFER only when the "(NEED S)" file HOLDS our brokerage's
    forms (8855 St. Ives Drive, 2026-11-05: "CONTRACT (NEED S).pdf", the
    purchase contract waiting on the seller, kept every Compass disclosure out;
    Megan: "no compass disclosures were added"). Its text must name our
    brokerage or one of the template's brokerage forms; unread, it does not
    count.
  */
  const brokerageTitles = (template && template.forms ? template.forms.filter((f) => !f.code && f.name) : []).map((f) => String(f.name).toLowerCase().slice(0, 40));
  // A C.A.R. page (the contract itself) names the buyer's brokerage too, so only a page that is not one counts.
  const holdsOurForms = (f) => (f.texts || []).some((t) => {
    const text = String(t.text || '').toLowerCase();
    if (/california association of realtors/.test(text)) return false;
    return (firmWord && new RegExp(`\\b${firmWord.replace(/[^A-Za-z0-9]/g, '')}\\b`, 'i').test(unApos(text))) || brokerageTitles.some((title) => title.length > 8 && text.includes(title));
  });
  const signedWithOffer = pdfs.filter((f) => /\(need s\)/i.test(f.name || '') && holdsOurForms(f));
  // The firm's own file counts with or without a template.
  if (firmFile && !(template && template.forms && template.forms.length)) {
    if (signedWithOffer.length) notes.push(`our brokerage's forms were signed with the offer (${signedWithOffer.map((f) => f.name).join(', ')}): not added again`);
    else dropIns.ourBrokerage.push({ kind: 'brokerage', label: firmFile.name.replace(/(\.pdf)+$/i, ''), src: { type: 'drive', id: firmFile.id, name: firmFile.name }, pages: null });
  }
  if (template && template.forms && template.forms.length) {
    const src = { type: 'drive', id: template.id, name: template.name };
    const forms = [...template.forms].sort((a, b) => a.pages[0] - b.pages[0]);
    const lastCar = Math.max(0, ...forms.filter((f) => f.code).map((f) => f.pages[f.pages.length - 1]));
    const brokerage = forms.filter((f) => !f.code && f.pages[0] > lastCar && !LOCAL_AREA.test(f.name || ''));
    if (firmFile) {
      if (signedWithOffer.length) notes.push(`our brokerage's forms were signed with the offer (${signedWithOffer.map((f) => f.name).join(', ')}): not added again`);
      else dropIns.ourBrokerage.push({ kind: 'brokerage', label: firmFile.name.replace(/(\.pdf)+$/i, ''), src: { type: 'drive', id: firmFile.id, name: firmFile.name }, pages: null });
    } else if (brokerage.length) {
      if (signedWithOffer.length) {
        notes.push(`our brokerage's forms were signed with the offer (${signedWithOffer.map((f) => f.name).join(', ')}): not added again`);
      } else {
        const pagesOf = new Set(brokerage.flatMap((f) => f.pages));
        const word = new RegExp(`\\b${String(buyerBrokerage).split(/\s+/)[0].replace(/[^A-Za-z0-9]/g, '')}\\b`, 'i');
        const named = buyerBrokerage && (brokerage.some((f) => word.test(unApos(f.name)))
          || (template.texts || []).some((t) => pagesOf.has(t.num) && word.test(unApos(t.text))));
        if (buyerBrokerage && !named) warnings.push(`the template's brokerage pages do not name ${buyerBrokerage}: check they are the buyer agent's brokerage before sending`);
        const pages = brokerage.flatMap((f) => f.pages).sort((a, b) => a - b);
        // Each form kept with its pages, so one the listing side already sent can be left out on its own (dropDeliveredBrokerage).
        dropIns.ourBrokerage.push({ kind: 'brokerage', label: `${buyerBrokerage || 'Our brokerage'} forms (template)`, src, pages, forms: brokerage.map((f) => ({ name: f.name, pages: f.pages })) });
      }
    }
    // Forms our buyer already signed with the offer are filed "FX - SBSA" (or
    // "NS - FHDA" while short a signature): never a second blank copy to sign
    // (2026-10-23: FX - SBSA was in the deal folder).
    const signedCodes = new Map();
    for (const f of pdfs) {
      const m = String(f.name || '').match(/^(?:fx|ns)\s*-\s*([A-Za-z]{2,6}(?:-[A-Za-z]{1,2})?)\b/i);
      if (m) signedCodes.set(m[1].toUpperCase(), f.name);
    }
    if (wantedCodes) {
      for (const code of wantedCodes.map((c) => String(c).toUpperCase())) {
        if (signedCodes.has(code) && !delivered.has(code)) { notes.push(`${code} not added from the template: our buyer already signed it with the offer (${signedCodes.get(code)})`); continue; }
        if (delivered.has(code) || NEVER_FROM_TEMPLATE.has(code)) continue;
        if (!TEMPLATE_OK.has(code)) continue;
        const f = forms.find((x) => String(x.code || '').toUpperCase() === code);
        if (!f) { warnings.push(`the compliance list wants ${code}, the listing side did not send it, and the template does not have it`); continue; }
        dropIns.forms.push({ code, label: `${f.name || code} (template)`, src, pages: f.pages });
        if (code === 'LPD') notes.push('LPD added from our template: it is really the listing side\'s to provide, mention it to them');
      }
    }
  } else if (wantedCodes && wantedCodes.some((c) => !delivered.has(String(c).toUpperCase()) && !NEVER_FROM_TEMPLATE.has(String(c).toUpperCase()))) {
    warnings.push('no Audit Disclosures template in the deal folder: missing standard forms and our brokerage pages were not added');
  }

  // Seller reports saved in the deal folder.
  for (const f of pdfs.filter((x) => !x.inFx)) {
    if (OUR_OUTPUT.test(f.name) || NOT_A_SELLER_REPORT.test(f.name) || !REPORT.test(f.name)) continue;
    if (f === avid || f === agency || f === firmFile || /\(need s\)/i.test(f.name)) continue;
    // The planner warns about it unless the duplicate check finds it was delivered too.
    reports.push({ key: `d:${f.id}`, name: f.name, pages: f.pages, src: { type: 'drive', id: f.id, name: f.name }, fromDealFolder: true });
  }

  return { dropIns, reports, warnings, notes };
}

/**
 * THE SAME BROKERAGE ON BOTH SIDES (Megan, 2026-11-05:
 * "the listing agent is compass and so are we on the buyer side, so we didn't
 * need to add the duplicate compass disclosures into the disclosures PDF,
 * since they were already there"). When the listing side's delivery already
 * holds pages naming our buyer's brokerage that are not C.A.R. forms, our
 * brokerage's own pages are not added again. The agency forms (AAA/AC/ABA)
 * name our own agents and keep their own duplicate check.
 * deliveredTexts: [{ text }] pages of the delivered files.
 */
/*
  FORM BY FORM (Megan, same day: "jsut doulbe check that each for example
  compass one is there. For example they didn't include the Compass buyer
  affirmation PDF, so I kept that one from our AUDIT pdf"): each of the
  template's brokerage forms is left out only when the delivery has that same
  form, found by its title on a delivered page that is not a C.A.R. form. A
  whole firm file ("Compass DISC.pdf") has no titles to compare, so it stays,
  with a note to check it against theirs.
*/
const squash = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function dropDeliveredBrokerage(drop, deliveredTexts, buyerBrokerage) {
  const firmWord = String(buyerBrokerage || '').replace(/^\s*the\s+/i, '').split(/\s+/)[0].replace(/[^A-Za-z0-9]/g, '');
  if (!firmWord || !drop || !drop.dropIns || !(drop.dropIns.ourBrokerage || []).some((b) => b.kind === 'brokerage')) return drop;
  const word = new RegExp(`\\b${firmWord}\\b`, 'i');
  // The delivered pages that are our firm's own (not C.A.R. forms).
  const theirs = (deliveredTexts || []).map((t) => String((t && t.text) || '')).filter((text) => word.test(unApos(text)) && !/california association of realtors/i.test(text)).map(squash);
  if (!theirs.length) return drop;
  const notes = (drop.notes = drop.notes || []);
  const kept = [];
  for (const b of drop.dropIns.ourBrokerage) {
    if (b.kind !== 'brokerage') { kept.push(b); continue; }
    if (!b.forms || !b.forms.length) {
      kept.push(b);
      notes.push(`${b.label} added, but the listing side (also ${buyerBrokerage}) sent some of ${buyerBrokerage}'s forms: check for duplicates`);
      continue;
    }
    const sent = [];
    const keep = [];
    for (const f of b.forms) {
      const title = squash(f.name).slice(0, 60);
      (title.length >= 12 && theirs.some((page) => page.includes(title)) ? sent : keep).push(f);
    }
    if (sent.length) notes.push(`not added again, the listing side (also ${buyerBrokerage}) already sent: ${sent.map((f) => f.name).join('; ')}`);
    if (keep.length) kept.push({ ...b, forms: keep, pages: keep.flatMap((f) => f.pages).sort((x, y) => x - y) });
  }
  drop.dropIns.ourBrokerage = kept;
  return drop;
}

module.exports = { planDropIns, dropDeliveredBrokerage, range, unApos };
