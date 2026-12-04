/**
 * referral.js — invite a friend, and you both get a month of Pro (database/referral.sql).
 *
 * Every signed-in player has one referral code: 12 hex characters, made by the server (my_referral). Share links
 * carry it as ?r=<code> instead of the install hash, so a friend who arrives through the link can be claimed to
 * the player who shared it. When the friend's real account claims the code (claim_referral), the server grants
 * BOTH sides 30 days of Pro. The server is the authority for every rule (no guests, not your own code, one claim
 * per account, ten wrong guesses an hour); this file only carries the code around and asks.
 *
 * The first touch (js/analytics/attribution.js) is where an arriving player's code waits: once their account
 * exists and Pro state is synced, claimFromFirstTouch claims it for them, once.
 */

import { refCodeFor } from './analytics/attribution.js';

var CLAIMED_KEY = 'ld_referral_claimed';

var _code = '';        // this player's referral code, once the server has told us (used by share links)
var _syncedFor = '';   // the account id the referral sync already ran for this session

/** A referral code with everything that is not a hex digit stripped out, lower case. */
export function normalizeReferralCode(input) {
  return String(input == null ? '' : input).toLowerCase().replace(/[^0-9a-f]/g, '');
}

/** True when the value is a referral code: exactly 12 hex characters once cleaned. (The install hash is 10.) */
export function isReferralCode(s) {
  return /^[0-9a-f]{12}$/.test(normalizeReferralCode(s));
}

/**
 * The code a share link should carry for this player: their referral code when we have it, otherwise the
 * install hash, exactly as before referrals existed.
 */
export function shareRefFor(referralCode, installId) {
  return isReferralCode(referralCode) ? normalizeReferralCode(referralCode) : refCodeFor(installId);
}

/** Remember this player's referral code (from a my_referral answer), for share links. */
export function cacheReferralCode(code) {
  if (isReferralCode(code)) _code = normalizeReferralCode(code);
  return _code;
}

/** This player's cached referral code, or '' when the server has not told us yet. */
export function cachedReferralCode() { return _code; }

/** The code share links should carry right now: the referral code when known, else the install hash. */
export function shareRef(installId) { return shareRefFor(_code, installId); }

// rpc(name, args) is the leaderboard's _rpc shape: it resolves to { success, data, error }. A call that never
// reached the server is kept apart from a server answer, so a network hiccup is never recorded as a refusal.
function callRpc(rpc, name, args) {
  return Promise.resolve().then(function () { return rpc(name, args || {}); }).then(function (res) {
    if (res && typeof res === 'object' && 'success' in res) {
      if (!res.success) return { ok: false, error: res.error || 'Could not reach the server.', unreachable: true };
      var d = res.data;
      return d && typeof d === 'object' && !Array.isArray(d) ? d : { ok: false, error: 'Could not reach the server.', unreachable: true };
    }
    return res && typeof res === 'object' ? res : { ok: false, error: 'Could not reach the server.', unreachable: true };
  }).catch(function (e) {
    return { ok: false, error: (e && e.message) || 'Could not reach the server.', unreachable: true };
  });
}

/** Ask the server for my referral code and how it is doing: { ok, code, joined, earned_days } or { ok: false, error }. */
export function fetchMyReferral(rpc) {
  if (typeof rpc !== 'function') return Promise.resolve({ ok: false, error: 'Referrals need an account. Sign in first.' });
  return callRpc(rpc, 'my_referral', {}).then(function (r) {
    if (r && r.ok) cacheReferralCode(r.code);
    return r;
  });
}

/** Claim a friend's referral code: { ok, days, until } or { ok: false, error }. Both sides get 30 days of Pro. */
export function claimReferral(rpc, code) {
  if (typeof rpc !== 'function') return Promise.resolve({ ok: false, error: 'Referrals need an account. Sign in first.' });
  return callRpc(rpc, 'claim_referral', { p_code: normalizeReferralCode(code) });
}

/**
 * Claim the referral code this install arrived with, once. `touch` is the stored first touch; `store` is a
 * Storage-like (getItem/setItem). The outcome is recorded locally whatever the server decided (its rules are
 * final for this install: already joined, own code, unknown code), except when the server never answered —
 * that is retried on a later sync.
 */
export function claimFromFirstTouch(rpc, touch, store) {
  var ref = touch && touch.share_ref;
  if (!isReferralCode(ref)) return Promise.resolve({ ok: false, skipped: true });
  var done = null;
  try { done = store && store.getItem(CLAIMED_KEY); } catch (e) { /* storage blocked: the server still allows only one claim */ }
  if (done) return Promise.resolve({ ok: false, skipped: true });
  return claimReferral(rpc, ref).then(function (r) {
    if (r && !r.unreachable) {
      try { if (store) store.setItem(CLAIMED_KEY, JSON.stringify({ code: normalizeReferralCode(ref), ok: !!(r && r.ok), at: Date.now() })); } catch (e) { /* ignore */ }
    }
    return r;
  });
}

/**
 * The sync that runs when Pro state is synced for a signed-in account: learn (and cache) my referral code, then
 * claim the code this install arrived with. Once per account per session; the local claimed flag and the server
 * are the real guards.
 */
export function syncReferral(rpc, touch, store, uid) {
  var key = String(uid || '');
  if (_syncedFor && _syncedFor === key) return Promise.resolve({ ok: false, skipped: true });
  _syncedFor = key;
  return fetchMyReferral(rpc).then(function () { return claimFromFirstTouch(rpc, touch, store); });
}
