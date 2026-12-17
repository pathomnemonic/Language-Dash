/**
 * cloudsync.js — keeps a signed-in player's progress saved to their account.
 *
 * Guests are never synced (their data lives on the device). Once a player has
 * an email account, progress is pushed shortly after it changes and pulled on
 * a new device. The decision logic is pure (decideSync) so it can be tested;
 * the CloudSync class wires it to storage and the leaderboard service.
 *
 * A device remembers the timestamp of the cloud save it last synced. The
 * server refuses a write based on an older timestamp, so two devices can never
 * silently overwrite each other; the player is asked instead.
 *
 * Priority 3 additions (D1–D4):
 *   D1: reconnect replay — an 'online' event (or native resume) triggers sync
 *       immediately when the save is dirty or the last sync errored.
 *   D2: pending backlog counters — pendingReviews / pendingQuests in ld_cloud_meta,
 *       exposed through getStatus(), reset on successful push or pull.
 *   D4: mergeCardStats — per-card merge used in the conflict path when safe.
 */
import { track } from './analytics/index.js';

var META_KEY = 'ld_cloud_meta';
var PUSH_DELAY_MS = 15000;

var hop = Object.prototype.hasOwnProperty;

/** Headline numbers used to compare two saves. */
export function summarize(data) {
  var p = (data && data.progression) || {};
  return {
    answered: Number(p.totalEncounters) || 0,
    coins: Number(p.totalCoinsEarned) || 0,
    best: Number(p.bestScore) || 0,
    streak: Number(p.studyStreak) || Number(p.dailyStreak) || 0
  };
}

/** A save with no play history (a brand-new device). */
export function isFresh(data) {
  var s = summarize(data);
  return s.answered === 0 && s.best === 0;
}

/** True when save `a` is plainly behind save `b`: nothing it counts is ahead, and something is behind. Lifetime counts only grow. */
export function isPoorer(a, b) {
  return a.answered <= b.answered && a.coins <= b.coins && (a.answered < b.answered || a.coins < b.coins);
}

function sameSummary(a, b) {
  return a.answered === b.answered && a.coins === b.coins && a.best === b.best;
}

/**
 * Decide what to do.
 * @param {object} input
 * @param {object} input.local - local save data
 * @param {{data: object, updatedAt: string}|null} input.remote - cloud save
 * @param {{userId: string, remoteUpdatedAt: string}|null} input.meta - last sync record
 * @param {string} input.userId
 * @param {boolean} input.dirty - local changes not yet pushed
 * @returns {'noop'|'push'|'pull'|'adopt'|'conflict'}
 *   adopt = both sides already match; just record the cloud timestamp.
 */
export function decideSync(input) {
  var local = input.local;
  var remote = input.remote;
  if (!remote) return isFresh(local) ? 'noop' : 'push';
  if (isFresh(local)) return 'pull';

  var meta = input.meta;
  if (meta && meta.userId === input.userId && meta.remoteUpdatedAt) {
    var ls = summarize(local);
    var rs = summarize(remote.data);
    if (meta.remoteUpdatedAt === remote.updatedAt) {
      if (!input.dirty) return 'noop';
      // never write a smaller save over a bigger one without asking
      return isPoorer(ls, rs) ? 'conflict' : 'push';
    }
    if (input.dirty) return 'conflict';
    // never swap a bigger save here for a smaller one from the cloud without asking
    return isPoorer(rs, ls) ? 'conflict' : 'pull';
  }
  // Never synced together: identical saves are simply linked, otherwise ask.
  if (sameSummary(summarize(local), summarize(remote.data))) return 'adopt';
  return 'conflict';
}

// ==================== D4: per-card merge ====================

/**
 * Pick the richer of two card-stat records by lastReview, then lastSeen, then seen count.
 * Returns 'a' or 'b'.
 */
function pickCard(a, b) {
  var aLR = Number(a && a.lastReview) || 0;
  var bLR = Number(b && b.lastReview) || 0;
  if (aLR !== bLR) return aLR > bLR ? 'a' : 'b';
  var aLS = Number(a && a.lastSeen) || 0;
  var bLS = Number(b && b.lastSeen) || 0;
  if (aLS !== bLS) return aLS > bLS ? 'a' : 'b';
  var aSeen = Number(a && a.seen) || 0;
  var bSeen = Number(b && b.seen) || 0;
  return aSeen >= bSeen ? 'a' : 'b';
}

/** Numeric progress level of a quest record for comparison.
 *  claimed (3) > completed (2) > in-progress with any count (1) > not started (0). */
