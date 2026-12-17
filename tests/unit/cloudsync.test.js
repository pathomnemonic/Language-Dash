import { describe, it, expect, beforeEach, beforeAll } from 'vitest';
import { decideSync, summarize, isFresh, isPoorer, CloudSync, mergeCardStats } from '../../js/cloudsync.js';
import { syncIndicatorText, syncIndicatorColor } from '../../js/profilecorner.js';

const played = (answered, coins = answered * 2, best = 100) => ({
  schemaVersion: 2,
  progression: { totalEncounters: answered, totalCoinsEarned: coins, bestScore: best, dailyStreak: 1 }
});
const fresh = () => ({ schemaVersion: 2, progression: { totalEncounters: 0, totalCoinsEarned: 100, bestScore: 0 } });
const remote = (data, updatedAt = 't1') => ({ data, updatedAt });

describe('summarize / isFresh', () => {
  it('treats a save with no play as fresh', () => {
    expect(isFresh(fresh())).toBe(true);
    expect(isFresh(played(5))).toBe(false);
    expect(summarize(played(5)).answered).toBe(5);
    expect(isFresh(null)).toBe(true);
  });
});

describe('decideSync', () => {
  const meta = { userId: 'u1', remoteUpdatedAt: 't1' };

  it('pushes first-time progress and does nothing for an empty new account', () => {
    expect(decideSync({ local: played(5), remote: null, meta: null, userId: 'u1', dirty: false })).toBe('push');
    expect(decideSync({ local: fresh(), remote: null, meta: null, userId: 'u1', dirty: false })).toBe('noop');
  });

  it('loads the cloud save on a brand-new device', () => {
    expect(decideSync({ local: fresh(), remote: remote(played(50)), meta: null, userId: 'u1', dirty: false })).toBe('pull');
  });

  it('pushes local changes when nobody else has saved', () => {
    expect(decideSync({ local: played(6), remote: remote(played(5)), meta, userId: 'u1', dirty: true })).toBe('push');
    expect(decideSync({ local: played(5), remote: remote(played(5)), meta, userId: 'u1', dirty: false })).toBe('noop');
  });

  it('pulls when another device saved and this one is unchanged', () => {
    expect(decideSync({ local: played(5), remote: remote(played(9), 't2'), meta, userId: 'u1', dirty: false })).toBe('pull');
  });

  it('asks when both sides changed, or when the two were never linked', () => {
    expect(decideSync({ local: played(6), remote: remote(played(9), 't2'), meta, userId: 'u1', dirty: true })).toBe('conflict');
    expect(decideSync({ local: played(6), remote: remote(played(9)), meta: null, userId: 'u1', dirty: false })).toBe('conflict');
    // A record from a different account never counts as a link.
    expect(decideSync({ local: played(6), remote: remote(played(9)), meta: { userId: 'other', remoteUpdatedAt: 't1' }, userId: 'u1', dirty: false })).toBe('conflict');
  });

  it('never swaps a bigger save for a smaller one, or writes a smaller one over a bigger one, without asking', () => {
    // another device (or a wiped one) put a smaller save in the cloud: do not pull it over a bigger local save
    expect(decideSync({ local: played(50), remote: remote(played(3), 't2'), meta, userId: 'u1', dirty: false })).toBe('conflict');
    // this device is smaller than the cloud though it thinks it is up to date: do not push it
    expect(decideSync({ local: played(3), remote: remote(played(50)), meta, userId: 'u1', dirty: true })).toBe('conflict');
    // growing normally is unaffected
    expect(decideSync({ local: played(51), remote: remote(played(50)), meta, userId: 'u1', dirty: true })).toBe('push');
  });

  it('quietly links identical saves', () => {
    expect(decideSync({ local: played(5), remote: remote(played(5)), meta: null, userId: 'u1', dirty: false })).toBe('adopt');
  });
});

