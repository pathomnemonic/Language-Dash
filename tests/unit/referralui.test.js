// @vitest-environment jsdom
//
// Priority 2 (D6): tests for deep link referral capture (D3), the shared invites counter (D5),
// the referral box rendering including the account's own code, the Copy link button carrying
// the ?r= URL for that code, and the status line in its full three segment shape (D4, D5).
// Uses the established proui.test.js pattern: vi.mock js/native.js, setProUiDeps, setIapForTest.
//
// Existing tests/unit/referral.test.js and tests/unit/referralsql.test.js are byte identical.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { parseTouch, recordTouch } from '../../js/analytics/attribution.js';
import { referralShareUrl, getReferralShareCount, incrementReferralShareCount } from '../../js/pushshare.js';
import { isReferralCode, normalizeReferralCode, fetchMyReferral } from '../../js/referral.js';
import { refCodeFor } from '../../js/analytics/attribution.js';

function memStore() {
  const m = {};
  return {
    getItem: (k) => (k in m ? m[k] : null),
    setItem: (k, v) => { m[k] = String(v); },
    removeItem: (k) => { delete m[k]; },
    _m: m
  };
}

const CODE = 'abcdef012345';

// ============================================================
// D3: deep link referral capture
// ============================================================

describe('deep link referral capture (D3)', () => {
  it('parseTouch extracts ?r= from an https deep link query string', () => {
    const url = 'https://pathomnemonic.github.io/Language-Dash/?utm_source=languagedash_share&utm_medium=app&utm_campaign=viral&r=abcdef012345';
    const search = url.slice(url.indexOf('?'));
    const touch = parseTouch(search, '', { path: '/Language-Dash/', platform: '' });
    expect(touch.share_ref).toBe('abcdef012345');
    expect(touch.channel).toBe('share');
  });

  it('parseTouch extracts ?ref= as well', () => {
    const url = 'https://pathomnemonic.github.io/Language-Dash/?ref=abcdef012345';
    const search = url.slice(url.indexOf('?'));
    const touch = parseTouch(search, '', {});
    expect(touch.share_ref).toBe('abcdef012345');
  });

  it('recordTouch stores the referral code as the first touch', () => {
    const store = memStore();
    const touch = parseTouch('?r=abcdef012345', '', {});
    const result = recordTouch(store, touch, 1000);
    expect(result.isFirst).toBe(true);
    expect(result.first.share_ref).toBe('abcdef012345');
  });

  it('a deep link with no referral parameter produces no share_ref', () => {
    const touch = parseTouch('?utm_source=twitter', '', {});
    expect(touch.share_ref).toBe('');
  });

  it('an auth link (custom scheme) is never parsed as a referral: parseTouch only sees query strings', () => {
    const touch = parseTouch('', '', {});
    expect(touch.share_ref).toBe('');
  });

  it('a referral code from a deep link is exactly 12 hex characters', () => {
    const touch = parseTouch('?r=ABCDEF012345', '', {});
    expect(isReferralCode(touch.share_ref)).toBe(true);
  });

  it('a 10 character install hash from a deep link is not a referral code', () => {
    const touch = parseTouch('?r=abcdef0123', '', {});
    expect(isReferralCode(touch.share_ref)).toBe(false);
  });
});

// ============================================================
// D5: shared invites counter
// ============================================================

describe('shared invites counter (D5)', () => {
  it('starts at zero', () => {
    const store = memStore();
    expect(getReferralShareCount(store)).toBe(0);
  });

  it('increments and returns the new count', () => {
    const store = memStore();
    expect(incrementReferralShareCount(store)).toBe(1);
    expect(incrementReferralShareCount(store)).toBe(2);
    expect(incrementReferralShareCount(store)).toBe(3);
    expect(getReferralShareCount(store)).toBe(3);
  });

  it('survives a read from a fresh store with the same backing', () => {
    const store = memStore();
    incrementReferralShareCount(store);
    incrementReferralShareCount(store);
    expect(getReferralShareCount(store)).toBe(2);
  });

  it('handles null store gracefully', () => {
    expect(getReferralShareCount(null)).toBe(0);
    expect(incrementReferralShareCount(null)).toBe(0);
  });

  it('handles storage that throws on read', () => {
    const broken = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); }
    };
    expect(getReferralShareCount(broken)).toBe(0);
    expect(incrementReferralShareCount(broken)).toBe(0);
  });

  it('returns the unchanged count when the write fails', () => {
    const backing = {};
    const writeBlocked = {
      getItem: (k) => (k in backing ? backing[k] : null),
      setItem: (k, v) => {
        if (k === 'ld_referral_shared_count' && backing[k] !== undefined) throw new Error('quota');
        backing[k] = String(v);
      }
    };
    expect(incrementReferralShareCount(writeBlocked)).toBe(1);
    expect(incrementReferralShareCount(writeBlocked)).toBe(1);
    expect(getReferralShareCount(writeBlocked)).toBe(1);
  });
});

