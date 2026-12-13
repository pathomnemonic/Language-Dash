// Builds data/units.json: 50 fixed, named, ordered units of 20 concepts covering ranks 1 to 1,000 exactly once.
// A unit is content addressing only (it names concept ids from data/concepts.json). Spec: docs/units-spec.md.
//
//   node tools/build-units.mjs           write data/units.json (deterministic: same input, same bytes)
//   node tools/build-units.mjs --check   verify data/units.json is exactly what the generator makes, that it satisfies every
//                                        rule in the spec, and that every concept is translated in every word file (exit 1 on any problem)
import { readFileSync, writeFileSync, readdirSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TOPICS, LEVELS, topicForCategory } from '../js/lang/topics.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const UNIT_SIZE = 20;
/** The four windows, in order. `units` x 20 must equal the window's rank count. */
export const WINDOWS = Object.freeze([
  { level: 'top100', from: 1, to: 100, units: 5 },
  { level: 'top300', from: 101, to: 300, units: 10 },
  { level: 'top600', from: 301, to: 600, units: 15 },
  { level: 'top1000', from: 601, to: 1000, units: 20 }
]);

const pad = (n) => (n < 10 ? '0' + n : String(n));
const labelOf = (level) => LEVELS.find((l) => l.id === level).label;

/**
 * @param {{id:number, cat:string}[]} concepts data/concepts.json (id = frequency rank)
 * @returns {{id:string,title:string,topic:string,topics:string[],level:string,rankFrom:number,rankTo:number,conceptIds:number[]}[]}
 */
export function buildUnits(concepts) {
  const units = [];
  for (const w of WINDOWS) {
    const inWin = concepts.filter((c) => c.id >= w.from && c.id <= w.to).sort((a, b) => a.id - b.id); // by rank, whatever order the file is in
    if (inWin.length !== w.units * UNIT_SIZE) throw new Error('window ' + w.level + ' has ' + inWin.length + ' concepts, needs ' + w.units * UNIT_SIZE);
    // topics ordered by their count in this window (most first; ties keep the TOPICS order), concepts inside a topic by rank
    const byTopic = new Map();
    for (const c of inWin) {
      const t = topicForCategory(c.cat);
      if (!byTopic.has(t)) byTopic.set(t, []);
      byTopic.get(t).push(c.id);
    }
    const order = [...byTopic.keys()].sort((a, b) => byTopic.get(b).length - byTopic.get(a).length || TOPICS.indexOf(a) - TOPICS.indexOf(b));
    // One topic at a time: a unit that runs out of its topic carries on with the next topic, which makes it a mixed unit.
    const seq = [];
    for (const t of order) for (const id of byTopic.get(t)) seq.push({ id, topic: t });
    const seen = new Map(); // title -> how many units in this window already used it
    for (let u = 0; u < w.units; u++) {
      const chunk = seq.slice(u * UNIT_SIZE, (u + 1) * UNIT_SIZE);
      const counts = new Map();
      for (const e of chunk) counts.set(e.topic, (counts.get(e.topic) || 0) + 1);
      const firstSeen = [...counts.keys()];
      const topics = firstSeen.slice().sort((a, b) => counts.get(b) - counts.get(a) || firstSeen.indexOf(a) - firstSeen.indexOf(b));
      const conceptIds = chunk.map((e) => e.id).sort((a, b) => a - b);
      const base = topics[0] + ' · ' + labelOf(w.level);
      const n = (seen.get(base) || 0) + 1;
      seen.set(base, n);
      units.push({
        id: 'unit-' + pad(units.length + 1),
        title: n === 1 ? base : base + ' (' + n + ')',
        topic: topics[0],
        topics,
        level: w.level,
        rankFrom: conceptIds[0],
        rankTo: conceptIds[conceptIds.length - 1],
        conceptIds
      });
    }
  }
  return units;
}

export const serialize = (units) => '[\n' + units.map((u) => JSON.stringify(u)).join(',\n') + '\n]\n';

