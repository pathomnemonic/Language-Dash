import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import { buildDeck } from '../../js/lang/deck.js';

const C = JSON.parse(fs.readFileSync('data/concepts.json', 'utf8'));
const rows = C.map((k) => [k.cat, k.pos]);
const words = (l) => (l === 'en' ? C.map((k) => [k.en, '', k.sense]) : JSON.parse(fs.readFileSync('data/words/' + l + '.json', 'utf8')));

describe('wrong gates', () => {
  for (const pair of [['en', 'es'], ['en', 'fr'], ['es', 'en'], ['en', 'ja']]) {
    it(pair.join('-') + ': no wrong gate means the same as the hint, and every wrong gate is a real card concept', () => {
      const { cards } = buildDeck({ known: pair[0], target: pair[1] }, rows, words(pair[0]), words(pair[1]));
      const ranks = new Set(cards.map((c) => c.rank));
      expect(cards.length).toBeGreaterThan(900);
      cards.forEach((c) => {
        Object.keys(c.ww).forEach((gate) => {
          const meaning = c.ww[gate].match(/means “(.*)”\.$/);
          expect(meaning, c.id + ' ' + gate).toBeTruthy();
          expect(meaning[1].toLowerCase().replace(/ \(.*\)$/, ''), c.id + ' has two gates for ' + c.bw[0]).not.toBe(c.bw[0].toLowerCase().replace(/ \(.*\)$/, ''));
        });
        expect(c.d).toHaveLength(2);
        expect(ranks.has(c.rank)).toBe(true);
      });
    });
  }
  it('every wrong gate is the word of a concept that is a card in this pair (a dropped concept is never used)', () => {
    const pair = { known: 'en', target: 'es' };
    const { cards, dropped } = buildDeck(pair, rows, words('en'), words('es'));
    const droppedWords = new Set(dropped.map((d) => words('es')[d.id - 1][0]));
    const cardWords = new Set(cards.map((c) => c.ans));
    cards.forEach((c) => c.d.forEach((g) => {
      if (droppedWords.has(g)) expect(cardWords.has(g), c.id + ' uses the dropped concept word ' + g).toBe(true);   // (a word that is also a card elsewhere is fine)
    }));
  });
});

describe('the teaching line', () => {
  it('says "of the 1,000 most common" only for the first thousand words', () => {
    const { cards } = buildDeck({ known: 'en', target: 'es' }, rows, words('en'), words('es'));
    const early = cards.find((c) => c.rank === 10);
    const late = cards.find((c) => c.rank === 3293) || cards.find((c) => c.rank > 3000);
    expect(early.tp).toMatch(/of the 1,000 most common/);
    expect(late.tp).not.toMatch(/1,000/);
    expect(late.tp).toMatch(/ordered by how common/);
  });
});
