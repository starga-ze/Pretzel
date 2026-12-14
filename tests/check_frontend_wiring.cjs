const fs = require('fs');
const path = require('path');

const WWW = path.join(__dirname, '..', 'mgmtd', 'www');
const JS = path.join(WWW, 'js');
const BASELINE = path.join(__dirname, 'frontend_api.json');

const walk = (dir, out = []) => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '__pycache__') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
};

const rel = p => path.relative(JS, p).replace(/\\/g, '/');
const files = walk(JS).sort();
const src = new Map(files.map(p => [rel(p), fs.readFileSync(p, 'utf8')]));

let problems = 0;
const fail = (msg) => { problems++; console.log('  FAIL ' + msg); };

console.log('\nparse');
for (const [name, text] of src) {
  try { new (require('vm').Script)(text, { filename: name }); }
  catch (e) { fail(`${name}: ${e.message}`); }
}
if (!problems) console.log(`  ok   ${src.size} files parse`);

const ASSIGN = /\b(?:window\.)?NMS\.([A-Za-z_][A-Za-z0-9_]*)\s*=(?!=)/g;
const READ = /\b(?:window\.)?NMS\.([A-Za-z_][A-Za-z0-9_]*)/g;

const OPTIONAL = new Set(['draft', 'staging']);

const assignedBy = new Map();
const readBy = new Map();
for (const [name, text] of src) {
  for (const m of text.matchAll(ASSIGN)) {
    if (!assignedBy.has(m[1])) assignedBy.set(m[1], new Set());
    assignedBy.get(m[1]).add(name);
  }
  for (const m of text.matchAll(READ)) {
    if (!readBy.has(m[1])) readBy.set(m[1], new Set());
    readBy.get(m[1]).add(name);
  }
}

console.log('\nNMS symbols');
let dangling = 0;
for (const [sym, readers] of readBy) {
  if (assignedBy.has(sym)) continue;
  dangling++;
  fail(`NMS.${sym} is read by [${[...readers].join(', ')}] but never assigned`);
}
if (!dangling) console.log(`  ok   ${assignedBy.size} symbols, all assigned`);

console.log('\npage wiring');
const pages = fs.readdirSync(WWW).filter(f => f.endsWith('.html'));
for (const page of pages) {
  const html = fs.readFileSync(path.join(WWW, page), 'utf8');
  const listed = [...html.matchAll(/src="js\/([^"]+)"/g)].map(m => m[1]);
  const missingFile = listed.filter(f => !src.has(f));
  if (missingFile.length) { fail(`${page} lists missing file(s): ${missingFile.join(', ')}`); continue; }
  if (!listed.length) continue;

  const provided = new Set();
  listed.forEach(f => (src.get(f).matchAll(ASSIGN), 0));
  listed.forEach(f => { for (const m of src.get(f).matchAll(ASSIGN)) provided.add(m[1]); });

  const needed = new Set();
  listed.forEach(f => { for (const m of src.get(f).matchAll(READ)) needed.add(m[1]); });

  const gaps = [...needed].filter(s => !provided.has(s) && !OPTIONAL.has(s));
  if (gaps.length) fail(`${page}: reads NMS.{${gaps.join(', ')}} but no script on the page assigns them`);
}
if (!problems) console.log(`  ok   ${pages.length} pages wired`);

const current = Object.fromEntries([...assignedBy].map(([k, v]) => [k, [...v].sort()]).sort());
if (process.argv.includes('--write')) {
  fs.writeFileSync(BASELINE, JSON.stringify(current, null, 2) + '\n');
  console.log(`\nbaseline written: ${Object.keys(current).length} symbols`);
} else if (fs.existsSync(BASELINE)) {
  console.log('\nbaseline');
  const before = JSON.parse(fs.readFileSync(BASELINE, 'utf8'));
  const lost = Object.keys(before).filter(k => !(k in current));
  const added = Object.keys(current).filter(k => !(k in before));
  lost.forEach(k => fail(`NMS.${k} disappeared (was in ${before[k].join(', ')})`));
  if (added.length) console.log(`  note new symbols: ${added.join(', ')}`);
  if (!lost.length) console.log(`  ok   all ${Object.keys(before).length} recorded symbols still assigned`);
} else {
  console.log('\nbaseline: none recorded — run with --write to record the current surface');
}

console.log(problems ? `\n${problems} problem(s)\n` : '\nall checks passed\n');
process.exit(problems ? 1 : 0);