/** Every rule of the spec, checked against the data itself. Returns a list of problems (empty = fine). */
export function checkUnits(units, concepts, wordFiles) {
  const problems = [];
  const bad = (m) => problems.push(m);
  if (!Array.isArray(units) || units.length !== 50) { bad('needs exactly 50 units, has ' + (units && units.length)); return problems; }
  const owner = new Map();
  const known = new Set(concepts.map((c) => c.id));
  units.forEach((u, i) => {
    const want = 'unit-' + pad(i + 1);
    if (u.id !== want) bad('unit ' + (i + 1) + ' has id ' + u.id + ', expected ' + want);
    if (!Array.isArray(u.conceptIds) || u.conceptIds.length !== UNIT_SIZE) return bad(u.id + ' needs exactly ' + UNIT_SIZE + ' conceptIds');
    for (let k = 0; k < u.conceptIds.length; k++) {
      const id = u.conceptIds[k];
      if (!known.has(id)) bad(u.id + ' names concept ' + id + ' which is not in concepts.json');
      if (k && id <= u.conceptIds[k - 1]) bad(u.id + ' conceptIds are not strictly ascending at ' + id);
      if (owner.has(id)) bad('concept ' + id + ' is in both ' + owner.get(id) + ' and ' + u.id); else owner.set(id, u.id);
    }
    if (u.rankFrom !== u.conceptIds[0] || u.rankTo !== u.conceptIds[UNIT_SIZE - 1]) bad(u.id + ' rankFrom/rankTo do not match its concepts');
    const win = WINDOWS.find((w) => w.level === u.level);
    if (!win) bad(u.id + ' has unknown level ' + u.level);
    else if (u.conceptIds.some((id) => id < win.from || id > win.to)) bad(u.id + ' crosses the ' + u.level + ' window boundary');
    if (!TOPICS.includes(u.topic) || !Array.isArray(u.topics) || !u.topics.length || u.topics[0] !== u.topic || !u.topics.every((t) => TOPICS.includes(t))) bad(u.id + ' has bad topic/topics');
    if (typeof u.title !== 'string' || u.title.indexOf(u.topic) !== 0 || u.title.indexOf(labelOf(u.level)) < 0) bad(u.id + ' title must come from its primary topic and window label');
  });
  for (let id = 1; id <= 1000; id++) if (!owner.has(id)) bad('concept ' + id + ' is in no unit');
  if (owner.size !== 1000) bad('the units cover ' + owner.size + ' concepts, needs exactly 1000');
  WINDOWS.forEach((w) => { const n = units.filter((u) => u.level === w.level).length; if (n !== w.units) bad('window ' + w.level + ' has ' + n + ' units, needs ' + w.units); });
  if (wordFiles) {
    for (const [code, entries] of Object.entries(wordFiles)) {
      for (let id = 1; id <= 1000; id++) {
        const e = entries[id - 1];
        const w = Array.isArray(e) ? e[0] : e;
        if (typeof w !== 'string' || !w.trim()) bad('word file ' + code + ' has no translation for concept ' + id);
      }
    }
  }
  return problems;
}

export function readWordFiles(dir) {
  const out = {};
  for (const f of readdirSync(dir).filter((n) => /^[a-z]{2}\.json$/.test(n)).sort()) out[f.slice(0, 2)] = JSON.parse(readFileSync(resolve(dir, f), 'utf8'));
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const concepts = JSON.parse(readFileSync(resolve(root, 'data/concepts.json'), 'utf8'));
  const out = resolve(root, 'data/units.json');
  const text = serialize(buildUnits(concepts));
  if (process.argv.includes('--check')) {
    let have = '';
    try { have = readFileSync(out, 'utf8'); } catch { /* reported below */ }
    const problems = [];
    if (have !== text) problems.push('data/units.json is not what tools/build-units.mjs generates from data/concepts.json (run: node tools/build-units.mjs)');
    let units = [];
    try { units = JSON.parse(have); } catch { problems.push('data/units.json is not valid JSON'); }
    const files = readWordFiles(resolve(root, 'data/words'));
    if (Object.keys(files).length !== 14) problems.push('expected 14 word files, found ' + Object.keys(files).length);
    problems.push(...checkUnits(units, concepts, files));
    problems.slice(0, 60).forEach((p) => console.error('✖ ' + p));
    console.log(problems.length ? problems.length + ' problem(s).' : 'units OK: 50 units x ' + UNIT_SIZE + ' = ranks 1 to 1000 once each, translated in ' + Object.keys(files).length + ' word files.');
    process.exit(problems.length ? 1 : 0);
  }
  writeFileSync(out, text);
  console.log('wrote data/units.json (50 units)');
}