function questProgress(q) {
  if (!q) return 0;
  if (q.claimed) return 3;
  if (q.completed) return 2;
  if (Number(q.progress) > 0 || q.started) return 1;
  return 0;
}

/**
 * Merge two saves' cards.cardStats record by record and progression.questState date by date.
 * Returns a deep copy of localData with merged card stats and quest state, or null if the
 * merge would decrease any lifetime counter compared to either side.
 *
 * The automatic merge is ONLY attempted when both sides agree on every lifetime total
 * (answered, coins, best). When totals differ the two saves diverged materially and the
 * existing ask-the-player flow must run instead — returning null signals that.
 *
 * Pure and tested (D5).
 *
 * @param {object} localData  - full save data (local)
 * @param {object} remoteData - full save data (remote/cloud)
 * @returns {object|null} merged save data, or null when merging is unsafe or inapplicable
 */
export function mergeCardStats(localData, remoteData) {
  // Gate: the merge fires only when lifetime totals match exactly.
  // When they differ, the saves diverged materially and the player must choose.
  var localSummary = summarize(localData);
  var remoteSummary = summarize(remoteData);
  if (localSummary.answered !== remoteSummary.answered ||
      localSummary.coins !== remoteSummary.coins ||
      localSummary.best !== remoteSummary.best) {
    return null;
  }

  var merged = JSON.parse(JSON.stringify(localData));

  // --- merge cards.cardStats ---
  var localStats = (localData.cards && localData.cards.cardStats) || {};
  var remoteStats = (remoteData.cards && remoteData.cards.cardStats) || {};
  var mergedStats = {};

  // All card IDs from both sides
  var seen = {};
  var id;
  for (id in localStats) { if (hop.call(localStats, id)) seen[id] = true; }
  for (id in remoteStats) { if (hop.call(remoteStats, id)) seen[id] = true; }

  for (id in seen) {
    if (!hop.call(seen, id)) continue;
    var l = localStats[id];
    var r = remoteStats[id];
    if (!l) { mergedStats[id] = JSON.parse(JSON.stringify(r)); continue; }
    if (!r) { mergedStats[id] = JSON.parse(JSON.stringify(l)); continue; }
    var winner = pickCard(l, r) === 'a' ? l : r;
    mergedStats[id] = JSON.parse(JSON.stringify(winner));
  }

  if (!merged.cards) merged.cards = {};
  merged.cards.cardStats = mergedStats;

  // --- merge progression.questState by date, keeping further progress ---
  var localQS = (localData.progression && localData.progression.questState) || {};
  var remoteQS = (remoteData.progression && remoteData.progression.questState) || {};
  var mergedQS = JSON.parse(JSON.stringify(localQS));

  for (var date in remoteQS) {
    if (!hop.call(remoteQS, date)) continue;
    if (!mergedQS[date]) {
      mergedQS[date] = JSON.parse(JSON.stringify(remoteQS[date]));
      continue;
    }
    // Per quest within a date: keep the further progress
    var localDay = localQS[date] || {};
    var remoteDay = remoteQS[date];
    for (var qid in remoteDay) {
      if (!hop.call(remoteDay, qid)) continue;
      var lq = localDay[qid];
      var rq = remoteDay[qid];
      if (!lq) {
        mergedQS[date][qid] = JSON.parse(JSON.stringify(rq));
        continue;
      }
      var lProg = questProgress(lq);
      var rProg = questProgress(rq);
      if (rProg > lProg) {
        mergedQS[date][qid] = JSON.parse(JSON.stringify(rq));
      }
    }
  }

  if (!merged.progression) merged.progression = {};
  merged.progression.questState = mergedQS;

  // Lifetime counters preserved (they already match by the gate above, but be safe)
  var localP = localData.progression || {};
  var remoteP = remoteData.progression || {};
  merged.progression.totalEncounters = Math.max(
    Number(localP.totalEncounters) || 0,
    Number(remoteP.totalEncounters) || 0,
    Number(merged.progression.totalEncounters) || 0
  );
  merged.progression.totalCoinsEarned = Math.max(
    Number(localP.totalCoinsEarned) || 0,
    Number(remoteP.totalCoinsEarned) || 0,
    Number(merged.progression.totalCoinsEarned) || 0
  );
  merged.progression.bestScore = Math.max(
    Number(localP.bestScore) || 0,
    Number(remoteP.bestScore) || 0,
    Number(merged.progression.bestScore) || 0
  );

  // Final safety check: the merged save must be at least as rich as BOTH sides
  var ms = summarize(merged);
  var ls = summarize(localData);
  var rs = summarize(remoteData);
  if (ms.answered < ls.answered || ms.answered < rs.answered) return null;
  if (ms.coins < ls.coins || ms.coins < rs.coins) return null;

  return merged;
}