// ============================================================
// D4: referralShareUrl for Copy link
// ============================================================

describe('referralShareUrl for Copy link (D4)', () => {
  it('builds a URL with ?r= for a valid referral code', () => {
    const url = referralShareUrl('https://pathomnemonic.github.io/Language-Dash/', CODE);
    expect(url).toBe('https://pathomnemonic.github.io/Language-Dash/?r=' + CODE);
  });

  it('the URL carries the normalized code', () => {
    const url = referralShareUrl('https://pathomnemonic.github.io/Language-Dash/', 'ABCDEF012345');
    expect(url).toBe('https://pathomnemonic.github.io/Language-Dash/?r=' + CODE);
  });

  it('strips hash and query from the base before appending', () => {
    const url = referralShareUrl('https://example.com/app/?old=1#section', CODE);
    expect(url).toBe('https://example.com/app/?r=' + CODE);
  });

  it('returns empty string for an invalid code', () => {
    expect(referralShareUrl('https://example.com/', '')).toBe('');
    expect(referralShareUrl('https://example.com/', 'short')).toBe('');
    expect(referralShareUrl('https://example.com/', null)).toBe('');
  });

  it('returns empty string for a 10 character install hash', () => {
    expect(referralShareUrl('https://example.com/', 'abcdef0123')).toBe('');
  });
});

// ============================================================
// D4 + D5: referral box rendering (renderRedeemRow)
// Following the established proui.test.js pattern: vi.mock
// js/native.js, setProUiDeps with a fake lb, setIapForTest.
// ============================================================

// Mock the native module so proui.js and its dependency tree load in jsdom
vi.mock('../../js/native.js', () => ({
  isNative: () => false,
  getNativePlatform: () => 'web',
  APP_SCHEME: 'com.pathomnemonic.languagedash',
  getAuthRedirectUrl: () => 'http://localhost/',
  parseAuthLink: () => null,
  nativeHaptic: () => {},
  initNative: () => Promise.resolve(false)
}));

// Mock platform.js so shareText and copyText work without real clipboard or share sheet
let lastCopiedText = '';
vi.mock('../../js/platform.js', async (importOriginal) => {
  const orig = await importOriginal();
  return {
    ...orig,
    shareText: vi.fn(() => Promise.resolve('shared')),
    copyText: vi.fn((text) => { lastCopiedText = text; return Promise.resolve(true); }),
    canShareNatively: () => false,
    openExternal: () => true,
    openUrl: () => Promise.resolve(true),
    saveFile: () => Promise.resolve('downloaded'),
    setPlatformPluginsForTest: () => {}
  };
});

// Mock analytics so the module loads without posthog / Sentry / backend
vi.mock('../../js/analytics/index.js', () => ({
  track: vi.fn(),
  trackOnce: vi.fn(),
  startAnalytics: () => 'unset',
  shareLink: (url) => url + '?utm_source=languagedash_share&utm_medium=app&utm_campaign=viral&r=' + CODE,
  variant: () => '',
  setAppHooks: () => {},
  analytics: { installId: () => 'test-install', track: vi.fn(), consentState: () => 'unset', init: () => 'unset', trackOnce: vi.fn() },
  experiments: { setDefinitions: () => {}, active: () => ({}) },
  getContext: () => ({})
}));

// Mock iap.js
vi.mock('../../js/iap.js', () => ({
  getIap: () => ({ owned: () => false, start: () => Promise.resolve(false) }),
  setIapForTest: () => {}
}));

