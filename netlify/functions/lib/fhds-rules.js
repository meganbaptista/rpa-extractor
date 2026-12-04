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

/** A review flag about the FHDS that these rules now decide (completeness of sections 2/3, an explanation for a Yes). */
const isFhdsFlag = (f) => f && /^fhds$/i.test(String(f.form || '').trim()) && !f.fhds_rule;

module.exports = { fhdsDecisions, isFhdsFlag, combineFhdsReads };
