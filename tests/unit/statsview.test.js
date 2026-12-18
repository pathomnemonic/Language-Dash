import { describe, it, expect, beforeEach, vi } from 'vitest';
import { renderPerformance, cardMasteryDistribution, liveCards } from '../../js/statsview.js';
import { storage } from '../../js/storage.js';
import { CARDS } from '../../js/cardhub.js';

const DAY = 86400000;

function ui() {
  return { onStudyPlanRun: vi.fn(), startFlashcardSession: vi.fn(), showQuickReview: vi.fn(), show: vi.fn(), _showToast: vi.fn() };
}
function mount(u) {
  document.body.innerHTML = '<div id="c"></div>';
  const c = document.getElementById('c');
  renderPerformance(c, u || ui());
  return c;
}
function seed() {
  const now = Date.now();
  CARDS.slice(0, 120).forEach((c, i) => {
    storage.data.cards.cardStats[c.id] = { seen: 4, correct: i % 5 === 0 ? 1 : 4, wrong: i % 5 === 0 ? 3 : 0, lastSeen: now - DAY, stability: 8, difficulty: 5, lastReview: now - DAY, due: now + ((i % 9) - 3) * DAY, interval: 8 };
    storage.data.cards.subjectStats[c.subj] = { correct: 60, wrong: 10 };
  });
}

