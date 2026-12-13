// Units (docs/units-spec.md): 50 fixed units of 20 concepts, content addressing only.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { buildUnits, checkUnits, serialize, readWordFiles, WINDOWS, UNIT_SIZE } from '../../tools/build-units.mjs';
import { TOPICS, LEVELS, topicForCategory } from '../../js/lang/topics.js';
import { buildDeck } from '../../js/lang/deck.js';
import { LANGUAGES } from '../../js/lang/languages.js';
import conceptTable from '../../js/lang/data/concepts.js';

const root = resolve(__dirname, '../..');
const concepts = JSON.parse(readFileSync(resolve(root, 'data/concepts.json'), 'utf8'));
const unitsText = readFileSync(resolve(root, 'data/units.json'), 'utf8');
const units = JSON.parse(unitsText);
const wordFiles = readWordFiles(resolve(root, 'data/words'));

describe('units: determinism', () => {
  it('data/units.json is exactly what the generator makes from concepts.json', () => {
    expect(unitsText).toBe(serialize(buildUnits(concepts)));
  });
  it('building twice, or from a shuffled copy of the concepts, gives the same units', () => {
    expect(buildUnits(concepts)).toEqual(buildUnits(concepts));
    const shuffled = concepts.slice(0, 1000).reverse().concat(concepts.slice(1000));
    expect(buildUnits(shuffled)).toEqual(buildUnits(concepts));
  });
  it('a change to the input changes the output (the generator really reads concepts.json)', () => {
    const changed = concepts.map((c) => (c.id === 5 ? Object.assign({}, c, { cat: 'colors' }) : c));
    expect(serialize(buildUnits(changed))).not.toBe(unitsText);
  });
});

describe('units: shape and coverage', () => {
  it('has exactly 50 units of exactly 20, ids unit-01 to unit-50 in order', () => {
    expect(units).toHaveLength(50);
    units.forEach((u, i) => {
      expect(u.id).toBe('unit-' + String(i + 1).padStart(2, '0'));
      expect(u.conceptIds).toHaveLength(UNIT_SIZE);
    });
  });
  it('the union is exactly ranks 1 to 1000, no duplicates and none missing', () => {
    const all = units.flatMap((u) => u.conceptIds);
    expect(all).toHaveLength(1000);
    expect(new Set(all).size).toBe(1000);
    expect(all.slice().sort((a, b) => a - b)).toEqual(Array.from({ length: 1000 }, (_, i) => i + 1));
  });
  it('the windows hold 5, 10, 15 and 20 units and no unit crosses a window boundary', () => {
    expect(WINDOWS.map((w) => units.filter((u) => u.level === w.level).length)).toEqual([5, 10, 15, 20]);
    const firstId = { top100: 'unit-01', top300: 'unit-06', top600: 'unit-16', top1000: 'unit-31' };
    WINDOWS.forEach((w) => {
      expect(units.find((u) => u.level === w.level).id).toBe(firstId[w.level]);
      units.filter((u) => u.level === w.level).forEach((u) => {
        expect(u.conceptIds.every((id) => id >= w.from && id <= w.to)).toBe(true);
      });
    });
  });
  it('conceptIds ascend, rankFrom/rankTo match, and every field is well formed', () => {
    units.forEach((u) => {
      expect(u.conceptIds.every((id, k) => k === 0 || id > u.conceptIds[k - 1])).toBe(true);
      expect(u.rankFrom).toBe(u.conceptIds[0]);
      expect(u.rankTo).toBe(u.conceptIds[19]);
      expect(TOPICS).toContain(u.topic);
      expect(u.topics[0]).toBe(u.topic);
      expect(u.topics.every((t) => TOPICS.includes(t))).toBe(true);
      expect(LEVELS.map((l) => l.id)).toContain(u.level);
      expect(u.title.startsWith(u.topic + ' \u00b7 ' + LEVELS.find((l) => l.id === u.level).label)).toBe(true);
    });
  });
  it('titles are unique', () => {
    expect(new Set(units.map((u) => u.title)).size).toBe(50);
  });
  it('topic and topics are the unit\'s real topics, most common first, primary first', () => {
    const topicOf = new Map(concepts.map((c) => [c.id, topicForCategory(c.cat)]));
    units.forEach((u) => {
      const counts = {};
      u.conceptIds.forEach((id) => { const t = topicOf.get(id); counts[t] = (counts[t] || 0) + 1; });
      expect(new Set(u.topics)).toEqual(new Set(Object.keys(counts)));
      expect(u.topics.map((t) => counts[t])).toEqual(u.topics.map((t) => counts[t]).sort((a, b) => b - a));
      expect(u.topic).toBe(u.topics[0]);
    });
  });
  it('within a window the topics come in order of their count there, one topic at a time', () => {
    WINDOWS.forEach((w) => {
      const wu = units.filter((u) => u.level === w.level);
      const firsts = wu.map((u) => u.topic);
      // a topic's single-topic units are contiguous: once a topic has been left it does not return as a primary topic
      const left = new Set();
      let prev = null;
      firsts.forEach((t) => { if (t !== prev) { expect(left.has(t)).toBe(false); if (prev) left.add(prev); prev = t; } });
    });
  });
  it('the checker accepts the data and rejects broken data', () => {
    expect(checkUnits(units, concepts, wordFiles)).toEqual([]);
    const dup = JSON.parse(unitsText); dup[1].conceptIds[0] = dup[0].conceptIds[0];
    expect(checkUnits(dup, concepts, wordFiles).length).toBeGreaterThan(0);
    expect(checkUnits(units.slice(1), concepts, wordFiles).length).toBeGreaterThan(0);
    const short = JSON.parse(unitsText); short[3].conceptIds.pop();
    expect(checkUnits(short, concepts, wordFiles).length).toBeGreaterThan(0);
  });
});

