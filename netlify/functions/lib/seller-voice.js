// netlify/functions/lib/seller-voice.js
//
// THE SELLER'S CLARIFY EMAIL, CHECKED BY CODE (Megan, 2026-12-11).
//
// "its quite AI and confusing actually." A review email to a seller opened items with headings like "Answers that differ
// between the two forms (TDS C2, SPQ 15D):" and walked through "the Transfer
// Disclosure Statement (C2) and the Seller Property Questionnaire (15D)". The
// seller answered "#1 ... #2 ... #3", then "Megan I don't do this well."
//
// She turned down the agent email's coded lines for sellers: "we have to talk
// to them like they have NO idea what they are doing and also dont know
// anything about real estate forms." So: numbered items, a plain heading, what
// to change in everyday words, a suggested explanation in quotes. No form
// names, no question numbers (the link opens straight to the questions, and
// the TC sees the codes in the review). Not talked down to either: nobody is
// told what a disclosure is.
//
// Same pattern as agent-voice.js: the model writes, the code checks, a failed
// check gets one rewrite with the reason, and a second failure falls back to
// plain lines built from the findings. The model never decides what is asked.

const OPEN_ONE = 'Thanks for getting your disclosures together. I had just one thing I wanted to confirm with you before we send everything out, and it is an easy one.';
const OPEN_MANY = 'Thanks for getting your disclosures together. I had just a few things I wanted to confirm with you before we send everything out, and they are easy ones.';
const CLOSING = 'That is all I needed. Just let me know and we will get these finalized.';
const SIGN_OFF = 'Thanks!';

const FORM_NAMES = /\b(?:TDS|SPQ|ESD|MHTDS|CSPQ|VLQ|AVID|SWPI|FHDS|LPD)\b|transfer disclosure statement|seller property questionnaire|exempt seller disclosure|property questionnaire/i;
// A question number: C8, C12 (TDS) or 10A, 15D (SPQ). Case-sensitive on purpose.
const QUESTION_CODE = /\b[A-Z]\d{1,2}\b|\b\d{1,2}[A-Z]\b/;
// Words that sound like a machine or a form (and her rule: never "need").
const BANNED = [
  [/\bneed(?:s|ed)?\b/i, '"need"'],
  [/\b(?:both|two|the|each|other|one|second|first) forms?\b/i, 'talk about "the forms"'],
  [/\bduplicate\b/i, '"duplicate"'],
  [/\bdiscrepanc/i, '"discrepancy"'],
  [/\b(?:kindly|per the|please be advised|locator|question number|section)\b/i, 'form talk'],
];
const DASH = /[–—]/;

const blocksOf = (body) => String(body || '').trim().split(/\n{2,}/).map((b) => b.trim()).filter(Boolean);
const isGreeting = (b) => /^(?:hi|hello|dear)\b/i.test(b);
const isOpening = (b) => /^thanks for getting your disclosures/i.test(b);
const isClosing = (b) => /^that is all i needed/i.test(b) || /^thanks!?$/i.test(b);
const isItem = (b) => !isGreeting(b) && !isOpening(b) && !isClosing(b);
const withoutQuotes = (t) => String(t).replace(/"[^"]*"|“[^”]*”/g, '""');

/**
 * NUMBER THE ITEMS, by code (Megan's seller answered "#1 ... #4"): "1. Shared
 * fence:" on each topic when there are two or more, none when there is one.
 * The opening line is set to match the count. The model's own numbers are
 * replaced, so a dropped or doubled number can never reach the seller.
 */