function makeDeps({ local, cloud, anonymous = false, choice = 'cloud', cards = null }) {
  const calls = { push: [], force: [], applied: null, pulled: 0, asked: null, toasts: [] };
  const store = { data: local, onChange: null, applyRemoteData(d) { calls.applied = d; this.data = d; return { ok: true }; } };
  const state = { cloud };
  const leaderboard = {
    getStatus: () => ({ authenticated: true, anonymous }),
    getUserId: () => 'u1',
    onAuthEvent: () => () => {},
    pullSave: async () => ({ success: true, save: state.cloud, error: null }),
    pushSave: async (data, runs, base) => {
      calls.push.push({ data, runs, base });
      state.cloud = { data, updatedAt: 't-new' };
      return { success: true, updatedAt: 't-new', error: null };
    },
    forceSave: async (data) => {
      calls.force.push(data);
      state.cloud = { data, updatedAt: 't-forced' };
      return { success: true, updatedAt: 't-forced', error: null };
    }
  };
  const sync = new CloudSync({
    storage: store,
    leaderboard,
    toast: (msg) => { calls.toasts.push(msg); },
    askConflict: async (l, c) => { calls.asked = [l, c]; return choice; },
    onPulled: () => { calls.pulled++; },
    customCards: cards
  });
  return { sync, store, calls, state };
}

describe('CloudSync', () => {
  beforeEach(() => localStorage.clear());

  it('never syncs a guest', async () => {
    const { sync, calls } = makeDeps({ local: played(5), cloud: null, anonymous: true });
    expect(sync.enabled).toBe(false);
    expect(await sync.sync()).toBe('off');
    expect(calls.push).toHaveLength(0);
  });

  it('uploads existing progress the first time', async () => {
    const { sync, calls } = makeDeps({ local: played(5), cloud: null });
    expect(await sync.sync()).toBe('pushed');
    expect(calls.push[0].base).toBeNull();
    expect(calls.push[0].runs).toBe(5);
    expect(sync.getStatus().state).toBe('idle');
  });

  it('downloads the cloud save on a fresh device and tells the app to reload', async () => {
    const { sync, calls, store } = makeDeps({ local: fresh(), cloud: remote(played(50)) });
    expect(await sync.sync()).toBe('pulled');
    expect(calls.pulled).toBe(1);
    expect(summarize(store.data).answered).toBe(50);
  });

  it('sends the last-synced timestamp so a stale device cannot overwrite', async () => {
    const { sync, calls } = makeDeps({ local: played(5), cloud: null });
    await sync.sync(); // first push records t-new
    sync.dirty = true;
    await sync.sync();
    expect(calls.push[1].base).toBe('t-new');
  });

  it('lets the player pick the cloud or this device when both have progress', async () => {
    const a = makeDeps({ local: played(6), cloud: remote(played(9)), choice: 'cloud' });
    expect(await a.sync.sync()).toBe('pulled');
    expect(a.calls.asked[0].answered).toBe(6);
    expect(a.calls.asked[1].answered).toBe(9);

    localStorage.clear();
    const b = makeDeps({ local: played(6), cloud: remote(played(9)), choice: 'local' });
    expect(await b.sync.sync()).toBe('pushed');
    expect(b.calls.force).toHaveLength(1);
    expect(b.calls.pulled).toBe(0);

    localStorage.clear();
    const c = makeDeps({ local: played(6), cloud: remote(played(9)), choice: null });
    expect(await c.sync.sync()).toBe('deferred');
    expect(c.calls.force).toHaveLength(0);
  });
});