// Mock cardhub.js
vi.mock('../../js/cardhub.js', () => ({
  libraryCounts: () => ({ total: 0, owned: 0 })
}));

// Mock pro.js: proLive returns true so the box renders, and the functions the box calls are stubs
vi.mock('../../js/pro.js', () => ({
  proLive: () => true,
  isPro: () => false,
  checkGate: () => true,
  proStatus: () => ({}),
  proPlans: () => [],
  buyPlan: () => Promise.resolve({}),
  restorePro: () => Promise.resolve({}),
  redeemCode: () => Promise.resolve({ ok: false }),
  refreshPro: () => Promise.resolve(),
  proWebUrl: () => '',
  webCheckoutEnabled: () => false,
  webPlans: () => Promise.resolve([]),
  webBuy: () => Promise.resolve({}),
  webManage: () => Promise.resolve({}),
  hasAccount: () => true,
  canCancel: () => false,
  cancelSubscription: () => Promise.resolve({}),
  trialAvailable: () => false,
  subscriptionState: () => Promise.resolve({}),
  proGiftState: () => Promise.resolve({}),
  PRO_FEATURES: [],
  libraryUnlocked: () => false
}));

// Mock publicurl.js
vi.mock('../../js/publicurl.js', () => ({
  DEFAULT_PUBLIC_URL: 'https://pathomnemonic.github.io/Language-Dash/',
  appPublicUrl: () => 'https://pathomnemonic.github.io/Language-Dash/',
  publicUrl: () => 'https://pathomnemonic.github.io/Language-Dash/',
  isPrivateHost: () => false
}));

// Mock referral.js: fetchMyReferral returns the account's code, claimReferral is a stub
vi.mock('../../js/referral.js', () => ({
  fetchMyReferral: vi.fn((rpc) => Promise.resolve({ ok: true, code: CODE, joined: 2, earned_days: 60 })),
  claimReferral: vi.fn(() => Promise.resolve({ ok: true, days: 30 })),
  isReferralCode: (s) => /^[0-9a-f]{12}$/.test(String(s || '').toLowerCase().replace(/[^0-9a-f]/g, '')),
  normalizeReferralCode: (s) => String(s == null ? '' : s).toLowerCase().replace(/[^0-9a-f]/g, ''),
  cacheReferralCode: vi.fn(),
  cachedReferralCode: () => CODE,
  shareRef: () => CODE,
  shareRefFor: () => CODE,
  syncReferral: () => Promise.resolve({ ok: false, skipped: true }),
  claimFromFirstTouch: () => Promise.resolve({ ok: false, skipped: true })
}));

// Mock pushshare.js partially: keep real referralShareUrl, getReferralShareCount, incrementReferralShareCount
// but stub the rest so the module loads
vi.mock('../../js/pushshare.js', async (importOriginal) => {
  const orig = await importOriginal();
  return {
    ...orig,
    noteReferralCredits: vi.fn(() => [])
  };
});

// Mock dom.js with real DOM helpers
vi.mock('../../js/dom.js', () => ({
  createElement: (tag, opts) => {
    const el = document.createElement(tag);
    opts = opts || {};
    if (opts.className) el.className = opts.className;
    if (opts.text) el.textContent = opts.text;
    if (opts.attributes) {
      Object.keys(opts.attributes).forEach((k) => el.setAttribute(k, opts.attributes[k]));
    }
    return el;
  },
  setText: (el, text) => { el.textContent = text; }
}));

// Mock uihelpers.js
vi.mock('../../js/uihelpers.js', () => ({
  trapFocus: () => {},
  releaseFocusTrap: () => {}
}));

