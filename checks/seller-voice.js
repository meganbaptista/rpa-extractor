// checks/seller-voice.js
//
// The seller's clarify email (lib/seller-voice.js). Megan, 2026-12-11: the
// email to the seller on 3037 N Beverly Glen was "quite AI and confusing";
// sellers "dont know anything about real estate forms". The seller replied
// "#1 ... #2 ... #3", so items are numbered. No AI calls: the rewrite is a stub.
//   node checks/seller-voice.js

const V = require('../netlify/functions/lib/seller-voice.js');
const review = require('../netlify/functions/disclosure-review-background.js')._internal;

let failed = 0;
function ok(label, got, want) {
  const pass = JSON.stringify(got) === JSON.stringify(want);
  if (!pass) { failed++; console.error(`FAIL  ${label}\n      got  ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`); }
  else console.log(`pass  ${label}`);
}

const email = (...items) => ['Hi Jeff,', V.OPEN_MANY, ...items, V.CLOSING, 'Thanks!'].join('\n\n');

// The email that went out on 12-11 (first item, as the review wrote it).
const sent = email(
  'Answers that differ between the two forms (TDS C2, SPQ 15D):\nThe Transfer Disclosure Statement (C2) and the Seller Property Questionnaire (15D) both ask the same question about features shared with neighbors, and they are answered "Yes" and "No".',
  'Drainage and water intrusion (TDS C8, SPQ 10A):\nOn the Transfer Disclosure Statement you described drainage problems, but answered No to water intrusion.',
);
ok('the 12-11 email fails: it names a form', /names a form/.test(V.checkSellerEmail(sent)), true);

const good = email(
  'Shared fence:\nYou mentioned the shared fence on the east side, but answered "No" where it asks about anything shared with a neighbor. I would recommend changing that to "Yes" so they match.',
  'Water and drainage:\nYou described the sump pumps that keep rain out of the house, but answered "No" where it asks about water coming into the house. I would recommend changing that to "Yes".',
);
ok('the plain version passes', V.checkSellerEmail(good), '');
const numbered = V.numberItems(good);
ok('items are numbered by code', numbered.split('\n\n').filter((b) => /^\d\. /.test(b)).map((b) => b.slice(0, 18)), ['1. Shared fence:\nY', '2. Water and drain']);
ok('numbering twice changes nothing', V.numberItems(numbered), numbered);
ok('a numbered email still passes', V.checkSellerEmail(numbered), '');

const one = V.numberItems(['Hi Ann,', V.OPEN_MANY, 'HOA questions:\nSince the property is part of an HOA, I would recommend changing the HOA question answered "No" to "Yes".', V.CLOSING, 'Thanks!'].join('\n\n'));
ok('one item: no number, and the one-thing opening', [/^1\./m.test(one), one.includes(V.OPEN_ONE)], [false, true]);

ok('a question number fails', /question number/.test(V.checkSellerEmail(email('Roof:\nCould you add the roof age on C8?'))), true);
ok('the seller\'s own words in quotes may hold anything', V.checkSellerEmail(email('Pets:\nYou wrote "dog in unit 4B" but the answer above it is "No". Should it be "Yes"?')), '');
ok('"need" in an item fails ("needed" in her closing is hers)', /"need"/.test(V.checkSellerEmail(email('Roof:\nWe need the roof age.'))), true);
ok('"the forms" fails', /the forms/.test(V.checkSellerEmail(email('Roof:\nBoth forms ask about the roof. Which is right?'))), true);
ok('a dash fails', /dash/.test(V.checkSellerEmail(email('Roof:\nThe roof — how old is it?'))), true);
ok('a long heading fails', /heading/.test(V.checkSellerEmail(email('Answers about the roof and the gutters and the drains:\nHow old is it?'))), true);
ok('no closing fails', /close with/.test(V.checkSellerEmail(['Hi Jeff,', V.OPEN_ONE, 'Roof:\nHow old is it?', 'Thanks!'].join('\n\n'))), true);

// The rewrite and the fallback.
const items = [
  { heading: 'Shared fence', ask: 'You mentioned the shared fence, but answered "No" where it asks about anything shared with a neighbor. I would recommend changing that to "Yes".' },
  { heading: 'Improvements and permits (SPQ 7A)', ask: 'Since you listed new retaining walls, SPQ 7A should list the dates. Could you add the approximate dates and whether permits were obtained?' },
  { heading: 'HOA questions', ask: 'Since the property is part of an HOA, I would recommend changing the 2 HOA questions answered "No" to "Yes".', fixed: true },
];
(async () => {
  const first = await V.sellerEmail({ body: good, sellerNames: ['Jeff Smith'], items });
  ok('a passing review email is used as written (numbered)', [first.source, first.body], ['review', numbered]);

  let calls = 0;
  const stub = async () => (++calls === 1 ? sent : good);
  const re = await V.sellerEmail({ body: sent, sellerNames: ['Jeff Smith'], items, call: stub });
  ok('a failing email gets a rewrite; the second try is used', [re.source, calls, re.body === numbered], ['rewrite', 2, true]);

  const fb = await V.sellerEmail({ body: sent, sellerNames: ['Jeff Smith', 'Rob Jones'], items, call: async () => sent });
  ok('rewrites that keep failing fall back to plain lines', fb.source, 'fallback');
  ok('the fallback passes its own check', V.checkSellerEmail(fb.body), '');
  ok('the fallback: greeting, numbered items, a rule\'s text word for word, the coded sentence gone', [
    fb.body.startsWith('Hi Jeff and Rob,'),
    fb.body.includes('3. HOA questions:\n' + items[2].ask),
    fb.body.includes('2. Improvements and permits:\nCould you add the approximate dates'),
    /SPQ|7A/.test(fb.body),
  ], [true, true, true, false]);

  const noCall = await V.sellerEmail({ body: sent, sellerNames: [], items });
  ok('no transport: straight to the fallback, "Hi there,"', [noCall.source, noCall.body.startsWith('Hi there,')], ['fallback', true]);

  // Her layout survives the numbers: the heading bold italic, inline with its sentence.
  const html = review.renderEmailHtml(numbered);
  ok('rendered: "1. Shared fence:" is the bold italic heading', /<strong><em>1\. Shared fence:<\/em><\/strong> You mentioned/.test(html), true);

  console.log(failed ? `\n${failed} check(s) FAILED` : '\nall seller-voice checks pass');
  process.exit(failed ? 1 : 0);
})();
