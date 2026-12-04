// @vitest-environment node
//
// js/referral.js: the client half of referrals. Code cleaning, share link preference, and the one-time claim
// of the code an install arrived with. The server decides everything; these helpers only carry the code.

import { describe, it, expect } from 'vitest';
import {
  normalizeReferralCode, isReferralCode, shareRefFor, fetchMyReferral, claimReferral, claimFromFirstTouch,
  cacheReferralCode, cachedReferralCode, shareRef
} from '../../js/referral.js';
import { refCodeFor } from '../../js/analytics/attribution.js';

const CODE = 'abcdef012345';
const INSTALL = 'install-xyz-123';

function memStore() {
  const m = {};
  return {
    getItem: (k) => (k in m ? m[k] : null),
    setItem: (k, v) => { m[k] = String(v); },
    _m: m
  };
}

// an rpc in the leaderboard _rpc shape, answering from a table and recording its calls
function fakeRpc(answers) {
  const calls = [];
  const rpc = (name, args) => {
    calls.push({ name, args });
    const a = answers[name];
    return Promise.resolve(typeof a === 'function' ? a(args) : a);
  };
  rpc.calls = calls;
  return rpc;
}
const ok = (data) => ({ success: true, data, error: null });
const down = { success: false, data: null, error: 'network down' };

describe('referral codes on the client', () => {
  it('normalizes: lower case, hex digits only', () => {
    expect(normalizeReferralCode(' ABCDEF-012345 ')).toBe(CODE);
    expect(normalizeReferralCode('abcdef012345')).toBe(CODE);
    expect(normalizeReferralCode(null)).toBe('');
    expect(normalizeReferralCode(undefined)).toBe('');
    expect(normalizeReferralCode('zzzz')).toBe('');
  });

  it('validates: exactly 12 hex characters after cleaning', () => {
    expect(isReferralCode(CODE)).toBe(true);
    expect(isReferralCode('ABCDEF012345')).toBe(true);
    expect(isReferralCode(refCodeFor(INSTALL))).toBe(false); // the 10 character install hash is not a referral code
    expect(isReferralCode('abcdef01234')).toBe(false);
    expect(isReferralCode('abcdef0123456')).toBe(false);
    expect(isReferralCode('')).toBe(false);
    expect(isReferralCode(null)).toBe(false);
  });

  it('share links prefer the referral code, and fall back to the install hash', () => {
    expect(shareRefFor(CODE, INSTALL)).toBe(CODE);
    expect(shareRefFor('ABCDEF012345', INSTALL)).toBe(CODE);
    expect(shareRefFor('', INSTALL)).toBe(refCodeFor(INSTALL));
    expect(shareRefFor(null, INSTALL)).toBe(refCodeFor(INSTALL));
    expect(shareRefFor(refCodeFor(INSTALL), INSTALL)).toBe(refCodeFor(INSTALL)); // a hash is not mistaken for a code
  });

  it('the cached code is what share links carry', () => {
    expect(cachedReferralCode()).toBe('');
    expect(shareRef(INSTALL)).toBe(refCodeFor(INSTALL));
    cacheReferralCode(CODE);
    expect(cachedReferralCode()).toBe(CODE);
    expect(shareRef(INSTALL)).toBe(CODE);
    cacheReferralCode('not a code'); // junk never replaces a good code
    expect(cachedReferralCode()).toBe(CODE);
  });
});

describe('the referral rpc calls', () => {
  it('fetchMyReferral asks for my_referral and caches the code', async () => {
    const rpc = fakeRpc({ my_referral: ok({ ok: true, code: '0123456789ab', joined: 2, earned_days: 60 }) });
    const r = await fetchMyReferral(rpc);
    expect(r).toMatchObject({ ok: true, code: '0123456789ab', joined: 2, earned_days: 60 });
    expect(rpc.calls).toEqual([{ name: 'my_referral', args: {} }]);
    expect(cachedReferralCode()).toBe('0123456789ab');
  });

  it('claimReferral sends the cleaned code as p_code', async () => {
    const rpc = fakeRpc({ claim_referral: ok({ ok: true, days: 30, until: '2030-01-01' }) });
    const r = await claimReferral(rpc, ' ABCDEF-012345 ');
    expect(r.ok).toBe(true);
    expect(rpc.calls).toEqual([{ name: 'claim_referral', args: { p_code: CODE } }]);
  });

  it('a call that never reached the server is marked unreachable, not refused', async () => {
    const rpc = fakeRpc({ my_referral: down, claim_referral: down });
    expect((await fetchMyReferral(rpc)).unreachable).toBe(true);
    expect((await claimReferral(rpc, CODE)).unreachable).toBe(true);
  });
});

describe('claimFromFirstTouch', () => {
  it('claims a valid first touch code once, and records the outcome', async () => {
    const rpc = fakeRpc({ claim_referral: ok({ ok: true, days: 30 }) });
    const store = memStore();
    const touch = { share_ref: CODE };
    const r = await claimFromFirstTouch(rpc, touch, store);
    expect(r.ok).toBe(true);
    expect(rpc.calls.length).toBe(1);
    expect(JSON.parse(store._m.ld_referral_claimed)).toMatchObject({ code: CODE, ok: true });
    const again = await claimFromFirstTouch(rpc, touch, store);
    expect(again.skipped).toBe(true);
    expect(rpc.calls.length).toBe(1); // never a second call
  });

  it('records a server refusal too: its rules are final for this install', async () => {
    const rpc = fakeRpc({ claim_referral: ok({ ok: false, error: 'You have already joined through a friend.' }) });
    const store = memStore();
    const r = await claimFromFirstTouch(rpc, { share_ref: CODE }, store);
    expect(r.ok).toBe(false);
    expect(JSON.parse(store._m.ld_referral_claimed)).toMatchObject({ code: CODE, ok: false });
  });

  it('does not record an answer that never arrived, so a later sync can retry', async () => {
    const rpc = fakeRpc({ claim_referral: down });
    const store = memStore();
    const r = await claimFromFirstTouch(rpc, { share_ref: CODE }, store);
    expect(r.ok).toBe(false);
    expect(store._m.ld_referral_claimed).toBe(undefined);
  });

  it('never claims for a 10 character install hash, or no touch at all', async () => {
    const rpc = fakeRpc({ claim_referral: ok({ ok: true, days: 30 }) });
    const store = memStore();
    expect((await claimFromFirstTouch(rpc, { share_ref: refCodeFor(INSTALL) }, store)).skipped).toBe(true);
    expect((await claimFromFirstTouch(rpc, { share_ref: '' }, store)).skipped).toBe(true);
    expect((await claimFromFirstTouch(rpc, null, store)).skipped).toBe(true);
    expect((await claimFromFirstTouch(rpc, {}, store)).skipped).toBe(true);
    expect(rpc.calls.length).toBe(0);
  });
});
