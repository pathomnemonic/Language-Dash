import { describe, it, expect, beforeEach } from 'vitest';
import { GOALS, goalNeeded, ensureGoal } from '../../js/onboarding.js';
import { createPretest, PRETEST_LENGTH } from '../../js/lang/levels.js';
import { storage } from '../../js/storage.js';

// Fixture deck: the same pattern as levels.test.js
var deck = function (n) {
  return Array.from({ length: n }, function (_, i) {
    return { id: 'en-es-' + String(i + 1).padStart(3, '0'), rank: i + 1, bw: ['w' + (i + 1)], ans: 'a' + (i + 1), d: ['x' + (i + 1), 'y' + (i + 1)] };
  });
};

describe('GOALS', function () {
  it('holds exactly three entries: travel, school, fun', function () {
    expect(GOALS.length).toBe(3);
    expect(GOALS.map(function (g) { return g.id; })).toEqual(['travel', 'school', 'fun']);
  });

  it('no label or blurb contains an em dash', function () {
    GOALS.forEach(function (g) {
      expect(g.label).not.toMatch(/\u2014/);
      expect(g.blurb).not.toMatch(/\u2014/);
      expect(g.label).not.toMatch(/\u2013/);
      expect(g.blurb).not.toMatch(/\u2013/);
    });
  });
});

describe('goalNeeded', function () {
  beforeEach(function () { localStorage.clear(); storage.data = null; storage.load(); });

  it('returns true for a fresh save', function () {
    expect(goalNeeded(storage.get.bind(storage))).toBe(true);
  });

  it('returns false once learnerGoal is travel', function () {
    storage.set('learnerGoal', 'travel');
    expect(goalNeeded(storage.get.bind(storage))).toBe(false);
  });

  it('returns false once learnerGoal is school', function () {
    storage.set('learnerGoal', 'school');
    expect(goalNeeded(storage.get.bind(storage))).toBe(false);
  });

  it('returns false once learnerGoal is fun', function () {
    storage.set('learnerGoal', 'fun');
    expect(goalNeeded(storage.get.bind(storage))).toBe(false);
  });

  it('returns false once learnerGoal is skipped', function () {
    storage.set('learnerGoal', 'skipped');
    expect(goalNeeded(storage.get.bind(storage))).toBe(false);
  });

  it('returns false when totalEncounters > 0, even with no goal', function () {
    storage.data.progression.totalEncounters = 5;
    storage.save();
    expect(goalNeeded(storage.get.bind(storage))).toBe(false);
  });

  it('returns false when firstRunComplete is true, even with no goal', function () {
    storage.data.firstRunComplete = true;
    storage.save();
    expect(goalNeeded(storage.get.bind(storage))).toBe(false);
  });
});

describe('learnerGoal settings round trip', function () {
  beforeEach(function () { localStorage.clear(); storage.data = null; storage.load(); });

  it('a fresh save reads learnerGoal as empty string', function () {
    expect(storage.get('learnerGoal')).toBe('');
  });

  it('set then get returns the stored value', function () {
    storage.set('learnerGoal', 'travel');
    expect(storage.get('learnerGoal')).toBe('travel');
  });

  it('the value is inside the saved object (so it syncs), not in a localStorage key of its own', function () {
    storage.set('learnerGoal', 'school');
    var raw = JSON.parse(localStorage.getItem('langdash_save_v1'));
    expect(raw.settings.learnerGoal).toBe('school');
  });
});

describe('seedKnownCards', function () {
  beforeEach(function () { localStorage.clear(); storage.data = null; storage.load(); });

  it('seeding writes a stat with seen 1, correct 1, stability > 0, lastReview set, due in the future', function () {
    var count = storage.seedKnownCards(['en-es-001']);
    expect(count).toBe(1);
    var s = storage.getCardStat('en-es-001');
    expect(s.seen).toBe(1);
    expect(s.correct).toBe(1);
    expect(s.stability).toBeGreaterThan(0);
    expect(s.lastReview).toBeGreaterThan(0);
    expect(s.due).toBeGreaterThan(Date.now() - 1000);
  });

  it('seeding the same ids again changes nothing and returns 0', function () {
    storage.seedKnownCards(['en-es-002']);
    var before = JSON.stringify(storage.getCardStat('en-es-002'));
    var count = storage.seedKnownCards(['en-es-002']);
    expect(count).toBe(0);
    expect(JSON.stringify(storage.getCardStat('en-es-002'))).toBe(before);
  });

  it('a card with an existing stat is left alone', function () {
    storage.updateCardStat('en-es-003', false);
    var before = JSON.stringify(storage.getCardStat('en-es-003'));
    var count = storage.seedKnownCards(['en-es-003']);
    expect(count).toBe(0);
    expect(JSON.stringify(storage.getCardStat('en-es-003'))).toBe(before);
  });

  it('an empty list seeds 0', function () {
    expect(storage.seedKnownCards([])).toBe(0);
  });
});

describe('createPretest results()', function () {
  it('returns one record per question with the card id and the right flag matching the answers given', function () {
    var cards = deck(1000);
    var t = createPretest(cards, function () { return 0.5; });
    var answers = [];
    var q;
    var i = 0;
    while ((q = t.next())) {
      // Answer the first 8 correctly, the rest wrong
      var correct = i < 8;
      t.answer(correct ? q.correctIndex : -1);
      answers.push({ id: q.card.id, right: correct });
      i++;
    }
    expect(i).toBe(PRETEST_LENGTH);
    var results = t.results();
    expect(results.length).toBe(PRETEST_LENGTH);
    for (var j = 0; j < results.length; j++) {
      expect(results[j].id).toBe(answers[j].id);
      expect(results[j].right).toBe(answers[j].right);
      expect(typeof results[j].rank).toBe('number');
    }
  });
});