// ==================== meta helpers ====================

function readMeta() {
  try {
    var raw = JSON.parse(localStorage.getItem(META_KEY));
    return raw && typeof raw === 'object' ? raw : null;
  } catch (e) {
    return null;
  }
}

function writeMeta(meta) {
  try { localStorage.setItem(META_KEY, JSON.stringify(meta)); } catch (e) { /* storage unavailable */ }
}

/** Own cards ride along with the cloud save up to this size (about 1,500 short cards). */
var MAX_CARDS_SYNC_BYTES = 450000;

export class CloudSync {
  /**
   * @param {object} deps
   * @param {object} deps.storage
   * @param {object} deps.leaderboard
   * @param {function(string): void} deps.toast
   * @param {function(object, object): Promise<'cloud'|'local'|null>} deps.askConflict
   *   receives (localSummary, cloudSummary)
   * @param {function(): void} deps.onPulled - called after cloud data replaced local data
   * @param {object} [deps.customCards] the player's own cards; they ride along with the save when they are small enough
   */
  constructor(deps) {
    this.deps = deps;
    this.dirty = false;
    this.state = 'off'; // off | idle | syncing | error
    this.lastSyncedAt = null;
    this.error = '';
    this._timer = null;
    this._running = null;
    this._started = false;
    this._failures = 0;   // syncs that failed in a row
    this._warned = false; // has the player been told this session that progress is not reaching the account
    this._deckWarned = false; // has the player been told this session that their deck is too large to sync
    this._stopConnection = null; // D1: cleanup for online/resume listeners
  }

  /** True when this player has a real (non-guest) account to sync to. */
  get enabled() {
    var st = this.deps.leaderboard.getStatus();
    return !!(st.authenticated && !st.anonymous);
  }

