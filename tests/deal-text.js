// tests/deal-text.js
//
// NO DEAL IN THE CODE (CLAUDE.md standing rule 1, Megan 2026-12-03: code
// written around one property's address "is why they aren't carrying over as
// general rules moving forward"). Scans every code file outside tests/,
// node_modules, .netlify and local/ for:
//   - a street number followed by a street name ("1234 Some St", "99 N Main Ave");
//   - a known deal name or nickname (tests/deal-names.json).
// Each hit is reported with its file and line, and whether it sits in a
// comment or in the code itself. It is a RATCHET: the run fails only when the
// count rises above tests/deal-text-baseline.json. Part of npm run test:audit (tests/run.js);
// run alone with: node tests/deal-text.js
//
// checks/ holds the older unit tests and is treated like tests/.
// Markdown files are notes, not code, and are not scanned (CLAUDE.md lists the
// nicknames in its own rule).

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
// checks/ is the older set of unit tests (made-up or real deal data, like tests/); it may name deals.
const SKIP_DIRS = new Set(['node_modules', '.netlify', 'local', 'tests', 'checks', '.git']);
const EXT = /\.(js|cjs|mjs|ts|html|json|toml)$/;
const SKIP_FILES = new Set(['package-lock.json']);

const SUFFIX = '(?:St|Street|Ave|Avenue|Blvd|Boulevard|Dr|Drive|Rd|Road|Ln|Lane|Way|Pl|Place|Ct|Court|Ter|Terrace|Cir|Circle|Pkwy|Hwy|Trl|Trail|Pkwy|Sq|Loop|Row|Walk|Path)';
// "533 Lincoln Blvd", "2238 W 28th St", "1222 N Kings Rd", "20371 Bluffside" is caught by the names list.
const STREET = new RegExp(`\\b\\d{2,6}(?:-\\d{1,6})?\\s+(?:[NSEW]\\.?\\s+)?(?:\\d{1,3}(?:st|nd|rd|th)|[A-Z][a-z]+(?:\\s+[A-Z][a-z]+)?)\\s+${SUFFIX}\\b`, 'g');

function lists() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'deal-names.json'), 'utf8'));
}

/**
 * EVERY DEAL THAT HAS A TEST, BY ITS STREET (2026-12-03): the street name of
 * each tests/deals/<deal>.json, so "2647 E Wilson" is caught with or without
 * its "Ave", and a new test deal is covered without editing a list. A house
 * number is required in front, so a common word ("Wilson") alone is never a hit.
 */
function testDealStreets() {
  const dir = path.join(__dirname, 'deals');
  const out = new Set();
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.json'))) {
    let deal = '';
    try { deal = String(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).deal || ''); } catch { continue; }
    const m = /^\s*\d{1,6}(?:\s*-\s*\d{1,6})?\s+(?:[NSEW]\.?\s+)?(.+?)(?:\s+(?:St|Street|Ave|Avenue|Blvd|Boulevard|Dr|Drive|Rd|Road|Ln|Lane|Way|Pl|Place|Ct|Court|Ter|Terrace|Cir|Circle|Pkwy|Hwy|Trl|Trail))?\b\.?(?:\s*#\s*\w+)?(?:\s*\(.*\))?\s*$/.exec(deal);
    if (m && /^[A-Za-z]/.test(m[1])) out.add(m[1].trim());
  }
  return [...out];
}

function namesPattern() {
  const { names, people = [] } = lists();
  const streets = testDealStreets().map((n) => `\\d{2,6}\\s+(?:[NSEW]\\.?\\s+)?${n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')}`);
  const esc = [...names, ...people].map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+'));
  return new RegExp(`\\b(?:${[...esc, ...streets].join('|')})\\b`, 'gi');
}

function files(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) files(path.join(dir, e.name), out); continue; }
    if (EXT.test(e.name) && !SKIP_FILES.has(e.name)) out.push(path.join(dir, e.name));
  }
  return out;
}

/** Whether position `at` on this line is inside a comment: a block comment still open, a // before it, or a comment line. */
function inComment(line, at, blockOpen) {
  if (blockOpen) return true;
  const t = line.trim();
  if (/^(\/\/|\/\*|\*|<!--)/.test(t)) return true;
  const open = line.lastIndexOf('/*', at);
  if (open >= 0 && line.indexOf('*/', open) < 0) return true;
  const slashes = line.indexOf('//');
  return slashes >= 0 && slashes < at && !/https?:$/.test(line.slice(0, slashes));
}

/** Whether a block comment is still open at the end of this line, given whether one was open at its start. */
function blockAfter(line, open) {
  let o = open;
  for (let i = 0; i < line.length - 1; i++) {
    const two = line.slice(i, i + 2);
    if (!o && two === '//') break;
    if (!o && two === '/*') { o = true; i++; } else if (o && two === '*/') { o = false; i++; }
  }
  return o;
}

function scan() {
  const NAMES = namesPattern();
  const FAKE = new RegExp(`\\b(?:${(lists().placeholders || []).join('|')})\\b`);
  const hits = [];
  for (const file of files(ROOT)) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    let block = false;
    lines.forEach((line, i) => {
      const openAtStart = block;
      block = /\.(js|cjs|mjs|ts)$/.test(file) ? blockAfter(line, block) : false;
      if (line.length > 2000) return; // minified or data blobs
      const found = new Map();
      for (const re of [STREET, NAMES]) {
        re.lastIndex = 0;
        let m;
        while ((m = re.exec(line))) {
          if (re === STREET && FAKE.test(m[0])) continue; // "100 Example Ave" is made up, not a deal
          if (![...found.keys()].some((k) => k.includes(m[0]))) found.set(m[0], m.index);
        }
      }
      for (const [text, at] of found) hits.push({ file: path.relative(ROOT, file), line: i + 1, text, comment: inComment(line, at, openAtStart), source: line.trim().slice(0, 160) });
    });
  }
  return hits;
}

/**
 * THE RATCHET (Megan, 2026-12-03): fail only when the count goes up from
 * tests/deal-text-baseline.json. Below the baseline passes, with a reminder to
 * lower it so the cleanup cannot quietly slide back.
 */
function ratchet(hits = scan()) {
  const { count: baseline } = JSON.parse(fs.readFileSync(path.join(__dirname, 'deal-text-baseline.json'), 'utf8'));
  const n = hits.length;
  const inCode = hits.filter((h) => !h.comment).length;
  const counts = `${n} mention(s) outside tests/ (${inCode} in code, ${n - inCode} in comments)`;
  if (n > baseline) return { ok: false, line: `FAIL  no new deal in the code: ${counts}, up from the baseline of ${baseline}. Run node tests/deal-text.js for the list.` };
  if (n < baseline) return { ok: true, line: `PASS  no new deal in the code: ${counts}, below the baseline of ${baseline}. Lower "count" in tests/deal-text-baseline.json to ${n}.` };
  return { ok: true, line: `PASS  no new deal in the code: ${counts}, at the baseline.` };
}

module.exports = { scan, ratchet };

if (require.main === module) {
  const hits = scan();
  const code = hits.filter((h) => !h.comment);
  for (const h of hits) console.log(`${h.comment ? 'comment' : 'CODE   '}  ${h.file}:${h.line}  "${h.text}"`);
  const r = ratchet(hits);
  console.log(`\n${r.line}`);
  process.exit(r.ok ? 0 : 1);
}