function numberItems(body) {
  const blocks = blocksOf(body);
  const items = blocks.filter(isItem);
  let n = 0;
  return blocks.map((b) => {
    if (isOpening(b)) return items.length > 1 ? OPEN_MANY : OPEN_ONE;
    if (!isItem(b)) return b;
    const bare = b.replace(/^#?\d+[.)]\s*/, '');
    n++;
    return items.length > 1 ? `${n}. ${bare}` : bare;
  }).join('\n\n');
}

/** Why this email cannot go to a seller as written, or '' when it can. */
function checkSellerEmail(body) {
  const text = String(body || '').trim();
  if (!text) return 'the email is empty';
  if (DASH.test(text)) return 'it has a dash; use a period or comma';
  const blocks = blocksOf(text);
  if (!blocks.some(isOpening)) return `it does not open with: "${OPEN_MANY}" (or the one-thing version)`;
  if (!blocks.some((b) => /^that is all i needed/i.test(b))) return `it does not close with: "${CLOSING}"`;
  if (!/thanks!\s*$/i.test(text)) return 'it does not end with "Thanks!"';
  const items = blocks.filter(isItem);
  if (!items.length) return 'it has no items';
  for (const item of items) {
    // The seller's own words in quotes may hold anything ("unit 4B"); the rest may not.
    const own = withoutQuotes(item);
    if (FORM_NAMES.test(own)) return `it names a form in "${item.slice(0, 80)}"; say what the question is about instead`;
    if (/\[[A-Z][A-Z-]+\]/.test(own)) return `it has a form in brackets in "${item.slice(0, 80)}"; leave it out`;
    if (QUESTION_CODE.test(own)) return `it has a question number in "${item.slice(0, 80)}"; say what the question is about instead`;
    for (const [rx, what] of BANNED) if (rx.test(own)) return `it uses ${what} in "${item.slice(0, 80)}"`;
    const words = item.split(/\s+/).length;
    if (words > 75) return `an item runs ${words} words (75 at most): "${item.slice(0, 60)}..."`;
    const heading = item.replace(/^\d+\.\s*/, '').split('\n')[0];
    const head = /^([^:]{1,60}):/.exec(heading);
    if (!head) return `an item has no short heading ending in a colon: "${item.slice(0, 60)}"`;
    if (head[1].split(/\s+/).length > 6) return `the heading "${head[1]}" is long; 2 to 5 plain words`;
  }
  return '';
}

/** "Hi Aron and Jane," from full names (Keeva replaces it with the names they go by). */
function greetingFor(names) {
  const first = (names || []).map((n) => String(n).trim().split(/\s+/)[0]).filter(Boolean);
  if (!first.length) return 'Hi there,';
  const who = first.length <= 2 ? first.join(' and ') : `${first.slice(0, -1).join(', ')} and ${first[first.length - 1]}`;
  return `Hi ${who},`;
}

/** A finding's ask with any sentence naming a form or a number taken out. */
function plainAsk(ask) {
  const sentences = String(ask || '').trim().split(/(?<=[.?!])\s+(?=[A-Z"])/);
  const kept = sentences.filter((s) => !FORM_NAMES.test(withoutQuotes(s)) && !QUESTION_CODE.test(withoutQuotes(s)));
  return kept.join(' ').trim();
}

/**
 * THE FALLBACK: plain lines from the findings themselves. A mandate's own
 * text (already written for sellers) goes word for word; a model finding
 * keeps its ask without the sentences that name a form, else a gentle
 * "Could you take another look at this one?" (the link opens to it).
 */
function fallbackSellerEmail({ sellerNames, items }) {
  const lines = (items || []).map((it) => {
    const ask = it.fixed ? String(it.ask || '').trim() : plainAsk(it.ask) || 'Could you take another look at this one?';
    return `${String(it.heading || 'One more thing').replace(/\s*\([^)]*\)\s*$/, '').replace(/:\s*$/, '')}:\n${ask}`;
  });
  return numberItems([greetingFor(sellerNames), OPEN_ONE, ...lines, CLOSING, SIGN_OFF].join('\n\n'));
}

const STYLE = `You rewrite an email from Megan, a California transaction coordinator, to a home SELLER about
their disclosure answers. Sellers are capable adults who do not know real estate forms. Warm, short,
plain, in Megan's voice.

RULES
- Keep the greeting line as given. Then exactly: "${OPEN_MANY}" (or, for one item: "${OPEN_ONE}")
- One item per finding, in the order given. Each item: a heading of 2 to 5 plain words and a colon
  (the finding's heading as given), then one or two sentences on its own line.
- Say what they wrote, where it does not line up in everyday words ("where it asks about water coming
  into the house"), and what you recommend ("I would recommend changing that to "Yes" so they match.").
  When it helps, give them the words: For the explanation you can write: "...".
- NEVER a form name or abbreviation (TDS, SPQ, Transfer Disclosure Statement...), never a question
  number (C8, 15D), never "the forms", "duplicate", "section", "need". Never explain what a form is.
- An item marked FIXED is copied exactly as given, heading and text.
- At most 75 words an item. No dashes. Do not number the items (the code does).
- Then exactly: "${CLOSING}" and then "${SIGN_OFF}" on its own line. Nothing after it.

Return ONLY the email text.`;

/**
 * The seller email, checked: the review's own if it passes, else one rewrite
 * (told why), else the fallback. `call` is the Claude transport (a stub in checks).
 * Returns { body, source: 'review' | 'rewrite' | 'fallback', why }.
 */
async function sellerEmail({ body, sellerNames, items, call, model, address = '' }) {
  const first = numberItems(body);
  let why = checkSellerEmail(first);
  if (!why) return { body: first, source: 'review', why: '' };
  console.warn(`[seller-voice] ${address}: review email not used (${why})`);
  if (call) {
    const brief = (items || []).map((it, i) => `${i + 1}. ${it.fixed ? 'FIXED ' : ''}heading: ${it.heading}\n   ${it.fixed ? 'text' : 'what to ask'}: ${it.ask}${it.seller_wrote ? `\n   the seller wrote: ${it.seller_wrote}` : ''}`).join('\n');
    let note = `THE EMAIL YOU ARE REWRITING WAS NOT USABLE: ${why}.`;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const raw = await call({
          fn: 'seller-voice',
          model,
          effort: 'medium',
          maxTokens: 4000,
          note: address,
          content: [{ type: 'text', text: `${STYLE}\n\nGREETING: ${greetingFor(sellerNames)}\n\nFINDINGS\n${brief}\n\nTHE EMAIL\n${body}\n\n${note}` }],
        });
        const out = numberItems(String(raw || '').replace(/```[a-z]*|```/g, '').trim());
        why = checkSellerEmail(out);
        if (!why) return { body: out, source: 'rewrite', why: '' };
        console.warn(`[seller-voice] ${address}: rewrite ${attempt + 1} not used (${why})`);
        note = `YOUR LAST ANSWER WAS NOT USABLE: ${why}. Fix that.`;
      } catch (err) {
        console.warn(`[seller-voice] ${address}: rewrite ${attempt + 1} failed: ${err.message}`);
      }
    }
  }
  return { body: fallbackSellerEmail({ sellerNames, items }), source: 'fallback', why };
}

module.exports = { sellerEmail, checkSellerEmail, numberItems, fallbackSellerEmail, plainAsk, greetingFor, OPEN_ONE, OPEN_MANY, CLOSING, STYLE };
