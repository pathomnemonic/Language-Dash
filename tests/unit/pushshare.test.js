// @vitest-environment node
//
// js/pushshare.js: Language Dash's layer of the fleet push and share plan. Phrase cards, score and
// milestone cards with the referral link, server validated deck challenges, the two opt in push
// categories, and the referral credit inbox. Transports are fakes in the shapes the app already uses.

import { describe, it, expect } from 'vitest';
import {
  PUSH_CATEGORIES, REWARDS_CATEGORY, CHALLENGES_CATEGORY, categoryDefaultEnabled, categoryEnabled,
  fetchPreferences, setPreference, providerForPlatform, deviceTokenRow, registerPush, setPushPluginForTest,
  referralShareUrl, referralShareText, readInbox, noteReferralCredits,
  phraseCardData, phraseShareText, phraseShareUrl, parsePhraseLink,
  runSpeed, runScoreCardData, runScoreShareText, milestoneShareText,
  deckChallengeUrl, parseDeckChallengeLink, parseDeckChallengeRoute,
  createDeckChallenge, resolveDeckChallenge, notifyDeckChallenge, compareChallengeResults
} from '../../js/pushshare.js';
import { parseTouch } from '../../js/analytics/attribution.js';
import { claimFromFirstTouch } from '../../js/referral.js';

const CODE = 'abcdef012345';
const BASE = 'https://pathomnemonic.github.io/Language-Dash/';
const TOKEN = 'Ab3dEf6hIjKlMnOpQrStUvWxYz0123456789abcd';

function memStore() {
  const m = {};
  return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = String(v); }, _m: m };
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

// a supabase-js shaped public client over in-memory tables
function fakePublicClient() {
  const tables = { notification_preferences: [], device_tokens: [] };
  const client = {
    tables,
    from(name) {
      const rows = tables[name];
      let filter = {};
      const q = {
        select() { return q; },
        eq(k, v) { filter[k] = v; return q; },
        upsert(row, opts) {
          const keys = (opts.onConflict || '').split(',');
          const at = rows.findIndex((r) => keys.every((k) => r[k] === row[k]));
          if (at >= 0) rows[at] = { ...rows[at], ...row }; else rows.push({ ...row });
          return Promise.resolve({ data: null, error: null });
        },
        then(resolve, reject) {
          return Promise.resolve({ data: rows.filter((r) => Object.keys(filter).every((k) => r[k] === filter[k])), error: null }).then(resolve, reject);
        }
      };
      return q;
    }
  };
  return client;
}