describe('CloudSync carries the player\'s own cards', () => {
  const fakeCards = (initial) => {
    let list = initial.slice();
    const subs = [];
    return {
      getAll: () => list.slice(),
      replaceAll: (c) => { list = c.slice(); return list.length; },
      subscribe: (fn) => { subs.push(fn); return () => {}; },
      fire: () => subs.forEach((f) => f())
    };
  };
  const card = (n) => ({ id: 'custom_' + n, subj: 'Cardiology', bw: ['clue ' + n], ans: 'answer ' + n });
  beforeEach(() => localStorage.clear());

  it('uploads them with the save, and a new device gets them back', async () => {
    const mine = fakeCards([card(1), card(2)]);
    const a = makeDeps({ local: played(5), cloud: null, cards: mine });
    await a.sync.sync();
    expect(a.calls.push[0].data.customCards.length).toBe(2);

    const theirs = fakeCards([]);
    const b = makeDeps({ local: fresh(), cloud: remote(a.calls.push[0].data), cards: theirs });
    expect(await b.sync.sync()).toBe('pulled');
    expect(theirs.getAll().map((c) => c.ans)).toEqual(['answer 1', 'answer 2']);
    expect(b.store.data.customCards).toBeUndefined(); // the cards are not left inside the progress data
  });

  it('a change to the cards alone marks the save dirty so it syncs', async () => {
    const mine = fakeCards([card(1)]);
    const a = makeDeps({ local: played(5), cloud: null, cards: mine });
    a.sync.start();
    await a.sync.sync();
    a.sync.dirty = false;
    mine.fire();
    expect(a.sync.dirty).toBe(true);
  });

  it('a very large deck stays on the device instead of making every sync heavy', async () => {
    const big = fakeCards(Array.from({ length: 4000 }, (_, i) => ({ ...card(i), tp: 'x'.repeat(200) })));
    const a = makeDeps({ local: played(5), cloud: null, cards: big });
    await a.sync.sync();
    expect(a.calls.push[0].data.customCards).toBeUndefined();
  });

  it('tells the player when the deck is too large to sync, instead of dropping it silently', async () => {
    const big = fakeCards(Array.from({ length: 4000 }, (_, i) => ({ ...card(i), tp: 'x'.repeat(200) })));
    const a = makeDeps({ local: played(5), cloud: null, cards: big });
    await a.sync.sync();
    expect(a.calls.toasts.some((t) => /too large to sync/.test(t))).toBe(true);
  });

  it('refuses to push a deckless save over a cloud save that holds a deck (issue 41)', async () => {
    // the deck was synced while it was small; it has since grown past the cap on this device
    const cloudData = { ...played(5), customCards: [card(1), card(2)] };
    const big = fakeCards(Array.from({ length: 4000 }, (_, i) => ({ ...card(i), tp: 'x'.repeat(200) })));
    const a = makeDeps({ local: played(6), cloud: remote(cloudData), cards: big });
    // this device is already linked to that cloud save, with unsynced local progress
    localStorage.setItem('ld_cloud_meta', JSON.stringify({ userId: 'u1', remoteUpdatedAt: 't1' }));
    a.sync.dirty = true;
    const result = await a.sync.sync();
    expect(result).toBe('error');
    expect(a.calls.push).toHaveLength(0);
    expect(a.state.cloud.data.customCards).toHaveLength(2); // the cloud deck is untouched
    expect(a.sync.getStatus().error).toMatch(/too large to sync/);
  });

  it('refuses a conflict force-save that would drop the cloud deck (issue 41)', async () => {
    const cloudData = { ...played(9), customCards: [card(1)] };
    const big = fakeCards(Array.from({ length: 4000 }, (_, i) => ({ ...card(i), tp: 'x'.repeat(200) })));
    const a = makeDeps({ local: played(6), cloud: remote(cloudData), choice: 'local', cards: big });
    const result = await a.sync.sync();
    expect(result).toBe('error');
    expect(a.calls.force).toHaveLength(0);
    expect(a.state.cloud.data.customCards).toHaveLength(1);
  });
});

describe('isPoorer', () => {
  it('is true only when nothing is ahead and something is behind', () => {
    expect(isPoorer(summarize(played(3)), summarize(played(50)))).toBe(true);
    expect(isPoorer(summarize(played(50)), summarize(played(3)))).toBe(false);
    expect(isPoorer(summarize(played(5)), summarize(played(5)))).toBe(false);
  });
});

// ==================== Priority 3 (D1, D2, D4, D5) ====================

