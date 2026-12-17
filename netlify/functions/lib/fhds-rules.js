// netlify/functions/lib/fhds-rules.js
//
// THE FHDS, AS THE FORM AND ITS DECISION TREE READ (Megan, 2026-12-03, with the
// form, C.A.R. FHDS 6/25 and DSDT 6/22). The review reports the FHDS boxes as
// plain facts (key answer fhds_boxes); this decides every FHDS ask from them,
// never from the wording of a note.
//
//   1A  Section 2 (2B, 2C) applies only when: 1-4 units, a TDS required, a high
//       or very high fire zone, AND built before 1/1/2010. A TDS in the package
//       stands for the first two (a TDS is required only for 1-4 residential).
//       Built 2010 or later: the paragraph 2 box "built on or after January 1,
//       2010" should be checked (Megan: "we will want that box checked").
//   2B/2C  each needs a Yes or No mark; NO explanation is required for a Yes
//       (the form: "Seller is not obligated to explain").
//   1B  Section 3 applies only when: 1-4 units, a TDS required, a high fire zone.
//   3A  IS or IS NOT marked. 3B nothing checked = the default (1).
//   3C  one option. With 3A IS: (2) or (3) (the tree also allows (4), (5), (6));
//       (1) "no local ordinance" contradicts it. With 3A IS NOT: (1) by default,
//       or (5) or (6); (2), (3), (4) "local ordinance in effect" contradict it.
//       3B(2) checked: 3C(5) must be too. 3B(2) or 3C(5): the seller delivers
//       the compliance documentation (asked for when it is not in the package).
//   A fact the deal cannot supply (year built, fire zone) makes the ask a
//   "Needs a human glance", never a guess either way.

/*
  THE READS MUST AGREE (2026-12-03, measured on a past deal: one read saw 3A as
  IS, the other as blank, and the first read decided). Each field counts only
  when every read that reported the FHDS gives the same answer; a field they
  disagree on is marked uncertain, and its asks go to "Needs a human glance".
*/
function combineFhdsReads(reads) {
  const rs = (reads || []).filter((r) => r && typeof r === 'object');
  if (rs.length <= 1) return rs[0] || null;
  const norm = (v) => (Array.isArray(v) ? parts(v).sort().join(',') : String(v || '').toUpperCase().replace(/\s+/g, ' ').trim());
  const out = { uncertain: [] };
  // Reads of DIFFERENT revisions cannot be combined box by box: nothing counts, a person looks.
  const versions = new Set(rs.map((r) => (isV1226(r) ? '12/26' : '6/25')));
  if (versions.size > 1) return { version: 'mixed', uncertain: ['version'] };
  if (isV1226(rs[0])) {
    out.version = '12/26';
    for (const k of ['i_1a', 'i_1b', 'i_1c', 'i_1d', 'iii']) {
      const vals = new Set(rs.map((r) => norm(r[k])));
      out[k] = rs[0][k];
      if (vals.size > 1) out.uncertain.push(k);
    }
    for (const k of ['unmarked_2a', 'unmarked_2b']) {
      const lists = rs.map((r) => parts(r[k]));
      out[k] = lists[0].filter((n) => lists.every((l) => l.includes(n)));
      const some = [...new Set(lists.flat())].filter((n) => !out[k].includes(n));
      if (some.length) out[`${k}_uncertain`] = some;
    }
    return out;
  }
  for (const k of ['box_2010', 'a3', 'b3', 'c3']) {
    const vals = new Set(rs.map((r) => norm(r[k])));
    out[k] = rs[0][k];
    if (vals.size > 1) out.uncertain.push(k);
  }
  // Unmarked lines: asked only where every read saw them unmarked; the rest are uncertain.
  for (const k of ['unmarked_2b', 'unmarked_2c']) {
    const lists = rs.map((r) => parts(r[k]));
    out[k] = lists[0].filter((n) => lists.every((l) => l.includes(n)));
    const some = [...new Set(lists.flat())].filter((n) => !out[k].includes(n));
    if (some.length) out[`${k}_uncertain`] = some;
  }
  return out;
}