describe('Performance tab', () => {
  beforeEach(() => { localStorage.clear(); storage.data = null; storage.load(); });

  it('a new player sees a calm page: today card, three tiles and folded sections, not a wall of text', () => {
    const c = mount();
    expect(c.querySelector('.perf-hero')).not.toBeNull();
    expect(c.querySelectorAll('.perf-tile')).toHaveLength(3);
    const sections = [...c.querySelectorAll('details.perf-section')];
    expect(sections.map((s) => s.querySelector('.perf-title').textContent)).toEqual(['Reviews coming up', 'Topics', 'Trickiest words', 'Lifetime', 'Plan settings']);
    expect(sections.every((s) => !s.open)).toBe(true);
    // the page shows little text until something is opened
    expect(c.textContent.length).toBeLessThan(700);
  });

  it('lifetime hint counts answers, not distinct words: "1 answer" after one encounter, "2 answers" after two (issue 44)', () => {
    storage.set('totalEncounters', 1);
    expect(mount().querySelector('#perf-lifetime .perf-hint').textContent).toBe('1 answer');
    storage.set('totalEncounters', 2);
    expect(mount().querySelector('#perf-lifetime .perf-hint').textContent).toBe('2 answers');
  });

  it('lifetime shows a thousands separator and the grid labels the count Answers (issue 44)', () => {
    storage.set('totalEncounters', 1080);
    const c = mount();
    expect(c.querySelector('#perf-lifetime .perf-hint').textContent).toBe('1,080 answers');
    const sec = c.querySelector('#perf-lifetime');
    sec.open = true; sec.dispatchEvent(new Event('toggle'));
    const stats = [...sec.querySelectorAll('.perf-stat')].map((s) => s.textContent.replace(/\s+/g, ' ').trim());
    expect(stats[0]).toBe('1,080Answers');
  });

  it('the Today bar renders empty at 0 words and shows real progress after an answer (issue 43)', () => {
    expect(mount().querySelector('.perf-hero .perf-bar-fill').style.width).toBe('0%');
    storage.addStudiedToday(1);
    expect(mount().querySelector('.perf-hero .perf-bar-fill').style.width).toBe('5%');
  });

  it('shows one next study step on a big button, with no list of other suggestions', () => {
    seed();
    const u = ui();
    const c = mount(u);
    expect(c.querySelector('.perf-next-title').textContent).toMatch(/^Review \d+ due$/);
    expect(c.querySelector('.perf-more')).toBeNull();
    expect(c.textContent).not.toMatch(/Also worth doing/);
    [...c.querySelectorAll('.perf-hero > .perf-step-buttons button')].find((b) => /Run it/.test(b.textContent)).click();
    expect(u.onStudyPlanRun).toHaveBeenCalledTimes(1);
    expect(u.onStudyPlanRun.mock.calls[0][0].length).toBeGreaterThan(0);
    [...c.querySelectorAll('.perf-hero > .perf-step-buttons button')].find((b) => /Flashcards/.test(b.textContent)).click();
    expect(u.startFlashcardSession).toHaveBeenCalled();
  });

  it('shows due, accuracy and days to the exam as numbers, and a tile opens its section', () => {
    seed();
    storage.data.progression.totalCorrect = 70;
    storage.data.progression.totalWrong = 30;
    storage.set('examDate', new Date(Date.now() + 40 * DAY).toISOString().slice(0, 10));
    const c = mount();
    const tiles = [...c.querySelectorAll('.perf-tile')].map((t) => t.textContent.replace(/\s+/g, ' ').trim());   // (no aria-label: the visible text is the accessible name, WCAG 2.5.3)
    expect(tiles[0]).toMatch(/\d+ ?Due now$/);
    expect(tiles[1]).toMatch(/70% ?Accuracy$/);
    expect(tiles[2]).toMatch(/(39|40)d ?To goal$/);
    c.querySelectorAll('.perf-tile')[1].click();
    expect(c.querySelector('#perf-subjects').open).toBe(true);
    expect(c.querySelector('#perf-subjects').textContent).toMatch(/Solid|Learning|Mastered|New/);
    expect(c.textContent).not.toMatch(/remembered|memory/i); // no memory estimate: it did not mean anything obvious
  });

  it('subject rows show the level next to the numbers behind it, and weak concepts open a review; settings save', () => {
    seed();
    const u = ui();
    const c = mount(u);
    c.querySelector('#perf-subjects').open = true; c.querySelector('#perf-subjects').dispatchEvent(new Event('toggle'));
    const row = c.querySelector('#perf-subjects .perf-row');
    expect(row.textContent).toMatch(/\d+% correct\s+·\s+\d+ answered/);
    expect(row.querySelector('.perf-bar')).not.toBeNull();
    c.querySelector('#perf-weak').open = true; c.querySelector('#perf-weak').dispatchEvent(new Event('toggle'));
    c.querySelector('.perf-weak').click();
    expect(u.showQuickReview).toHaveBeenCalled();
    c.querySelector('#perf-settings').open = true; c.querySelector('#perf-settings').dispatchEvent(new Event('toggle'));
    const sel = c.querySelector('#retentionSelect');
    sel.value = '0.95'; sel.dispatchEvent(new Event('change'));
    expect(storage.get('targetRetention')).toBe(0.95);
    const date = c.querySelector('#examDateInput');
    date.value = '2027-03-01'; date.dispatchEvent(new Event('change'));
    expect(storage.get('examDate')).toBe('2027-03-01');
  });

  it('all caught up offers to play instead', () => {
    const u = ui();
    const now = Date.now();
    storage.data.settings.dailyGoal = 5;
    storage.data.progression.dailyStudied = undefined;
    CARDS.slice(0, 30).forEach((c) => { storage.data.cards.cardStats[c.id] = { seen: 3, correct: 3, wrong: 0, lastSeen: now, stability: 30, difficulty: 4, lastReview: now, due: now + 20 * DAY }; });
    const studied = vi.spyOn(storage, 'getStudiedToday').mockReturnValue(50);
    const c = mount(u);
    // nothing is due and the goal is met, so the plan is empty: the hero says so,
    // and its button leads to a run (the plan may still suggest a weak subject on other days)
    expect(c.querySelector('.perf-next-title')).not.toBeNull();
    expect(c.querySelector('.perf-next-title').textContent).toMatch(/All caught up/);
    const play = [...c.querySelectorAll('button')].find((b) => /Play a run/.test(b.textContent));
    expect(play).toBeTruthy();
    play.click();
    expect(u.show).toHaveBeenCalledWith('screenHome');
    studied.mockRestore();
  });
});

