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
console.log('draft-record: Townsend draft vs sent: 2 deleted, 7 added, 9 unchanged; every correction pending');