/** The 12/26 FHDS (C.A.R. reprinted and renumbered it in December 2026); anything else is read as 6/25. */
const isV1226 = (fhds) => !!fhds && (String(fhds.version || '').replace(/\s+/g, '') === '12/26' || 'iii' in fhds || 'i_1d' in fhds);

const parts = (list) => (Array.isArray(list) ? list : []).map((x) => String(x || '').replace(/[^0-9]/g, '')).filter(Boolean);

/**
 * fhds   the review's fhds_boxes: { box_2010, unmarked_2b[], unmarked_2c[], a3, b3[], c3[] }
 * deal   { tds: boolean, yearBuilt: number|null, highFire: true|false|null, complianceDoc: boolean,
 *          localZone: 'IN'|'OUT'|null (MyNHD's local fire zone, from Keeva) }
 * Returns { asks: [flag], glance: [{item, why}], stillNeeded: [label] }.
 */
function fhdsDecisions(fhds, deal) {
  const out = { asks: [], glance: [], stillNeeded: [] };
  if (!fhds || typeof fhds !== 'object') return out;
  if (fhds.version === 'mixed') {
    if (deal.tds === true && deal.highFire !== false) out.glance.push({ item: 'FHDS', why: 'the reads of the FHDS disagree on which revision it is (6/25 or 12/26): check the form before asking anything about it' });
    return out;
  }
  if (isV1226(fhds)) return fhdsDecisions1226(fhds, deal);
  // No "need" in anything the email may quote (Megan's rule for her emails).
  const ask0 = (item, reason) => out.asks.push({ form: 'FHDS', item, issue: 'unanswered', marked: 'blank', reason, fhds_rule: true });
  const glance = (item, why) => out.glance.push({ item: `FHDS ${item}`, why });
  // A field the reads disagree on is never asked: a person checks it.
  const unsure = new Set((fhds && fhds.uncertain) || []);
  const fieldsOf = (item) => (/^3A/.test(item) ? ['a3'] : /^3C/.test(item) ? ['a3', 'b3', 'c3'] : /^Section 2/.test(item) ? ['box_2010'] : []);
  const ask = (item, reason) => (fieldsOf(item).some((f) => unsure.has(f))
    ? glance(item, `${reason}; the two reads of the form disagree here, so check the form before asking`)
    : ask0(item, reason));
  const fire = deal.highFire;
  const year = Number(deal.yearBuilt) || null;
  const tds = deal.tds === true;
  if (!tds) return out;                                  // no TDS: neither paragraph is owed
  const box2010 = String(fhds.box_2010 || '').toLowerCase() === 'checked';

  // ---- Section 2 (1A) ----
  const pre2010 = year ? year < 2010 : null;
  const unmarked = [...parts(fhds.unmarked_2b).map((n) => `2B(${n})`), ...parts(fhds.unmarked_2c).map((n) => `2C(${n})`)];
  if (year && year >= 2010 && !box2010) {
    if (fire === true) ask('Section 2', `the property was built in ${year}, so the paragraph 2 box "Property is built on or after January 1, 2010" should be checked (2B and 2C then stay blank)`);
    else if (fire === null) glance('Section 2', `built in ${year}: the "built on or after January 1, 2010" box is not checked; confirm the fire zone before asking`);
  }
  const unsureLines = [...parts(fhds.unmarked_2b_uncertain).map((n) => `2B(${n})`), ...parts(fhds.unmarked_2c_uncertain).map((n) => `2C(${n})`)];
  if (unsureLines.length && !box2010 && fire !== false && pre2010 !== false) glance(unsureLines.join(', '), `${unsureLines.join(', ')} may be unmarked (only one read of the form saw it): check before asking`);
  if (unmarked.length && !box2010) {
    if (fire === true && pre2010 === true) ask(unmarked.join(', '), `neither Yes nor No is marked on ${unmarked.length > 1 ? 'these lines' : 'this line'}; could the seller mark ${unmarked.length > 1 ? 'each one' : 'it'} Yes or No (an explanation is not required)`);
    else if (fire !== false && pre2010 !== false) glance(unmarked.join(', '), `${unmarked.join(', ')} not marked; whether Section 2 applies depends on ${fire === null ? 'the fire zone' : ''}${fire === null && pre2010 === null ? ' and ' : ''}${pre2010 === null ? 'the year built' : ''}: confirm before asking`);
  }

  // ---- Section 3 (1B) ----
  if (fire === false) return out;
  const say = fire === true ? ask : (item, reason) => glance(item, `${reason}; confirm the property is in a high fire zone before asking`);
  const a3 = String(fhds.a3 || '').toUpperCase().replace(/\s+/g, ' ').trim();
  const b3 = parts(fhds.b3);
  const c3 = parts(fhds.c3);
  if (!a3 || a3 === 'BLANK') say('3A', 'neither IS nor is NOT is marked in 3A (whether a local vegetation management ordinance applies)');
  if (a3 === 'IS' && !c3.length) say('3C', '3A says the property IS subject to a local ordinance, but no 3C option is checked; usually 3C(2) or 3C(3)');
  if (a3 === 'IS' && c3.includes('1')) say('3C', '3A says the property IS subject to a local ordinance, but 3C(1) "no local ordinance" is marked');
  const clash = c3.filter((n) => ['2', '3', '4'].includes(n));
  /*
    3A IS NOT, AND AN ORDINANCE 3C BOX CHECKED (Megan, 2026-12-03, her words):
    "FHDS: Per the seller and myNHD, property does not have local area
    management, so please have the seller revisit their 3C(2) checkmark. I
    think they could have left 3C(1) as default since there is no local
    ordinance." Fixed wording, never reworded. "and myNHD" only when MyNHD's
    local zone says OUT; without a MyNHD answer it rests on the seller alone.
  */
  if (a3 === 'IS NOT' && clash.length) {
    const boxes = clash.map((c) => `3C(${c})`).join(' and ');
    const who = String(deal.localZone || '').toUpperCase() === 'OUT' ? 'the seller and myNHD' : 'the seller';
    const line = `FHDS: Per ${who}, property does not have local area management, so please have the seller revisit their ${boxes} checkmark${clash.length > 1 ? 's' : ''}. I think they could have left 3C(1) as default since there is no local ordinance.`;
    if (fire === true && !['a3', 'c3'].some((f) => unsure.has(f))) out.asks.push({ form: 'FHDS', item: '3C', issue: 'answer_contradicts_package', reason: line, fixed_line: line, fhds_rule: true });
    else glance('3C', `${line} (${fire === true ? 'the two reads of the form disagree here' : 'confirm the property is in a high fire zone'}: check before asking)`);
  }
  // MyNHD's local zone disagrees with 3A: a report against a form (standing rule 9), so a person looks; never asked.
  const zone = String(deal.localZone || '').toUpperCase();
  if (zone === 'IN' && a3 === 'IS NOT') glance('3A', 'myNHD shows a local fire zone, but 3A says the property is NOT subject to a local ordinance: confirm before asking');
  if (zone === 'OUT' && a3 === 'IS') glance('3A', 'myNHD shows no local fire zone, but 3A says the property IS subject to a local ordinance: confirm before asking');
  if (c3.length > 1 && !(a3 === 'IS NOT' && clash.length)) say('3C', `more than one 3C option is checked (3C(${c3.join('), 3C(')})); only one applies`);
  if (b3.includes('2') && !c3.includes('5')) say('3C', '3B(2) says the property IS in compliance, so 3C(5) should be checked too');
  if ((b3.includes('2') || c3.includes('5')) && !deal.complianceDoc) {
    if (fire === true) out.stillNeeded.push('Defensible space compliance documentation (FHDS 3B(2)/3C(5))');
    else glance('compliance documentation', 'compliance is marked complete (3B(2)/3C(5)) but no documentation is in the package; confirm the fire zone before asking');
  }
  return out;
}