  /** Begin watching for changes. Safe to call more than once. */
  start() {
    if (this._started) return;
    this._started = true;
    var self = this;
    this.deps.storage.onChange = function () {
      self.dirty = true;
      self._schedulePush();
    };
    if (this.deps.customCards && typeof this.deps.customCards.subscribe === 'function') {
      this.deps.customCards.subscribe(function () {
        if (self._applyingCards) return;
        self.dirty = true;
        self._schedulePush();
      });
    }
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'hidden' && self.dirty) self.sync();
      });
    }
    this.deps.leaderboard.onAuthEvent(function (event) {
      if (event === 'SIGNED_IN' || event === 'USER_UPDATED') self.sync();
      if (event === 'SIGNED_OUT') { self.state = 'off'; }
    });

    // D1: reconnect replay — sync immediately on 'online' when dirty or errored
    this._bindReconnect();

    this.sync();
  }

  /** D1: listen for browser 'online' and native resume events. */
  _bindReconnect() {
    var self = this;
    var win = typeof window !== 'undefined' ? window : null;
    if (!win) return;

    function onReconnect() {
      if (self.dirty || self.state === 'error') {
        self.sync();
      }
    }

    win.addEventListener('online', onReconnect);

    // Native (Capacitor): the app resumes to the foreground
    if (typeof document !== 'undefined') {
      document.addEventListener('resume', onReconnect);
    }

    this._stopConnection = function () {
      win.removeEventListener('online', onReconnect);
      if (typeof document !== 'undefined') {
        document.removeEventListener('resume', onReconnect);
      }
    };
  }

  // D2: pending backlog counters

  /** Call when a review (updateCardStat) has landed locally. */
  notifyReview() {
    var meta = readMeta() || {};
    meta.pendingReviews = (Number(meta.pendingReviews) || 0) + 1;
    writeMeta(meta);
  }

  /** Call when a quest completion has landed locally. */
  notifyQuest() {
    var meta = readMeta() || {};
    meta.pendingQuests = (Number(meta.pendingQuests) || 0) + 1;
    writeMeta(meta);
  }

  /** Reset pending counters after a successful push or pull. */
  _resetPending() {
    var meta = readMeta() || {};
    meta.pendingReviews = 0;
    meta.pendingQuests = 0;
    writeMeta(meta);
  }

  _schedulePush() {
    if (!this.enabled) return;
    var self = this;
    clearTimeout(this._timer);
    this._timer = setTimeout(function () { self.sync(); }, PUSH_DELAY_MS);
  }

  /** Reconcile local and cloud saves now. @returns {Promise<string>} what happened */
  sync() {
    if (!this.enabled) { this.state = 'off'; return Promise.resolve('off'); }
    if (this._running) return this._running;
    var self = this;
    this.state = 'syncing';
    this._running = this._run().catch(function (e) {
      self.state = 'error';
      self.error = (e && e.message) || 'Sync failed';
      return 'error';
    }).then(function (result) {
      self._running = null;
      // A quiet failure is how progress ends up only on one device: say so, once, when it keeps happening
      self._failures = result === 'error' ? (self._failures || 0) + 1 : 0;
      if (self._failures >= 2 && !self._warned && typeof self.deps.toast === 'function') {
        self._warned = true;
        self.deps.toast('Your progress is not reaching your account (' + self.error + '). Keep a backup file until it is fixed.');
      }
      if (result === 'pushed' || result === 'pulled' || result === 'error') track('cloud_sync', { direction: result === 'pulled' ? 'down' : 'up', ok: result !== 'error' });
      else if (result === 'adopt') track('cloud_sync', { direction: 'restore', ok: true });
      return result;
    });
    return this._running;
  }

  _run() {
    var self = this;
    var lb = this.deps.leaderboard;
    var storage = this.deps.storage;
    var userId = lb.getUserId();
    return lb.pullSave().then(function (res) {
      if (!res.success) throw new Error(res.error || 'Could not reach the cloud save');
      var action = decideSync({
        local: storage.data,
        remote: res.save,
        meta: readMeta(),
        userId: userId,
        dirty: self.dirty
      });
      if (action === 'noop') return self._done('noop', res.save && res.save.updatedAt);
      if (action === 'adopt') return self._done('adopt', res.save.updatedAt);
      if (action === 'pull') return self._pull(res.save, userId);
      if (action === 'push') return self._push(res.save, userId);
      return self._resolveConflict(res.save, userId);
    });
  }

  _done(result, remoteUpdatedAt) {
    var meta = readMeta() || {};
    meta.userId = this.deps.leaderboard.getUserId();
    if (remoteUpdatedAt) meta.remoteUpdatedAt = remoteUpdatedAt;
    writeMeta(meta);
    this.state = 'idle';
    this.error = '';
    this.lastSyncedAt = Date.now();
    return result;
  }

  _snapshot() {
    var data = this.deps.storage.data;
    var copy = JSON.parse(JSON.stringify(data));
    var omitted = false;
    // The player's own cards (typed in or imported) travel with the save, unless a huge deck would make every
    // sync heavy; that deck stays on this device and goes in a backup file instead. The omission is reported
    // to the caller, never silent: a push that would replace a cloud save holding a deck must not go ahead
    // without it (see _push), and the player is told the deck is not syncing.
    if (this.deps.customCards) {
      var cards = this.deps.customCards.getAll();
      if (cards.length) {
        if (JSON.stringify(cards).length <= MAX_CARDS_SYNC_BYTES) copy.customCards = cards;
        else omitted = true;
      }
    }
    return { data: copy, runs: summarize(data).answered, cardsOmitted: omitted };
  }

  /** True when the cloud save currently holds a deck of the player's own cards. */
  _cloudHasDeck(remote) {
    return !!(remote && remote.data && Array.isArray(remote.data.customCards) && remote.data.customCards.length);
  }

  /** Tell the player, once a session, that their deck is too large to ride along with the cloud save. */
  _warnDeckTooLarge() {
    if (this._deckWarned) return;
    this._deckWarned = true;
    if (typeof this.deps.toast === 'function') {
      this.deps.toast('Your own card deck is too large to sync to your account (over about 450 KB). It stays on this device only, so keep a backup file of it.');
    }
  }

  /**
   * A snapshot whose deck was omitted must never replace a cloud save that holds a deck: the push would
   * delete the only cloud copy, and the save backup is itself overwritten by later pushes, so the loss
   * would be permanent. Refuse and say why. Returns an Error to throw, or null when the push may proceed.
   */
  _deckGuard(snap, remote) {
    if (!snap.cardsOmitted) return null;
    if (this._cloudHasDeck(remote)) {
      return new Error('Your card deck is too large to sync (over about 450 KB), so this sync was stopped to protect the deck already saved to your account. Nothing was uploaded.');
    }
    this._warnDeckTooLarge();
    return null;
  }

  _push(remote, userId) {
    var self = this;
    var snap = this._snapshot();
    var guard = this._deckGuard(snap, remote);
    if (guard) { this.dirty = true; throw guard; }
    this.dirty = false;
    return this.deps.leaderboard.pushSave(snap.data, snap.runs, remote ? remote.updatedAt : null).then(function (res) {
      if (res.conflict) {
        // Another device saved in the meantime: re-read and decide again.
        self.dirty = true;
        return self._run();
      }
      if (!res.success) { self.dirty = true; throw new Error(res.error || 'Save failed'); }
      writeMeta({ userId: userId, remoteUpdatedAt: res.updatedAt, pendingReviews: 0, pendingQuests: 0 });
      self.state = 'idle';
      self.error = '';
      self.lastSyncedAt = Date.now();
      self._resetPending(); // D2
      return 'pushed';
    });
  }

  _pull(remote, userId) {
    var cards = remote.data && remote.data.customCards;
    var rest = Object.assign({}, remote.data);
    delete rest.customCards;
    var result = this.deps.storage.applyRemoteData(rest);
    if (!result.ok) throw new Error(result.error || 'Cloud save could not be applied');
    if (Array.isArray(cards) && this.deps.customCards) {
      this._applyingCards = true;
      try { this.deps.customCards.replaceAll(cards); } finally { this._applyingCards = false; }
    }
    writeMeta({ userId: userId, remoteUpdatedAt: remote.updatedAt, pendingReviews: 0, pendingQuests: 0 });
    this.dirty = false;
    this.state = 'idle';
    this.error = '';
    this.lastSyncedAt = Date.now();
    this._resetPending(); // D2
    this.deps.onPulled();
    return 'pulled';
  }

  _resolveConflict(remote, userId) {
    var self = this;
    var localSummary = summarize(this.deps.storage.data);
    var cloudSummary = summarize(remote.data);

    // D4: attempt a per-card merge before asking the player.
    // mergeCardStats returns null when lifetime totals differ, so the ask-the-player
    // flow runs for any materially divergent saves (which is what the base tests pin).
    var merged = mergeCardStats(this.deps.storage.data, remote.data);
    if (merged) {
      var ms = summarize(merged);
      // Double-check: the merge must be at least as rich as both sides
      if (ms.answered >= localSummary.answered && ms.answered >= cloudSummary.answered &&
          ms.coins >= localSummary.coins && ms.coins >= cloudSummary.coins) {
        // Apply the merged data locally, then push it
        var mergeResult = this.deps.storage.applyRemoteData(merged);
        if (mergeResult.ok) {
          // Carry custom cards from the remote if present
          if (Array.isArray(remote.data && remote.data.customCards) && this.deps.customCards) {
            this._applyingCards = true;
            try { this.deps.customCards.replaceAll(remote.data.customCards); } finally { this._applyingCards = false; }
          }
          this.dirty = true;
          return this._push(remote, userId).then(function (result) {
            if (result === 'pushed') {
              self.deps.onPulled(); // the local data changed shape, so the app should refresh
            }
            return result;
          });
        }
      }
    }

    // D4 merge was not safe or not applicable — fall back to asking the player
    return this.deps.askConflict(localSummary, cloudSummary).then(function (choice) {
      if (choice === 'cloud') return self._pull(remote, userId);
      if (choice === 'local') {
        var snap = self._snapshot();
        var guard = self._deckGuard(snap, remote);
        if (guard) { self.dirty = true; throw guard; }
        return self.deps.leaderboard.forceSave(snap.data, snap.runs).then(function (res) {
          if (!res.success) throw new Error(res.error || 'Save failed');
          writeMeta({ userId: userId, remoteUpdatedAt: res.updatedAt, pendingReviews: 0, pendingQuests: 0 });
          self.dirty = false;
          self.state = 'idle';
          self.lastSyncedAt = Date.now();
          self._resetPending(); // D2
          return 'pushed';
        });
      }
      // Dismissed: leave both untouched, ask again next time.
      self.state = 'idle';
      return 'deferred';
    });
  }

  /** Bring back the richest save the account ever had, then reconcile with this device. @returns {Promise<string>} */
  restoreEarlierCloudSave() {
    var self = this;
    return this.deps.leaderboard.restoreBackupSave().then(function (res) {
      if (!res.success) throw new Error(res.error || 'Could not restore');
      if (!res.updatedAt) return 'none';
      return self.sync().then(function () { return 'restored'; });
    });
  }

  /** For the account screen and profile corner (D2, D3). */
  getStatus() {
    var meta = readMeta() || {};
    return {
      enabled: this.enabled,
      state: this.state,
      lastSyncedAt: this.lastSyncedAt,
      error: this.error,
      dirty: this.dirty,
      pendingReviews: Number(meta.pendingReviews) || 0,
      pendingQuests: Number(meta.pendingQuests) || 0
    };
  }
}