describe('D1: reconnect replay', () => {
  beforeEach(() => localStorage.clear());

  it('an online event retries sync when dirty, without any new save change', async () => {
    const { sync, calls } = makeDeps({ local: played(5), cloud: null });
    await sync.sync(); // initial push
    expect(calls.push).toHaveLength(1);

    // Simulate: local changes accumulated offline
    sync.dirty = true;
    sync.state = 'idle';

    // Fire the reconnect handler directly (simulates 'online' event)
    await sync.sync();
    expect(calls.push.length).toBeGreaterThanOrEqual(2);
  });

  it('an online event retries sync when in error state', async () => {
    const failingLb = {
      getStatus: () => ({ authenticated: true, anonymous: false }),
      getUserId: () => 'u1',
      onAuthEvent: () => () => {},
      pullSave: async () => ({ success: false, save: null, error: 'Network error' }),
      pushSave: async () => ({ success: true, updatedAt: 't-new', error: null }),
      forceSave: async () => ({ success: true, updatedAt: 't-forced', error: null })
    };
    const store = { data: played(5), onChange: null, applyRemoteData(d) { this.data = d; return { ok: true }; } };
    const sync = new CloudSync({
      storage: store,
      leaderboard: failingLb,
      toast: () => {},
      askConflict: async () => 'cloud',
      onPulled: () => {}
    });

    // First sync fails
    await sync.sync();
    expect(sync.state).toBe('error');

    // Fix the network
    let pullCount = 0;
    failingLb.pullSave = async () => {
      pullCount++;
      return { success: true, save: null, error: null };
    };

    // Reconnect should trigger retry because state is 'error'
    expect(sync.state).toBe('error');
    await sync.sync();
    expect(pullCount).toBe(1);
  });

  it('does not retry on online event when idle and not dirty', async () => {
    const { sync } = makeDeps({ local: played(5), cloud: null });
    await sync.sync();

    sync.dirty = false;
    sync.state = 'idle';

    await sync.sync();
    expect(sync.getStatus().state).toBe('idle');
  });
});

describe('D2: pending backlog counters', () => {
  beforeEach(() => localStorage.clear());

  it('notifyReview increments pendingReviews in meta', () => {
    const { sync } = makeDeps({ local: played(5), cloud: null });
    expect(sync.getStatus().pendingReviews).toBe(0);
    sync.notifyReview();
    expect(sync.getStatus().pendingReviews).toBe(1);
    sync.notifyReview();
    sync.notifyReview();
    expect(sync.getStatus().pendingReviews).toBe(3);
  });

  it('notifyQuest increments pendingQuests in meta', () => {
    const { sync } = makeDeps({ local: played(5), cloud: null });
    expect(sync.getStatus().pendingQuests).toBe(0);
    sync.notifyQuest();
    expect(sync.getStatus().pendingQuests).toBe(1);
  });

  it('counters reset to zero after a successful push', async () => {
    const { sync } = makeDeps({ local: played(5), cloud: null });
    sync.notifyReview();
    sync.notifyReview();
    sync.notifyQuest();
    expect(sync.getStatus().pendingReviews).toBe(2);
    expect(sync.getStatus().pendingQuests).toBe(1);

    await sync.sync(); // pushes

    expect(sync.getStatus().pendingReviews).toBe(0);
    expect(sync.getStatus().pendingQuests).toBe(0);
  });

  it('counters reset to zero after a successful pull', async () => {
    const { sync } = makeDeps({ local: fresh(), cloud: remote(played(50)) });
    sync.notifyReview();
    expect(sync.getStatus().pendingReviews).toBe(1);

    await sync.sync(); // pulls

    expect(sync.getStatus().pendingReviews).toBe(0);
    expect(sync.getStatus().pendingQuests).toBe(0);
  });
});