describe('plan buttons and imported flashcards', () => {
  it('"Run it" never sends flashcard-only cards to the runner', async () => {
    const { stepButtons } = await import('../../js/statsview.js');
    const onStudyPlanRun = vi.fn();
    const ui = { onStudyPlanRun, _showToast: vi.fn(), startFlashcardSession: vi.fn() };
    const cards = [
      { id: 'f1', subj: 'Cardiology', enabledModes: ['flashcard'] },
      { id: 'q1', subj: 'Cardiology' },
      { id: 'q2', subj: 'Cardiology', enabledModes: ['study', 'endless'] }
    ];
    const plan = { dueIds: ['f1', 'q1', 'q2'], dueCount: 3 };
    const row = stepButtons(ui, { kind: 'due', count: 3 }, plan, cards, false);
    row.querySelector('.btn-green').click();
    expect(onStudyPlanRun).toHaveBeenCalledWith(['q1', 'q2']);
    // only flashcard-only cards: nothing for the runner, and the player is told where to go
    onStudyPlanRun.mockClear();
    const only = stepButtons(ui, { kind: 'due', count: 1 }, { dueIds: ['f1'], dueCount: 1 }, cards, false);
    only.querySelector('.btn-green').click();
    expect(onStudyPlanRun).not.toHaveBeenCalled();
    expect(ui._showToast).toHaveBeenCalledWith(expect.stringMatching(/flashcards/i));
  });

  it('never shows an accuracy from a handful of answers (one answer is not "100%")', () => {
    localStorage.clear(); storage.data = null; storage.load();
    const c0 = CARDS[0];
    storage.data.cards.cardStats[c0.id] = { seen: 1, correct: 1, wrong: 0, lastSeen: Date.now(), stability: 1, difficulty: 5, lastReview: Date.now(), due: Date.now() + DAY, interval: 1 };
    storage.data.cards.subjectStats[c0.subj] = { correct: 1, wrong: 0 };
    storage.data.progression.totalCorrect = 1;
    storage.data.progression.totalWrong = 0;
    const c = mount();
    // the Accuracy tile waits for 10 answers
    const acc = [...c.querySelectorAll('.perf-tile')].find((t) => /Accuracy/i.test(t.textContent));
    expect(acc.textContent).not.toMatch(/100%/);
    // the question-type list shows no percentage and says how to get one
    c.querySelector('#perf-subjects').open = true;
    c.querySelector('#perf-subjects').dispatchEvent(new Event('toggle'));
    expect(c.querySelector('#perf-subjects').textContent).not.toMatch(/100%/);
    expect(c.querySelector('#perf-subjects').textContent).toMatch(/accuracy after 10/);
  });
});

// ===== Priority 5 appended tests (D5) =====

