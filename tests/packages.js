// tests/packages.js
//
// THE BUYER PACKAGE'S REGRESSION TESTS (Megan, 2026-12-03, after a package
// that held the executed contract and missed half the disclosures). Each
// tests/packages/<deal>.json is the planner's real input from a stored job
// (the files and their page maps, the text checks) plus what Megan's
// correction says must be in the package and must stay out. Runs the same
// planPackage live runs use, with no Drive (so our own drop-ins, like the
// WFDA, are not part of these tests; they come from the deal folder).
//
//   node tests/packages.js        (also run by npm run test:audit)

const fs = require('fs');
const path = require('path');
const P = require('../netlify/functions/lib/package-plan');

const DIR = path.join(__dirname, 'packages');

function runPackages(only = []) {
  const files = fs.existsSync(DIR) ? fs.readdirSync(DIR).filter((f) => f.endsWith('.json') && (!only.length || only.some((o) => f.includes(o)))).sort() : [];
  return files.map((file) => {
    const t = JSON.parse(fs.readFileSync(path.join(DIR, file), 'utf8'));
    const plan = P.planPackage({ address: t.address, files: t.files, extras: t.extras || [], dropIns: {}, flags: t.flags || {}, identified: t.identified || {}, priorSale: t.priorSale || {} });
    const labels = plan.units.map((u) => String(u.label || ''));
    const has = (s) => labels.some((l) => l.toLowerCase().includes(s.toLowerCase()));
    const e = t.expect || {};
    const fails = [];
    for (const s of e.in || []) if (!has(s)) fails.push(`package should hold "${s}"`);
    for (const s of e.notIn || []) if (has(s)) fails.push(`package must NOT hold "${s}"`);
    for (const s of e.onceOnly || []) if (labels.filter((l) => l.toLowerCase().includes(s.toLowerCase())).length > 1) fails.push(`"${s}" must be in the package once`);
    for (const x of e.notInFrom || []) {
      const bad = plan.units.filter((u) => u.src && u.src.type === 'file' && u.src.n === x.file);
      if (bad.length) fails.push(`nothing from file ${x.file} (${x.why}), found: ${bad.map((u) => u.label).join('; ')}`);
    }
    for (const s of e.attached || []) if (!plan.attachments.some((a) => String(a.name).toLowerCase().includes(s.toLowerCase()))) fails.push(`should be attached separately: "${s}"`);
    for (const x of e.noPages || []) {
      const bad = plan.units.filter((u) => u.src && u.src.type === 'file' && u.src.n === x.file && (u.pages || []).some((p) => p >= x.from && p <= x.to));
      if (bad.length) fails.push(`no page ${x.from}-${x.to} of file ${x.file} (${x.why}), found: ${bad.map((u) => u.label).join('; ')}`);
    }
    for (const x of e.attachedPages || []) {
      const n = plan.attachments.filter((a) => a.name === x.name).reduce((k, a) => k + ((a.src && a.src.pages) || []).length, 0);
      if (n !== x.count) fails.push(`"${x.name}" should hold ${x.count} pages, holds ${n}`);
    }
    for (const s of e.leftOutWhy || []) if (!plan.leftOut.some((l) => String(l.why).toLowerCase().includes(s.toLowerCase()))) fails.push(`"left out" should give the reason "${s}"`);
    return { t, fails, labels };
  });
}

module.exports = { runPackages };

if (require.main === module) {
  const res = runPackages(process.argv.slice(2).filter((a) => !a.startsWith('--')));
  for (const r of res) {
    console.log(`${r.fails.length ? 'FAIL' : 'PASS'}  package: ${r.t.deal}`);
    for (const f of r.fails) console.log(`        - ${f}`);
    if (process.argv.includes('--show')) r.labels.forEach((l, i) => console.log(`        ${i + 1}. ${l}`));
  }
  process.exit(res.some((r) => r.fails.length) ? 1 : 0);
}