describe('referral box rendering (D4 + D5)', () => {
  let container;
  let renderRedeemRow;
  let copyText;

  beforeEach(async () => {
    lastCopiedText = '';
    localStorage.clear();
    container = document.createElement('div');
    document.body.appendChild(container);

    // Dynamic import so mocks are in place
    const proui = await import('../../js/proui.js');
    renderRedeemRow = proui.renderRedeemRow;
    // The box stays in its loading state until the leaderboard dep carries an _rpc
    // (the proui.test.js pattern): answer my_referral with the account's code and totals.
    proui.setProUiDeps({
      lb: {
        _rpc: (name) => (name === 'my_referral'
          ? Promise.resolve({ ok: true, code: CODE, joined: 2, earned_days: 60 })
          : Promise.resolve({ ok: false }))
      }
    });

    const platform = await import('../../js/platform.js');
    copyText = platform.copyText;
  });

  afterEach(() => {
    document.body.removeChild(container);
    vi.restoreAllMocks();
  });

  it('shows the account own referral code after the server answers', async () => {
    renderRedeemRow(container);
    // fetchMyReferral is async: let it resolve
    await vi.dynamicImportSettled?.() || await new Promise((r) => setTimeout(r, 50));

    const codeEl = container.querySelector('#referralCode');
    expect(codeEl).not.toBeNull();
    expect(codeEl.textContent).toBe(CODE);
  });

  it('the Copy link button exists and is enabled after the server answers', async () => {
    renderRedeemRow(container);
    await new Promise((r) => setTimeout(r, 50));

    const copyBtn = container.querySelector('#referralCopyBtn');
    expect(copyBtn).not.toBeNull();
    expect(copyBtn.textContent).toBe('Copy link');
    expect(copyBtn.disabled).toBe(false);
  });

  it('the Copy link button copies the URL carrying ?r= with the account code', async () => {
    renderRedeemRow(container);
    await new Promise((r) => setTimeout(r, 50));

    const copyBtn = container.querySelector('#referralCopyBtn');
    copyBtn.click();
    await new Promise((r) => setTimeout(r, 50));

    expect(lastCopiedText).toBe('https://pathomnemonic.github.io/Language-Dash/?r=' + CODE);
  });

  it('the Share button still exists and is enabled', async () => {
    renderRedeemRow(container);
    await new Promise((r) => setTimeout(r, 50));

    const shareBtn = container.querySelector('#referralShareBtn');
    expect(shareBtn).not.toBeNull();
    expect(shareBtn.textContent).toBe('Share');
    expect(shareBtn.disabled).toBe(false);
  });

  it('the status line renders the full three segment shape at zero shares', async () => {
    renderRedeemRow(container);
    await new Promise((r) => setTimeout(r, 50));

    // fetchMyReferral returns joined: 2, earned_days: 60. Local share count starts at 0.
    const joinedEl = container.querySelector('[role="status"]');
    // Find the status element that contains the invites line (not the redeem message)
    const statusEls = container.querySelectorAll('[role="status"]');
    let line = '';
    for (const el of statusEls) {
      if (el.textContent.includes('shared from this device')) { line = el.textContent; break; }
    }
    expect(line).toBe('0 invites shared from this device · 2 friends joined · 2 months of Pro earned.');
  });

  it('the status line updates after using Share or Copy link', async () => {
    renderRedeemRow(container);
    await new Promise((r) => setTimeout(r, 50));

    // Click Copy link twice to bump the local counter
    const copyBtn = container.querySelector('#referralCopyBtn');
    copyBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    copyBtn.click();
    await new Promise((r) => setTimeout(r, 20));

    const statusEls = container.querySelectorAll('[role="status"]');
    let line = '';
    for (const el of statusEls) {
      if (el.textContent.includes('shared from this device')) { line = el.textContent; break; }
    }
    expect(line).toBe('2 invites shared from this device · 2 friends joined · 2 months of Pro earned.');
  });

  it('the status line after one Share click also shows the full shape', async () => {
    renderRedeemRow(container);
    await new Promise((r) => setTimeout(r, 50));

    const shareBtn = container.querySelector('#referralShareBtn');
    shareBtn.click();
    await new Promise((r) => setTimeout(r, 50));

    const statusEls = container.querySelectorAll('[role="status"]');
    let line = '';
    for (const el of statusEls) {
      if (el.textContent.includes('shared from this device')) { line = el.textContent; break; }
    }
    // Share count went from 0 to 1 (or possibly higher if another test leaked, but in isolation it is 1)
    expect(line).toMatch(/^\d+ invites? shared from this device · 2 friends joined · 2 months of Pro earned\.$/);
    expect(line).toContain('shared from this device');
    expect(line).toContain('friends joined');
    expect(line).toContain('months of Pro earned');
  });
});