describe('Stats screen: headline figures and mastery distribution (Priority 5)', () => {
  beforeEach(() => { localStorage.clear(); storage.data = null; storage.load(); });

  // D5 (a): with a seeded save whose study streak is 5 and best is 9, the Stats screen
  // shows both the current streak 5 and the longest streak 9.
  it('shows current streak and longest streak on the summary strip', () => {
    const todayKey = storage.getTodayKey();
    storage.data.progression.studyStreak = 5;
    storage.data.progression.lastStudyDate = todayKey;
    storage.data.progression.bestStudyStreak = 9;
    storage.data.progression.streakShields = 0;

    const c = mount();
    const strip = c.querySelector('.perf-summary-strip');
    expect(strip).not.toBeNull();

    const figs = [...strip.querySelectorAll('.perf-summary-fig')];
    const figTexts = figs.map((f) => ({
      value: f.querySelector('.perf-summary-fig-value').textContent,
      label: f.querySelector('.perf-summary-fig-label').textContent
    }));

    const current = figTexts.find((f) => f.label === 'Current streak');
    expect(current).toBeTruthy();
    expect(current.value).toBe('5');

    const longest = figTexts.find((f) => f.label === 'Longest streak');
    expect(longest).toBeTruthy();
    expect(longest.value).toBe('9');
  });

  // D5 (b): with seeded dailyCounts, the today and this-week figures equal getStudiedToday()
  // and getWeeklyCards() for the same save, and the all-time figure is the answers count.
  it('shows today, this week and all-time figures matching the storage getters', () => {
    // Seed dailyCounts for today and a few days this week
    const todayKey = storage.getTodayKey();
    storage.data.history.dailyCounts[todayKey] = 12;

    // Seed a couple more days in the current week (Mon-Sun)
    const now = new Date();
    const dayOfWeek = now.getDay(); // 0=Sun
    const mondayOffset = dayOfWeek === 0 ? -6 : 1 - dayOfWeek;
    for (let d = 0; d < 3; d++) {
      const date = new Date(now.getTime() + (mondayOffset + d) * DAY);
      const key = date.toISOString().slice(0, 10);
      if (key !== todayKey) {
        storage.data.history.dailyCounts[key] = 8;
      }
    }

    storage.data.progression.totalEncounters = 543;

    const expectedToday = storage.getStudiedToday();
    const expectedWeek = storage.getWeeklyCards();
    const expectedAllTime = storage.get('totalEncounters');

    const c = mount();
    const strip = c.querySelector('.perf-summary-strip');
    const figs = [...strip.querySelectorAll('.perf-summary-fig')];
    const figTexts = figs.map((f) => ({
      value: f.querySelector('.perf-summary-fig-value').textContent,
      label: f.querySelector('.perf-summary-fig-label').textContent
    }));

    const todayFig = figTexts.find((f) => f.label === 'Today');
    expect(todayFig).toBeTruthy();
    expect(todayFig.value).toBe(String(expectedToday));

    const weekFig = figTexts.find((f) => f.label === 'This week');
    expect(weekFig).toBeTruthy();
    expect(weekFig.value).toBe(String(expectedWeek));

    const allTimeFig = figTexts.find((f) => f.label === 'All time');
    expect(allTimeFig).toBeTruthy();
    expect(allTimeFig.value).toBe(expectedAllTime.toLocaleString('en-US'));
  });

  // D5 (c): the mastery distribution counts sum to the live card total and a card with no
  // history counts as New.
  it('mastery distribution sums to the live card total; unseen cards count as New', () => {
    // Give some cards stats at different levels
    const now = Date.now();
    // Card 0: Mastered (50+ answers, 85%+)
    storage.data.cards.cardStats[CARDS[0].id] = { seen: 60, correct: 55, wrong: 5, lastSeen: now, stability: 30, difficulty: 3, lastReview: now, due: now + 30 * DAY };
    // Card 1: Solid (25+ answers, 70%+)
    storage.data.cards.cardStats[CARDS[1].id] = { seen: 30, correct: 25, wrong: 5, lastSeen: now, stability: 10, difficulty: 5, lastReview: now, due: now + 10 * DAY };
    // Card 2: Learning (10+ answers, below thresholds for Solid)
    storage.data.cards.cardStats[CARDS[2].id] = { seen: 15, correct: 8, wrong: 7, lastSeen: now, stability: 3, difficulty: 7, lastReview: now, due: now + 2 * DAY };
    // Card 3: New (fewer than 10 answers)
    storage.data.cards.cardStats[CARDS[3].id] = { seen: 3, correct: 2, wrong: 1, lastSeen: now, stability: 1, difficulty: 5, lastReview: now, due: now + DAY };
    // All other cards have no cardStats entry — they should count as New

    const c = mount();

    // Read from the rendered mastery chips
    const strip = c.querySelector('.perf-summary-strip');
    const chips = [...strip.querySelectorAll('.perf-mastery-chip')];
    expect(chips).toHaveLength(4);

    // Parse the counts out of the chip text (format: "icon count Level")
    const counts = {};
    chips.forEach((chip) => {
      const text = chip.textContent.trim();
      // e.g. "🌱 1234 New" — split on spaces, the number is at index 1, level at index 2+
      const parts = text.split(/\s+/);
      const num = parseInt(parts[1], 10);
      const level = parts.slice(2).join(' ');
      counts[level] = num;
    });

    // The sum must equal the total live cards
    const totalLive = liveCards().length;
    const sum = (counts['New'] || 0) + (counts['Learning'] || 0) + (counts['Solid'] || 0) + (counts['Mastered'] || 0);
    expect(sum).toBe(totalLive);

    // The helper agrees
    const dist = cardMasteryDistribution(liveCards());
    expect(dist.New + dist.Learning + dist.Solid + dist.Mastered).toBe(totalLive);

    // Cards with no history count as New: at least (totalLive - 4) of them must be New
    expect(dist.New).toBeGreaterThanOrEqual(totalLive - 4);
    expect(dist.Mastered).toBeGreaterThanOrEqual(1);
    expect(dist.Solid).toBeGreaterThanOrEqual(1);
    expect(dist.Learning).toBeGreaterThanOrEqual(1);
  });

  // D5 (d): a lapsed streak (last study date beyond shield cover) shows current streak 0 on the
  // Stats screen while the longest streak still shows.
  it('a lapsed streak shows current 0 and longest streak still shows', () => {
    // Last study date was 5 days ago, no shields — streak has fully lapsed
    const now = new Date();
    const fiveDaysAgo = new Date(now.getTime() - 5 * DAY);
    const lapsedKey = fiveDaysAgo.toISOString().slice(0, 10);

    storage.data.progression.studyStreak = 12;
    storage.data.progression.lastStudyDate = lapsedKey;
    storage.data.progression.bestStudyStreak = 15;
    storage.data.progression.streakShields = 0;

    const c = mount();
    const strip = c.querySelector('.perf-summary-strip');
    const figs = [...strip.querySelectorAll('.perf-summary-fig')];
    const figTexts = figs.map((f) => ({
      value: f.querySelector('.perf-summary-fig-value').textContent,
      label: f.querySelector('.perf-summary-fig-label').textContent
    }));

    const current = figTexts.find((f) => f.label === 'Current streak');
    expect(current).toBeTruthy();
    expect(current.value).toBe('0');

    const longest = figTexts.find((f) => f.label === 'Longest streak');
    expect(longest).toBeTruthy();
    expect(longest.value).toBe('15');
  });
});