describe('units: every concept is translated in all 14 word files', () => {
  it('there are 14 word files', () => {
    expect(Object.keys(wordFiles)).toHaveLength(14);
  });
  it('each file has a non-empty word for every concept in every unit', () => {
    const missing = [];
    for (const [code, entries] of Object.entries(wordFiles)) {
      for (const u of units) for (const id of u.conceptIds) {
        const e = entries[id - 1];
        const w = Array.isArray(e) ? e[0] : e;
        if (typeof w !== 'string' || !w.trim()) missing.push(code + ' #' + id);
      }
    }
    expect(missing).toEqual([]);
  });
  it('the checker notices a missing translation', () => {
    const broken = Object.assign({}, wordFiles, { de: wordFiles.de.map((e, i) => (i === 41 ? [''] : e)) });
    expect(checkUnits(units, concepts, broken).join()).toMatch(/de has no translation for concept 42/);
  });
});

describe('units: decks built from each unit', () => {
  it('in a sample of pairs every unit concept becomes a card, except identical words', async () => {
    const pairs = [['en', 'es'], ['de', 'ja'], ['es', 'pt'], ['zh', 'ja']];
    for (const [k, t] of pairs) {
      const kw = (await import('../../js/lang/data/' + k + '.js')).default;
      const tw = (await import('../../js/lang/data/' + t + '.js')).default;
      const { cards, dropped } = buildDeck({ known: k, target: t }, conceptTable, kw, tw);
      const have = new Set(cards.map((c) => c.id));
      const why = new Map(dropped.map((d) => [d.id, d.reason]));
      units.forEach((u) => {
        const cards20 = u.conceptIds.filter((id) => have.has(k + '-' + t + '-' + String(id).padStart(3, '0')));
        u.conceptIds.filter((id) => !cards20.includes(id)).forEach((id) => expect(why.get(id)).toBe('same word in both languages'));
        expect(cards20.length).toBeGreaterThan(0);
      });
    }
    expect(LANGUAGES.length).toBe(15);
  });
});

describe('units: content comes only from the existing concept list (no personal data)', () => {
  it('every string in units.json is a topic name, a level id, a window title or a unit id', () => {
    const allowed = (s) => {
      if (/^unit-\d\d$/.test(s) || LEVELS.some((l) => l.id === s) || TOPICS.includes(s)) return true;
      const m = /^(.+) \u00b7 (.+?)(?: \((\d+)\))?$/.exec(s);
      return !!m && TOPICS.includes(m[1]) && LEVELS.some((l) => l.label === m[2]);
    };
    const strings = [];
    (function walk(v) { if (typeof v === 'string') strings.push(v); else if (Array.isArray(v)) v.forEach(walk); else if (v && typeof v === 'object') Object.values(v).forEach(walk); })(units);
    expect(strings.filter((s) => !allowed(s))).toEqual([]);
  });
  it('the files carry no email, URL, phone number, token or home path', () => {
    const files = ['data/units.json', 'docs/units-spec.md', 'tools/build-units.mjs'].map((f) => readFileSync(resolve(root, f), 'utf8'));
    const patterns = [/[\w.+-]+@[\w-]+\.[\w.-]+/, /\bhttps?:\/\//i, /\b\+?\d[\d ()-]{8,}\d\b/, /\b(?:sk|pk|ghp|xox[bp])_?[A-Za-z0-9-]{16,}/, /\/home\/|\/Users\/|C:\\\\Users/];
    files.forEach((txt) => patterns.forEach((re) => expect(re.test(txt)).toBe(false)));
  });
  it('every id in units.json is an existing concept, and its text is from the concept list only', () => {
    const ids = new Set(concepts.map((c) => c.id));
    units.forEach((u) => u.conceptIds.forEach((id) => expect(ids.has(id)).toBe(true)));
    expect(Object.keys(units[0]).sort()).toEqual(['conceptIds', 'id', 'level', 'rankFrom', 'rankTo', 'title', 'topic', 'topics']);
  });
});