/*
  THE 12/26 FHDS (C.A.R., December 2026), the same tree in its new numbering
  (Megan, 2026-12-17):

    Section I   1A high fire zone, 1B one to four units (or a condo or
                manufactured home), 1C a TDS required: each Yes or No. A No to
                any makes the seller exempt (they sign the STOP box).
                1D "any home built before January 1, 2010": Yes means Sections
                II and III, No means Section III only.
    Section II  2A(1)-(6) and 2B(1)-(12) each need a Yes or No; no explanation
                is required. 2C is a box only for a newly built or rebuilt home.
    Section III 1A "no local ordinance" has no box: it applies when nothing is
                checked. 1B "local ordinance applies" then 1B(1) buyer or
                1B(2) seller. 1C compliance already complete, 1D seller will
                comply voluntarily. One of 1B, 1C, 1D at most.

  The reads report it as fhds_boxes { version: '12/26', i_1a..i_1d: yes|no|blank,
  unmarked_2a[], unmarked_2b[], iii: [the checked Section III boxes, e.g. "1B",
  "1B(1)", "1C"] }.

  MyNHD's local zone against the seller's 1B is a report against a form
  (standing rule 9): a person looks, with her line ready to use if it is right.
*/
function fhdsDecisions1226(fhds, deal) {
  const out = { asks: [], glance: [], stillNeeded: [] };
  const unsure = new Set(fhds.uncertain || []);
  const glance = (item, why) => out.glance.push({ item: `FHDS ${item}`, why });
  const fieldsOf = (item) => (/^1[ABCD]$/.test(item) ? [`i_${item.toLowerCase()}`] : /^Section III/.test(item) ? ['iii'] : []);
  const ask = (item, reason) => (fieldsOf(item).some((f) => unsure.has(f))
    ? glance(item, `${reason}; the reads of the form disagree here, so check the form before asking`)
    : out.asks.push({ form: 'FHDS', item, issue: 'unanswered', marked: 'blank', reason, fhds_rule: true }));
  const fire = deal.highFire;
  const year = Number(deal.yearBuilt) || null;
  if (deal.tds !== true || fire === false) return out;   // no TDS, or no high fire zone: nothing is owed
  const say = fire === true ? ask : (item, reason) => glance(item, `${reason}; confirm the property is in a high fire zone before asking`);
  const mark = (k) => String(fhds[k] || '').toLowerCase().trim();

  // ---- Section I ----
  const blankI = ['1A', '1B', '1C'].filter((k) => !['yes', 'no'].includes(mark(`i_${k.toLowerCase()}`)));
  for (const k of blankI) say(k, `neither Yes nor No is marked in Section I, ${k}`);
  const exempt = ['1A', '1B', '1C'].some((k) => mark(`i_${k.toLowerCase()}`) === 'no');
  if (mark('i_1a') === 'no' && fire === true) glance('1A', 'the seller answered No to 1A (high fire hazard zone), but the property is in one: confirm before asking');
  if (exempt) return out;                                // the seller has claimed the exemption; the rest is not owed
  const d1 = mark('i_1d');
  if (!['yes', 'no'].includes(d1)) say('1D', 'neither Yes nor No is marked in Section I, 1D (whether any home on the property was built before January 1, 2010)');
  if (year && d1 === 'yes' && year >= 2010) say('1D', `1D says a home was built before January 1, 2010, but the property was built in ${year}; it would be No`);
  if (year && d1 === 'no' && year < 2010) say('1D', `1D says no home was built before January 1, 2010, but the property was built in ${year}; it would be Yes, and Section II then applies`);

  // ---- Section II (only when a home predates 2010) ----
  const pre2010 = year ? year < 2010 : d1 === 'yes' ? true : d1 === 'no' ? false : null;
  const unmarked = [...parts(fhds.unmarked_2a).map((n) => `2A(${n})`), ...parts(fhds.unmarked_2b).map((n) => `2B(${n})`)];
  const unsureLines = [...parts(fhds.unmarked_2a_uncertain).map((n) => `2A(${n})`), ...parts(fhds.unmarked_2b_uncertain).map((n) => `2B(${n})`)];
  if (unsureLines.length && pre2010 !== false) glance(unsureLines.join(', '), `${unsureLines.join(', ')} may be unmarked (only one read of the form saw it): check before asking`);
  if (unmarked.length && pre2010 !== false) {
    const reason = `neither Yes nor No is marked on ${unmarked.length > 1 ? 'these lines' : 'this line'}; could the seller mark ${unmarked.length > 1 ? 'each one' : 'it'} Yes or No (an explanation is not required)`;
    if (fire === true && pre2010 === true) out.asks.push({ form: 'FHDS', item: unmarked.join(', '), issue: 'unanswered', marked: 'blank', reason, fhds_rule: true });
    else glance(unmarked.join(', '), `${unmarked.join(', ')} not marked; whether Section II applies depends on ${fire === null ? 'the fire zone' : ''}${fire === null && pre2010 === null ? ' and ' : ''}${pre2010 === null ? 'the year built' : ''}: confirm before asking`);
  }

  // ---- Section III ----
  const iii = new Set((Array.isArray(fhds.iii) ? fhds.iii : []).map((x) => String(x || '').toUpperCase().replace(/\s+/g, '')));
  const leads = ['1B', '1C', '1D'].filter((k) => iii.has(k));
  if (leads.length > 1) say('Section III', `more than one of Section III 1B, 1C and 1D is checked (${leads.join(', ')}); only one applies`);
  if (iii.has('1B') && !iii.has('1B(1)') && !iii.has('1B(2)')) say('Section III', 'Section III 1B (local ordinance) is checked, but neither 1B(1) nor 1B(2) is');
  if (iii.has('1B(1)') && iii.has('1B(2)')) say('Section III', 'both 1B(1) and 1B(2) are checked in Section III; only one applies');
  if ((iii.has('1B(1)') || iii.has('1B(2)')) && !iii.has('1B')) say('Section III', `Section III ${iii.has('1B(1)') ? '1B(1)' : '1B(2)'} is checked, but 1B (local ordinance) is not`);
  const zone = String(deal.localZone || '').toUpperCase();
  // Her line, for when the zone is confirmed (not sent on its own: a report against a form is a person's call, rule 9):
  // "FHDS: Per the seller and myNHD, property does not have local area management, so please have the seller revisit
  // their 1B checkmark. I think they could have left 1A as default since there is no local ordinance."
  if (zone === 'OUT' && iii.has('1B')) glance('III 1B', 'myNHD shows no local fire zone but Section III 1B (local ordinance) is checked: confirm, then have the seller revisit their 1B checkmark (1A applies with no ordinance)');
  if (zone === 'IN' && !leads.length) glance('1A', 'myNHD shows a local fire zone, but nothing is checked in Section III, so 1A (no local ordinance) applies: confirm before asking');
  if (iii.has('1C') && !deal.complianceDoc) {
    if (fire === true) out.stillNeeded.push('Defensible space compliance documentation (FHDS Section III 1C)');
    else glance('compliance documentation', 'compliance is marked complete (Section III 1C) but no documentation is in the package; confirm the fire zone before asking');
  }
  return out;
}

/** A review flag about the FHDS that these rules now decide (completeness of sections 2/3, an explanation for a Yes). */
const isFhdsFlag = (f) => f && /^fhds$/i.test(String(f.form || '').trim()) && !f.fhds_rule;

module.exports = { fhdsDecisions, isFhdsFlag, combineFhdsReads, isV1226 };