describe('push categories: both opt in, both off by default', () => {
  it('registers exactly the two plan categories', () => {
    expect(PUSH_CATEGORIES.map((c) => c.id)).toEqual([REWARDS_CATEGORY, CHALLENGES_CATEGORY]);
    expect(categoryDefaultEnabled(REWARDS_CATEGORY)).toBe(false);
    expect(categoryDefaultEnabled(CHALLENGES_CATEGORY)).toBe(false);
  });

  it('a missing preference row means the default: off', () => {
    expect(categoryEnabled([], REWARDS_CATEGORY)).toBe(false);
    expect(categoryEnabled(null, CHALLENGES_CATEGORY)).toBe(false);
  });

  it('a stored row wins over the default, both ways', () => {
    expect(categoryEnabled([{ category: REWARDS_CATEGORY, enabled: true }], REWARDS_CATEGORY)).toBe(true);
    expect(categoryEnabled([{ category: CHALLENGES_CATEGORY, enabled: false }], CHALLENGES_CATEGORY)).toBe(false);
  });

  it('preferences round trip through the public table shape', async () => {
    const client = fakePublicClient();
    await setPreference(client, 'user-1', REWARDS_CATEGORY, true);
    const rows = await fetchPreferences(client, 'user-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ user_id: 'user-1', app_id: 'languagedash', category: REWARDS_CATEGORY, enabled: true });
    expect(categoryEnabled(rows, REWARDS_CATEGORY)).toBe(true);
    await setPreference(client, 'user-1', REWARDS_CATEGORY, false);
    expect(categoryEnabled(await fetchPreferences(client, 'user-1'), REWARDS_CATEGORY)).toBe(false);
    // another player's rows never leak in
    expect(await fetchPreferences(client, 'user-2')).toEqual([]);
  });
});

describe('device tokens carry their provider', () => {
  it('iOS is apns, Android is fcm', () => {
    expect(providerForPlatform('ios')).toBe('apns');
    expect(providerForPlatform('android')).toBe('fcm');
    const row = deviceTokenRow('user-1', 'ios', 'tok123', '2.0.0');
    expect(row).toMatchObject({ app_id: 'languagedash', provider: 'apns', platform: 'ios', fcm_token: 'tok123', revoked_at: null });
  });

  it('registration upserts the token with its provider', async () => {
    const listeners = {};
    setPushPluginForTest({
      checkPermissions: () => Promise.resolve({ receive: 'granted' }),
      requestPermissions: () => Promise.resolve({ receive: 'granted' }),
      addListener: (name, fn) => { listeners[name] = fn; return Promise.resolve({ remove: () => Promise.resolve() }); },
      register: () => { listeners.registration({ value: 'device-token-1' }); return Promise.resolve(); }
    });
    const client = fakePublicClient();
    const res = await registerPush(client, { userId: 'user-1', platform: 'android', appVersion: '2.0.0' });
    expect(res).toEqual({ token: 'device-token-1', platform: 'android', provider: 'fcm' });
    expect(client.tables.device_tokens).toHaveLength(1);
    expect(client.tables.device_tokens[0]).toMatchObject({ user_id: 'user-1', app_id: 'languagedash', provider: 'fcm', fcm_token: 'device-token-1' });
    setPushPluginForTest(null);
  });

  it('registration quietly does nothing on web or without permission', async () => {
    expect(await registerPush(fakePublicClient(), { userId: 'user-1', platform: 'web' })).toBe(null);
    setPushPluginForTest({
      checkPermissions: () => Promise.resolve({ receive: 'denied' }),
      requestPermissions: () => Promise.resolve({ receive: 'denied' }),
      addListener: () => Promise.resolve({ remove: () => Promise.resolve() }),
      register: () => Promise.resolve()
    });
    expect(await registerPush(fakePublicClient(), { userId: 'user-1', platform: 'ios' })).toBe(null);
    setPushPluginForTest(null);
  });
});

describe('referral sharing and the credit inbox', () => {
  it('builds the referral link attribution reads back, and the claim round trips', async () => {
    const url = referralShareUrl(BASE, CODE);
    expect(url).toBe(BASE + '?r=' + CODE);
    const touch = parseTouch(new URL(url).search, '', {});
    expect(touch.share_ref).toBe(CODE);
    const rpc = fakeRpc({ claim_referral: ok({ ok: true, days: 30 }) });
    const store = memStore();
    const r = await claimFromFirstTouch(rpc, touch, store);
    expect(r.ok).toBe(true);
    expect(rpc.calls[0]).toEqual({ name: 'claim_referral', args: { p_code: CODE } });
  });

  it('no link without a real code', () => {
    expect(referralShareUrl(BASE, 'not-a-code')).toBe('');
    expect(referralShareText(CODE)).toContain(CODE);
  });

  it('credits land in the inbox whether or not any push exists', () => {
    const store = memStore();
    expect(noteReferralCredits(store, 2, 1000)).toEqual([]); // first look sets the baseline: no old news
    const added = noteReferralCredits(store, 3, 2000);
    expect(added).toHaveLength(1);
    expect(readInbox(store)).toHaveLength(1);
    expect(readInbox(store)[0].kind).toBe(REWARDS_CATEGORY);
    expect(noteReferralCredits(store, 3, 3000)).toEqual([]); // no double counting
    expect(noteReferralCredits(store, 5, 4000)).toHaveLength(2);
    expect(readInbox(store)).toHaveLength(3);
  });
});

describe('phrase cards', () => {
  const card = { id: 'en-zh-042', bw: ['water'], ans: '水', ansRoman: 'shuǐ', subj: 'Nature' };
  const pair = { known: 'en', target: 'zh' };

  it('carries the word, its translation, the pair, and the pronunciation', () => {
    const data = phraseCardData(card, pair);
    expect(data).toMatchObject({ phrase: '水', translation: 'water', roman: 'shuǐ', pairLabel: 'Mandarin Chinese', knownLabel: 'English' });
    const text = phraseShareText(data);
    expect(text).toContain('水');
    expect(text).toContain('shuǐ');
    expect(text).toContain('water');
  });

  it('a Latin script word simply has no pronunciation line', () => {
    const data = phraseCardData({ id: 'en-es-007', bw: ['dog'], ans: 'perro' }, { known: 'en', target: 'es' });
    expect(data.roman).toBe('');
    expect(phraseShareText(data).split('\n')).toHaveLength(3);
  });

  it('the phrase link opens the exact phrase and pair', () => {
    const url = phraseShareUrl(BASE, card, pair);
    const parsed = parsePhraseLink(new URL(url).search);
    expect(parsed).toEqual({ cardId: 'en-zh-042', pair: { known: 'en', target: 'zh' } });
    expect(parsePhraseLink('?nothing=1')).toBe(null);
  });
});

describe('run score and milestone cards', () => {
  it('score card facts: language, domain, speed, with the referral link appended', () => {
    const data = runScoreCardData({ score: 1250, correct: 12, wrong: 3, durationMs: 60000 }, { known: 'en', target: 'es' }, 'Health');
    expect(data).toMatchObject({ language: 'Spanish', domain: 'Health', speed: 15, score: 1250, correct: 12, total: 15 });
    const text = runScoreShareText(data, referralShareUrl(BASE, CODE));
    expect(text).toContain('Spanish');
    expect(text).toContain('Health');
    expect(text).toContain('15 words a minute');
    expect(text).toContain(BASE + '?r=' + CODE);
    // and without a referral code, no dangling invite line
    expect(runScoreShareText(data, '')).not.toContain('Pro free');
  });

  it('speed is words per minute, and zero without time', () => {
    expect(runSpeed(30, 60000)).toBe(30);
    expect(runSpeed(10, 0)).toBe(0);
  });

  it('milestone text is plain pride, no pressure wording', () => {
    expect(milestoneShareText({ kind: 'cards', value: 500 })).toContain('500 words');
    expect(milestoneShareText({ kind: 'days', value: 30 })).toContain('30 different days');
    const all = milestoneShareText({ kind: 'cards', value: 500 }) + milestoneShareText({ kind: 'days', value: 30 });
    expect(all.toLowerCase()).not.toMatch(/streak|miss|lose|hurry|keep up/);
  });
});

describe('deck challenges: server validated, no answers in the link', () => {
  const cards = [
    { id: 'en-es-001', bw: ['cat'], ans: 'gato', d: ['perro', 'pájaro'], subj: 'Animals' },
    { id: 'en-es-002', bw: ['dog'], ans: 'perro', d: ['gato', 'pez'], subj: 'Animals' }
  ];

  function ldAnswers() {
    return {
      publish_deck: ok('DECKCODE1'),
      get_shared_deck: ok([{ name: 'Deck challenge', card_count: cards.length, cards }])
    };
  }
  function pubAnswers() {
    return {
      create_share_link: ok({ id: 'link-1', app_id: 'languagedash', kind: 'deck_challenge', token: TOKEN, payload_ref: 'DECKCODE1' }),
      resolve_share_link: ok({ id: 'link-1', app_id: 'languagedash', kind: 'deck_challenge', token: TOKEN, payload_ref: 'DECKCODE1' })
    };
  }

  it('creates through the server deck record and the foundation link', async () => {
    const ld = fakeRpc(ldAnswers());
    const pub = fakeRpc(pubAnswers());
    const r = await createDeckChallenge(ld, pub, { cards, seed: 42, score: 900, base: BASE, referralCode: CODE });
    expect(r.ok).toBe(true);
    expect(r.deckCode).toBe('DECKCODE1');
    expect(ld.calls[0].name).toBe('publish_deck');
    expect(pub.calls[0].name).toBe('create_share_link');
    expect(pub.calls[0].args).toMatchObject({ p_app_id: 'languagedash', p_kind: 'deck_challenge', p_payload_ref: 'DECKCODE1' });
    const parsed = parseDeckChallengeLink(new URL(r.url).search);
    expect(parsed).toEqual({ token: TOKEN, seed: 42, score: 900 });
  });

  it('NEGATIVE CONTROL: the link and the link record carry no answer key', async () => {
    const ld = fakeRpc(ldAnswers());
    const pub = fakeRpc(pubAnswers());
    const r = await createDeckChallenge(ld, pub, { cards, seed: 42, score: 900, base: BASE, referralCode: CODE });
    const carried = r.url + '|' + JSON.stringify(pub.calls[0].args);
    for (const c of cards) {
      expect(carried).not.toContain(c.ans); // the answer word itself
      expect(carried).not.toContain(c.bw[0]); // and its translation
    }
    // the word set itself only ever comes from the server record on resolve
    expect(carried).not.toContain('en-es-001');
  });

  it('resolves only through the server: a dead token fetches no deck', async () => {
    const ld = fakeRpc(ldAnswers());
    const dead = fakeRpc({ resolve_share_link: ok(null) }); // revoked or expired: no row
    const r = await resolveDeckChallenge(ld, dead, TOKEN);
    expect(r.ok).toBe(false);
    expect(ld.calls).toHaveLength(0);
  });

  it('a live token resolves to the same word set, and results compare', async () => {
    const ld = fakeRpc(ldAnswers());
    const pub = fakeRpc(pubAnswers());
    const r = await resolveDeckChallenge(ld, pub, TOKEN);
    expect(r.ok).toBe(true);
    expect(r.cards.map((c) => c.id)).toEqual(['en-es-001', 'en-es-002']);
    expect(compareChallengeResults(900, 950)).toEqual({ delta: 50, verdict: 'ahead' });
    expect(compareChallengeResults(900, 900).verdict).toBe('tied');
    expect(compareChallengeResults(900, 800).verdict).toBe('behind');
  });

  it('the universal link path form parses, and junk does not', () => {
    expect(parseDeckChallengeRoute('/ld/' + TOKEN)).toEqual({ token: TOKEN });
    expect(parseDeckChallengeRoute('/ld/short')).toBe(null);
    expect(parseDeckChallengeLink('?ld=nope')).toBe(null);
  });

  it('notify asks the server to tell the partner; self and nobody are refused locally', async () => {
    const ld = fakeRpc({ notify_deck_challenge: ok({ ok: true }) });
    expect((await notifyDeckChallenge(ld, 'partner-1', TOKEN)).ok).toBe(true);
    expect(ld.calls[0].args).toEqual({ p_recipient: 'partner-1', p_token: TOKEN });
    expect((await notifyDeckChallenge(ld, '', TOKEN)).ok).toBe(false);
    expect(ld.calls).toHaveLength(1);
  });
});