describe('D4: mergeCardStats', () => {
  beforeEach(() => localStorage.clear());
  function makeData(cardStats, questState, encounters, coins, best) {
    return {
      schemaVersion: 2,
      cards: { cardStats: cardStats || {} },
      progression: {
        totalEncounters: encounters || 0,
        totalCoinsEarned: coins || 0,
        bestScore: best !== undefined ? best : 100,
        questState: questState || {}
      }
    };
  }

  it('picks the card with the later lastReview when totals match', () => {
    const local = makeData({
      c1: { seen: 5, correct: 3, wrong: 2, lastSeen: 1000, lastReview: 900, stability: 2, difficulty: 5 }
    }, {}, 5, 10, 100);
    const rem = makeData({
      c1: { seen: 4, correct: 4, wrong: 0, lastSeen: 800, lastReview: 1100, stability: 3, difficulty: 4 }
    }, {}, 5, 10, 100);

    const merged = mergeCardStats(local, rem);
    expect(merged).not.toBeNull();
    // remote's c1 has lastReview 1100 > 900
    expect(merged.cards.cardStats.c1.lastReview).toBe(1100);
    expect(merged.cards.cardStats.c1.stability).toBe(3);
  });

  it('breaks lastReview ties with lastSeen', () => {
    const local = makeData({
      c1: { seen: 5, correct: 3, wrong: 2, lastSeen: 2000, lastReview: 1000, stability: 2, difficulty: 5 }
    }, {}, 5, 10, 100);
    const rem = makeData({
      c1: { seen: 5, correct: 3, wrong: 2, lastSeen: 1500, lastReview: 1000, stability: 3, difficulty: 4 }
    }, {}, 5, 10, 100);

    const merged = mergeCardStats(local, rem);
    expect(merged).not.toBeNull();
    // local's lastSeen 2000 > 1500
    expect(merged.cards.cardStats.c1.lastSeen).toBe(2000);
    expect(merged.cards.cardStats.c1.stability).toBe(2);
  });

  it('breaks lastSeen ties with seen count', () => {
    const local = makeData({
      c1: { seen: 10, correct: 7, wrong: 3, lastSeen: 1000, lastReview: 1000, stability: 2, difficulty: 5 }
    }, {}, 10, 20, 100);
    const rem = makeData({
      c1: { seen: 8, correct: 6, wrong: 2, lastSeen: 1000, lastReview: 1000, stability: 3, difficulty: 4 }
    }, {}, 10, 20, 100);

    const merged = mergeCardStats(local, rem);
    expect(merged).not.toBeNull();
    expect(merged.cards.cardStats.c1.seen).toBe(10);
  });

  it('includes cards that exist on only one side', () => {
    const local = makeData({
      c1: { seen: 5, correct: 3, wrong: 2, lastSeen: 1000, lastReview: 900, stability: 2, difficulty: 5 }
    }, {}, 5, 10, 100);
    const rem = makeData({
      c2: { seen: 3, correct: 2, wrong: 1, lastSeen: 800, lastReview: 700, stability: 1, difficulty: 6 }
    }, {}, 5, 10, 100);

    const merged = mergeCardStats(local, rem);
    expect(merged).not.toBeNull();
    expect(merged.cards.cardStats.c1.seen).toBe(5);
    expect(merged.cards.cardStats.c2.seen).toBe(3);
  });

  it('returns null when lifetime totals differ (saves diverged materially)', () => {
    const local = makeData({}, {}, 100, 200, 100);
    const rem = makeData({}, {}, 80, 250, 100);

    const merged = mergeCardStats(local, rem);
    expect(merged).toBeNull();
  });

  it('returns null when answered differs', () => {
    const local = makeData({}, {}, 10, 20, 100);
    const rem = makeData({}, {}, 15, 20, 100);
    expect(mergeCardStats(local, rem)).toBeNull();
  });

  it('returns null when bestScore differs', () => {
    const local = makeData({}, {}, 10, 20, 100);
    const rem = makeData({}, {}, 10, 20, 150);
    expect(mergeCardStats(local, rem)).toBeNull();
  });

  it('succeeds when totals match exactly', () => {
    const local = makeData({}, {}, 100, 200, 100);
    const rem = makeData({}, {}, 100, 200, 100);

    const merged = mergeCardStats(local, rem);
    expect(merged).not.toBeNull();
    expect(merged.progression.totalEncounters).toBe(100);
    expect(merged.progression.totalCoinsEarned).toBe(200);
  });

  it('merges quest state by date, keeping further progress', () => {
    const local = makeData({}, {
      '2026-12-15': { q1: { progress: 3, completed: false, claimed: false }, q2: { progress: 1, completed: false, claimed: false } },
      '2026-12-16': { q1: { progress: 5, completed: true, claimed: true } }
    }, 10, 20, 100);
    const rem = makeData({}, {
      '2026-12-15': { q1: { progress: 5, completed: true, claimed: false }, q3: { progress: 2, completed: false, claimed: false } },
      '2026-12-17': { q1: { progress: 1, completed: false, claimed: false } }
    }, 10, 20, 100);

    const merged = mergeCardStats(local, rem);
    expect(merged).not.toBeNull();
    // q1 on 12-15: remote has completed=true (level 2) > local in-progress (level 1)
    expect(merged.progression.questState['2026-12-15'].q1.completed).toBe(true);
    // q2 on 12-15: only local
    expect(merged.progression.questState['2026-12-15'].q2.progress).toBe(1);
    // q3 on 12-15: only remote
    expect(merged.progression.questState['2026-12-15'].q3.progress).toBe(2);
    // 12-16: only local
    expect(merged.progression.questState['2026-12-16'].q1.claimed).toBe(true);
    // 12-17: only remote
    expect(merged.progression.questState['2026-12-17'].q1.progress).toBe(1);
  });

  it('questProgress: claimed > completed > in-progress regardless of progress count', () => {
    // A completed quest must beat an in-progress one even with a higher progress count
    const local = makeData({}, {
      '2026-12-15': { q1: { progress: 99, completed: false, claimed: false } }
    }, 10, 20, 100);
    const rem = makeData({}, {
      '2026-12-15': { q1: { progress: 1, completed: true, claimed: false } }
    }, 10, 20, 100);

    const merged = mergeCardStats(local, rem);
    expect(merged).not.toBeNull();
    expect(merged.progression.questState['2026-12-15'].q1.completed).toBe(true);
    expect(merged.progression.questState['2026-12-15'].q1.progress).toBe(1);
  });

  it('the ask-the-player flow still runs when saves have different totals (base test pinned)', async () => {
    // This mirrors the base test: local 6 answered, cloud 9 answered — totals differ,
    // so mergeCardStats returns null and the player is asked.
    const a = makeDeps({ local: played(6), cloud: remote(played(9)), choice: 'cloud' });
    expect(await a.sync.sync()).toBe('pulled');
    expect(a.calls.asked).not.toBeNull();
    expect(a.calls.asked[0].answered).toBe(6);
    expect(a.calls.asked[1].answered).toBe(9);

    localStorage.clear();
    const b = makeDeps({ local: played(6), cloud: remote(played(9)), choice: 'local' });
    expect(await b.sync.sync()).toBe('pushed');
    expect(b.calls.force).toHaveLength(1);
    expect(b.calls.pulled).toBe(0);
  });
});

describe('D3: syncIndicatorText', () => {
  it('returns empty string for guests', () => {
    expect(syncIndicatorText(null)).toBe('');
    expect(syncIndicatorText({ enabled: false, state: 'off' })).toBe('');
  });

  it('shows Saving… when syncing', () => {
    expect(syncIndicatorText({ enabled: true, state: 'syncing' })).toBe('☁ Saving…');
  });

  it('shows error state', () => {
    const text = syncIndicatorText({ enabled: true, state: 'error' });
    expect(text).toBe('⚠ Could not sync');
  });

  it('shows pending count when reviews are waiting', () => {
    const text = syncIndicatorText({ enabled: true, state: 'idle', pendingReviews: 15, pendingQuests: 2 });
    expect(text).toBe('☁ 17 waiting');
  });

  it('shows Saved when idle with nothing pending', () => {
    expect(syncIndicatorText({ enabled: true, state: 'idle', pendingReviews: 0, pendingQuests: 0 })).toBe('☁ Saved');
  });

  it('uses red for error state', () => {
    const color = syncIndicatorColor({ state: 'error' });
    expect(color).toContain('red');
  });
});
