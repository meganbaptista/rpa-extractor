// checks/draft-record.js
//
// PART 2 (2026-12-02): the draft is compared with what was actually sent, per
// item code. 5132 Townsend: Keeva's stored draft vs Megan's sent email (from
// her screenshot, greeting name removed). No AI, no network, no email.
//   node checks/draft-record.js

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const R = require('../netlify/functions/lib/draft-record');

// The codes a line names.
assert.deepStrictEqual(R.codesIn('2C (4) - (6), (11), (12): missing responses', 'FHDS'), ['FHDS 2C(4)', 'FHDS 2C(5)', 'FHDS 2C(6)', 'FHDS 2C(11)', 'FHDS 2C(12)']);
assert.deepStrictEqual(R.codesIn('TDS II A 220 Volt Wiring: the location is left blank'), ['TDS II A']);
assert.deepStrictEqual(R.codesIn('7C: marked Yes for ongoing maintenance', 'SPQ'), ['SPQ 7C']);
assert.deepStrictEqual(R.codesIn('TDS Section I: none of the boxes is checked'), ['TDS SECTION I']);

const dir = path.join(__dirname, '..', 'tests', 'sent');
const d = JSON.parse(fs.readFileSync(path.join(dir, '5132-townsend.draft.json'), 'utf8'));
const lines = (s) => String(s || '').split('\n').filter(Boolean).map((l) => { const i = l.indexOf(': '); return { item: l.slice(0, i), why: l.slice(i + 2) }; });
const rec = R.buildRecord({ jobId: 'townsend', address: d.deal, body: d.body, composed: { written: d.written, glance: lines(d.glance), held: lines(d.held), auto: lines(d.auto) } });
assert.strictEqual(rec.writer, 'backup', 'the backup wording was used');
const res = R.compare(rec, fs.readFileSync(path.join(dir, '5132-townsend.txt'), 'utf8'));
const of = (type) => res.corrections.filter((c) => c.type === type).map((c) => `${c.code}|${c.bucket}`).sort();
assert.deepStrictEqual(of('DELETED'), ['SPQ 7B|must ask', 'SPQ 7D|must ask'], 'Megan deleted 7B and 7D');
assert.deepStrictEqual(of('ADDED'), ['FHDS 2C(11)|held back', 'FHDS 2C(12)|held back', 'FHDS 2C(4)|held back', 'FHDS 2C(5)|held back', 'FHDS 2C(6)|held back', 'FHDS 3C(2)|glance', 'unmatched|not in the draft'].sort(), 'she added the FHDS blanks (held), 3C(2) (glance) and the illegible pages (unmatched)');
assert.strictEqual(res.summary.unchanged, 9, 'the other nine went out as drafted');
assert.ok(res.corrections.every((c) => c.status === 'pending'), 'every correction waits for Megan');
// 9828 Easton shapes (2026-12-03): a missing form written as a sentence is the same ask; "the signed receipt" is a form, not a signature item.
{
  const draft = 'Hi there!\n\n**Still need**\n- Please send over the NHD Statement when you have it.\n- The LA AVID is still outstanding.\n- We also need the signed Earthquake Booklet Receipt.\n\n**SPQ**\n- SPQ 7C: marked Yes.\n';
  const sent = 'Hi there,\n\nStill need\n- Please send over the NHD Statement when you have it.\n- The LA AVID is still outstanding.\n- We also need the signed Earthquake Booklet Receipt.\n\nSPQ\n- SPQ 8A is marked No but the addendum discloses leaks.\n';
  const e = R.compare(R.buildRecord({ jobId: 'e', address: 'x', body: draft, composed: { written: true, glance: [{ item: 'SPQ 8A', why: 'addendum discloses' }], held: [], auto: [] } }), sent);
  assert.deepStrictEqual(e.corrections.map((c) => `${c.type} ${c.code} ${c.bucket}`).sort(), ['ADDED SPQ 8A glance', 'DELETED SPQ 7C must ask']);
}
// Gmail's plain text writes a bold heading as *Still need* (9828 Easton's real sent reply): still a heading, still the same forms.
{
  const draft = 'Hi there!\n\n**Still need**\n- Please send over the NHD Statement when you have it.\n\n**SPQ**\n- SPQ 7C: marked Yes.\n';
  const sent = 'Hi there,\n\n*Still need*\n\n   - Please send over the NHD Statement when you have it.\n\n*SPQ explanations*\n\n   - SPQ 7C: marked Yes.\n';
  const e = R.compare(R.buildRecord({ jobId: 'e2', address: 'x', body: draft, composed: { written: true, glance: [], held: [], auto: [] } }), sent);
  assert.strictEqual(e.corrections.length, 0, 'nothing changed');
}
// A long bullet wrapped by Gmail's plain text is one bullet, unchanged when the words are the same.
{
  const draft = 'Hi!\n\n**SPQ**\n- SPQ 6D: neither the Yes nor the No box is checked for whether the Property is in or adjacent to an industrial use zone. Could you check with the seller?\n';
  const sent = 'Hi,\n\n*SPQ:*\n\n   - SPQ 6D: neither the Yes nor the No box is checked for whether the\n   Property is in or adjacent to an industrial use zone. Could you check with\n   the seller?\n';
  const e = R.compare(R.buildRecord({ jobId: 'w', address: 'x', body: draft, composed: { written: true, glance: [], held: [], auto: [] } }), sent);
  assert.strictEqual(e.summary.unchanged, 1, 'a wrapped bullet is unchanged');
}
console.log('draft-record: Townsend draft vs sent: 2 deleted, 7 added, 9 unchanged; every correction pending');
