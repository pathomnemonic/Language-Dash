/**
 * pushshare.js — Language Dash's half of the fleet push and share plan (app_id 'languagedash').
 *
 * The shared foundation (public.device_tokens, public.notification_preferences, public.notification_outbox,
 * public.share_links and the send-push dispatcher, all on the one Supabase project) does the carrying.
 * This file is the app's own layer on top of it:
 *
 *   Share  — a phrase card for one word (text or a PNG through js/phrasecard.js), a run score card and
 *            milestone cards with the player's referral link appended, referral links themselves, and
 *            deck challenges whose word set lives in a server record (publish_deck) behind a foundation
 *            share link, so the link is validated by the server when a partner opens it.
 *   Push   — device token registration with the token's provider, the two opt in categories the
 *            dispatcher knows for this app (Rewards and Friend challenges, both off by default), and
 *            the producer call that tells a study partner a challenge is waiting. The referral credit
 *            producer is a database trigger (database/pushshare.sql); nothing here can fire it.
 *   Inbox  — referral credits always land in the app: the Settings card lists them from a small local
 *            inbox fed by the referral sync, whether or not any push was sent.
 *
 * The practice cue is the Daily reminder in Study settings (js/reminders.js): on device, opt in, off by
 * default. It is deliberately not rebuilt here.
 *
 * Banned by the plan, and absent here: daily vocabulary pushes by default, streak pressure in any
 * wording, leaderboard rank drop alerts, mascot guilt trips.
 *
 * Most functions take their transport (an rpc in the leaderboard _rpc shape, or a supabase-js shaped
 * public client) as an argument, so they are tested directly with fakes.
 */

import { isReferralCode, normalizeReferralCode } from './referral.js';
import { getLanguage } from './lang/languages.js';

export var PUSH_APP_ID = 'languagedash';
export var REWARDS_CATEGORY = 'referral.credited';
export var CHALLENGES_CATEGORY = 'challenge.received';
export var DECK_CHALLENGE_KIND = 'deck_challenge';
export var LD_ROUTE = '/ld';

/** The categories a player can switch in Settings, with the plan's defaults. Both start off. */
export var PUSH_CATEGORIES = [
  { id: REWARDS_CATEGORY, label: 'Reward news', desc: 'A push when a friend joins with your invite and your Pro reward lands. The reward itself always appears in the app, push or no push.', defaultEnabled: false },
  { id: CHALLENGES_CATEGORY, label: 'Friend challenges', desc: 'A push when a study partner sends you a deck challenge.', defaultEnabled: false }
];

/** This app's category defaults, mirroring the dispatcher's table. A stored preference always wins. */
export function categoryDefaultEnabled(category) {
  for (var i = 0; i < PUSH_CATEGORIES.length; i++) if (PUSH_CATEGORIES[i].id === category) return PUSH_CATEGORIES[i].defaultEnabled;
  return false;
}

/**
 * Whether a category is on for a player, from their stored preference rows (possibly none).
 * The same rule the dispatcher applies: a stored row wins, otherwise the app's default.
 * @param {{category: string, enabled: boolean}[] | null} rows
 */
export function categoryEnabled(rows, category) {
  var list = rows || [];
  for (var i = 0; i < list.length; i++) if (list[i] && list[i].category === category) return !!list[i].enabled;
  return categoryDefaultEnabled(category);
}

// ---------------------------------------------------------------------------
// Preferences (public.notification_preferences, through a public-schema client)
// ---------------------------------------------------------------------------

/** A supabase-js shaped read of this app's preference rows for one player. */
export function fetchPreferences(client, userId) {
  if (!client || !userId) return Promise.resolve([]);
  return client.from('notification_preferences')
    .select('category, enabled')
    .eq('user_id', userId)
    .eq('app_id', PUSH_APP_ID)
    .then(function (res) {
      if (res.error) throw new Error(res.error.message || 'Could not read notification settings.');
      return res.data || [];
    });
}

/** Write one category choice. The dispatcher reads the same table before every send. */
export function setPreference(client, userId, category, enabled) {
  if (!client || !userId) return Promise.reject(new Error('Sign in first.'));
  var row = { user_id: userId, app_id: PUSH_APP_ID, category: category, enabled: !!enabled, updated_at: new Date().toISOString() };
  return client.from('notification_preferences')
    .upsert(row, { onConflict: 'user_id,app_id,category' })
    .then(function (res) {
      if (res.error) throw new Error(res.error.message || 'Could not save that setting.');
      return row;
    });
}

// ---------------------------------------------------------------------------
// Device tokens (public.device_tokens): the foundation push.ts contract,
// on this app's audited plugin loading pattern (compare js/reminders.js).
// ---------------------------------------------------------------------------

var _pushPlugin = null;
var _testPushPlugin = null;

/** Tests inject a fake PushNotifications plugin. Pass null to clear. */
export function setPushPluginForTest(p) { _testPushPlugin = p; }

function loadPushPlugin() {
  if (_testPushPlugin) return Promise.resolve(_testPushPlugin);
  if (_pushPlugin) return Promise.resolve(_pushPlugin);
  return import('@capacitor/push-notifications').then(function (m) { _pushPlugin = m.PushNotifications || null; return _pushPlugin; }).catch(function () { return null; });
}

/** iOS tokens are native APNs tokens; Android tokens are FCM tokens. The provider column is what routes. */
export function providerForPlatform(platform) { return platform === 'ios' ? 'apns' : 'fcm'; }

/** The device_tokens row for one registration, exactly the foundation shape. */
export function deviceTokenRow(userId, platform, token, appVersion) {
  var now = new Date().toISOString();
  return {
    user_id: userId,
    app_id: PUSH_APP_ID,
    platform: platform,
    provider: providerForPlatform(platform),
    fcm_token: token,
    app_version: appVersion || null,
    updated_at: now,
    last_seen_at: now,
    revoked_at: null
  };
}

function upsertToken(client, userId, platform, token, appVersion) {
  if (!client || !userId || !token) return Promise.resolve(false);
  return client.from('device_tokens')
    .upsert(deviceTokenRow(userId, platform, token, appVersion), { onConflict: 'user_id,app_id,fcm_token' })
    .then(function (res) { return !res.error; })
    .catch(function () { return false; });
}

/**
 * Ask for permission (only ever called from a Settings switch, never at cold start), register, and keep
 * the stored token fresh on rotation. Resolves to { token, platform, provider } or null when push is
 * unavailable here (web, permission denied, an Android build with no FCM project behind it, signed out):
 * in every one of those cases the app simply runs without remote push.
 */
export function registerPush(client, opts) {
  opts = opts || {};
  var platform = opts.platform;
  if (platform !== 'ios' && platform !== 'android') return Promise.resolve(null);
  return loadPushPlugin().then(function (plugin) {
    if (!plugin) return null;
    return plugin.checkPermissions().then(function (perm) {
      if (perm.receive !== 'granted' && opts.requestPermission !== false) return plugin.requestPermissions();
      return perm;
    }).then(function (perm) {
      if (!perm || perm.receive !== 'granted') return null;
      var firstToken = new Promise(function (resolve) {
        plugin.addListener('registration', function (token) {
          resolve((token && token.value) || null);
          if (token && token.value) upsertToken(client, opts.userId, platform, token.value, opts.appVersion);
        });
        plugin.addListener('registrationError', function () { resolve(null); });
      });
      return Promise.resolve(plugin.register()).then(function () { return firstToken; });
    }).then(function (token) {
      if (!token) return null;
      return { token: token, platform: platform, provider: providerForPlatform(platform) };
    });
  }).catch(function () { return null; });
}

// ---------------------------------------------------------------------------
// The public-schema client. The leaderboard client is pinned to the language_dash schema; the
// foundation tables live in public, so this app keeps a second client on the same project and the
// same stored session (storageKey 'langdash-auth'), exactly the Roundsy pattern.
// ---------------------------------------------------------------------------

var SUPABASE_URL = 'YOUR_SUPABASE_URL';
var SUPABASE_ANON_KEY = 'YOUR_SUPABASE_ANON_KEY';
/** @type {Record<string, any>} */
var _env = (typeof import.meta !== 'undefined' && import.meta.env) || {};
if (_env.VITE_SUPABASE_URL) SUPABASE_URL = _env.VITE_SUPABASE_URL;
if (_env.VITE_SUPABASE_ANON_KEY) SUPABASE_ANON_KEY = _env.VITE_SUPABASE_ANON_KEY;
SUPABASE_URL = String(SUPABASE_URL).trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
SUPABASE_ANON_KEY = String(SUPABASE_ANON_KEY).trim();

/** True when this build carries the project address and public key (the same test as the leaderboard). */
export function pushShareConfigured() {
  return SUPABASE_URL !== 'YOUR_SUPABASE_URL' && SUPABASE_ANON_KEY !== 'YOUR_SUPABASE_ANON_KEY' && SUPABASE_URL.length > 0 && SUPABASE_ANON_KEY.length > 0;
}

var _publicClient = null;
var _publicClientPromise = null;

function loadSupabaseLib() {
  if (typeof window !== 'undefined' && window.supabase && window.supabase.createClient) return Promise.resolve();
  return import('@supabase/supabase-js').then(function (mod) {
    if (typeof window !== 'undefined') window.supabase = { createClient: mod.createClient };
  });
}

/** The shared public-schema client, or null when this build is not configured. */
export function getPublicClient() {
  if (_publicClient) return Promise.resolve(_publicClient);
  if (!pushShareConfigured()) return Promise.resolve(null);
  if (!_publicClientPromise) {
    _publicClientPromise = loadSupabaseLib().then(function () {
      _publicClient = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { auth: { storageKey: 'langdash-auth' } });
      return _publicClient;
    }).catch(function () { _publicClientPromise = null; return null; });
  }
  return _publicClientPromise;
}

/** Wrap a public client in the leaderboard _rpc shape ({ success, data, error }) for the helpers below. */
export function publicRpc(client) {
  return function (name, args) {
    if (!client) return Promise.resolve({ success: false, data: null, error: 'Not signed in' });
    return client.rpc(name, args || {}).then(function (res) {
      if (res.error) return { success: false, data: null, error: res.error.message };
      return { success: true, data: res.data, error: null };
    }).catch(function (e) { return { success: false, data: null, error: e.message }; });
  };
}

/** The signed in player's id from the public client, or null. */
export function currentUserId(client) {
  if (!client) return Promise.resolve(null);
  return client.auth.getSession().then(function (res) {
    var s = res && res.data && res.data.session;
    return s && s.user ? s.user.id : null;
  }).catch(function () { return null; });
}

// ---------------------------------------------------------------------------
// Referral links and the credit inbox
// ---------------------------------------------------------------------------

/** The link a referral share carries: the app address with the code as ?r= (attribution reads it). */
export function referralShareUrl(base, code) {
  if (!isReferralCode(code)) return '';
  var clean = String(base || '').split('#')[0].split('?')[0];
  return clean + '?r=' + normalizeReferralCode(code);
}

/** The text of a referral share: the reward, plainly, and the link. */
export function referralShareText(code) {
  return 'Join me on Language Dash and we both get a month of Pro free. Use my invite code ' + normalizeReferralCode(code) + ':';
}

var INBOX_KEY = 'ld_push_inbox';
var INBOX_SEEN_KEY = 'ld_push_inbox_seen_joined';

/** The local inbox: newest first. Entries are plain records ({ kind, at, text }). */
export function readInbox(store) {
  try {
    var raw = store && store.getItem(INBOX_KEY);
    var list = raw ? JSON.parse(raw) : [];
    return Array.isArray(list) ? list : [];
  } catch (e) { return []; }
}

function writeInbox(store, list) {
  try { if (store) store.setItem(INBOX_KEY, JSON.stringify(list.slice(0, 30))); } catch (e) { /* storage blocked: the server's joined count is still the record */ }
}

/**
 * Feed the inbox from a referral sync: when the joined count grew since the last sync, one entry per
 * new friend lands here. This is the "in the app, always" half of referral.credited; it runs whether
 * the Rewards push category is on, off, or the device has no push at all. Returns the entries added.
 */
export function noteReferralCredits(store, joined, now) {
  if (!store) return [];
  var total = Math.max(0, Math.floor(Number(joined) || 0));
  var seenRaw = null;
  try { seenRaw = store.getItem(INBOX_SEEN_KEY); } catch (e) { seenRaw = null; }
  if (seenRaw === null || seenRaw === undefined) {
    // A first look only sets the baseline, so a player with history is not greeted with old news.
    try { store.setItem(INBOX_SEEN_KEY, String(total)); } catch (e) { /* ignore */ }
    return [];
  }
  var seen = Math.max(0, Math.floor(Number(seenRaw) || 0));
  if (total <= seen) return [];
  var list = readInbox(store);
  var added = [];
  for (var i = seen; i < total; i++) {
    var entry = { kind: REWARDS_CATEGORY, at: (now || Date.now()), text: 'A friend joined with your invite. A month of Pro was added for both of you.' };
    list.unshift(entry);
    added.push(entry);
  }
  writeInbox(store, list);
  try { store.setItem(INBOX_SEEN_KEY, String(total)); } catch (e) { /* ignore */ }
  return added;
}

// Shared invites counter (D5): how many times Share or Copy link was used in the referral box on this device.
// Local only, never presented as friends who opened or installed: just invites sent from here.

var SHARED_COUNT_KEY = 'ld_referral_shared_count';

/** How many invites have been shared from the referral box on this device. */
export function getReferralShareCount(store) {
  if (!store) return 0;
  try {
    var raw = store.getItem(SHARED_COUNT_KEY);
    return raw ? Math.max(0, Math.floor(Number(raw) || 0)) : 0;
  } catch (e) { return 0; }
}

/** Record one more invite shared from the referral box. Returns the new count, or the unchanged count when the write failed. */
export function incrementReferralShareCount(store) {
  if (!store) return 0;
  var before = getReferralShareCount(store);
  var next = before + 1;
  try { store.setItem(SHARED_COUNT_KEY, String(next)); } catch (e) { return before; }
  return next;
}

// ---------------------------------------------------------------------------
// Phrase cards: one word, shared as text or as a card image (js/phrasecard.js)
// ---------------------------------------------------------------------------

/**
 * The shareable shape of one card: the word being learned, its translation into the player's
 * language, the pronunciation line when the word has one, and the pair it belongs to.
 * @param {{ans?: string, bw?: string[], ansRoman?: string}} card
 * @param {{known: string, target: string}} pair
 */
export function phraseCardData(card, pair) {
  var p = pair || { known: 'en', target: 'es' };
  return {
    phrase: String((card && card.ans) || ''),
    translation: String((card && card.bw && card.bw[0]) || ''),
    roman: String((card && card.ansRoman) || ''),
    known: p.known,
    target: p.target,
    pairLabel: (getLanguage(p.target) || {}).name || p.target,
    knownLabel: (getLanguage(p.known) || {}).name || p.known
  };
}

/** The lines of a phrase share, used verbatim for the text share and drawn on the card image. */
export function phraseShareLines(data) {
  var lines = [data.phrase];
  if (data.roman) lines.push(data.roman);
  lines.push(data.translation + '  (' + data.knownLabel + ')');
  lines.push('Learning ' + data.pairLabel + ' on Language Dash');
  return lines;
}

export function phraseShareText(data) { return phraseShareLines(data).join('\n'); }

/**
 * The deep link for one phrase: the app address carrying the phrase id and the pair, so a partner
 * opens the exact word. The id alone says which card; nothing about its answers travels beyond the
 * word itself, which is the share.
 */
export function phraseShareUrl(base, card, pair) {
  var p = pair || { known: 'en', target: 'es' };
  var clean = String(base || '').split('#')[0].split('?')[0];
  return clean + '?phrase=' + encodeURIComponent(String((card && card.id) || '')) + '&pair=' + p.known + '>' + p.target;
}

/** Read a phrase link's query back: { cardId, pair } or null. */
export function parsePhraseLink(search) {
  var params = {};
  String(search || '').replace(/^\?/, '').split('&').forEach(function (part) {
    if (!part) return;
    var i = part.indexOf('=');
    var k = i < 0 ? part : part.slice(0, i);
    var v = i < 0 ? '' : part.slice(i + 1);
    try { v = decodeURIComponent(v); } catch (e) { /* keep raw */ }
    params[k] = v;
  });
  if (!params.phrase) return null;
  var m = /^([a-z]{2})>([a-z]{2})$/.exec(params.pair || '');
  return { cardId: params.phrase, pair: m ? { known: m[1], target: m[2] } : null };
}

// ---------------------------------------------------------------------------
// Run score cards and milestone cards
// ---------------------------------------------------------------------------

/** Words per minute over a run: the speed a score card brags about. */
export function runSpeed(answered, durationMs) {
  var mins = (Number(durationMs) || 0) / 60000;
  if (mins <= 0) return 0;
  return Math.round((Number(answered) || 0) / mins);
}

/**
 * The score card facts for a finished run: language, the clinical domain (the run's most played
 * topic), speed, and the score itself.
 * @param {{score?: number, correct?: number, wrong?: number, durationMs?: number}} summary
 * @param {{known: string, target: string}} pair
 * @param {string} [domain] the run's top topic, when known
 */
export function runScoreCardData(summary, pair, domain) {
  var p = pair || { known: 'en', target: 'es' };
  var correct = Math.max(0, Math.floor((summary && summary.correct) || 0));
  var wrong = Math.max(0, Math.floor((summary && summary.wrong) || 0));
  return {
    language: (getLanguage(p.target) || {}).name || p.target,
    domain: String(domain || ''),
    speed: runSpeed(correct + wrong, summary && summary.durationMs),
    score: Math.max(0, Math.floor((summary && summary.score) || 0)),
    correct: correct,
    total: correct + wrong
  };
}

/** Score card text, with the player's referral link appended when they have one (the brief's rule). */
export function runScoreShareText(data, referralUrl) {
  var bits = ['I scored ' + data.score.toLocaleString() + ' learning ' + data.language + ' on Language Dash.'];
  var facts = [];
  if (data.domain) facts.push('Mostly ' + data.domain);
  if (data.total > 0) facts.push(data.correct + '/' + data.total + ' right');
  if (data.speed > 0) facts.push(data.speed + ' words a minute');
  if (facts.length) bits.push(facts.join(' · '));
  if (referralUrl) bits.push('Play with my invite and we both get a month of Pro free: ' + referralUrl);
  return bits.join('\n');
}

/** Milestone card text: words met, or days practiced. Plain pride, no pressure wording. */
export function milestoneShareText(milestone) {
  if (!milestone) return '';
  if (milestone.kind === 'cards') return 'I have now met ' + Number(milestone.value || 0).toLocaleString() + ' words on Language Dash.';
  if (milestone.kind === 'days') return 'I have practiced on ' + Number(milestone.value || 0) + ' different days with Language Dash.';
  return '';
}

// ---------------------------------------------------------------------------
// Deck challenges: the word set lives in a server record; the link is a
// foundation share link whose token the server validates on resolve.
// ---------------------------------------------------------------------------

/**
 * What a challenge link carries, and all it carries: the share token, the seed that orders the deck,
 * the sender's score to beat, and the referral code when known. Card contents never travel in the
 * link: the word set is fetched from the server record the token points at.
 */
export function deckChallengeUrl(base, opts) {
  var clean = String(base || '').split('#')[0].split('?')[0];
  var q = ['ld=' + encodeURIComponent(opts.token), 'seed=' + Math.floor(Number(opts.seed) || 0), 'score=' + Math.max(0, Math.floor(Number(opts.score) || 0))];
  if (isReferralCode(opts.referralCode)) q.push('r=' + normalizeReferralCode(opts.referralCode));
  return clean + '?' + q.join('&');
}

/** Read a challenge link's query back: { token, seed, score } or null. */
export function parseDeckChallengeLink(search) {
  var params = {};
  String(search || '').replace(/^\?/, '').split('&').forEach(function (part) {
    if (!part) return;
    var i = part.indexOf('=');
    var k = i < 0 ? part : part.slice(0, i);
    var v = i < 0 ? '' : part.slice(i + 1);
    try { v = decodeURIComponent(v); } catch (e) { /* keep raw */ }
    if (!(k in params)) params[k] = v;
  });
  if (!params.ld || !/^[A-Za-z0-9_-]{16,}$/.test(params.ld)) return null;
  return {
    token: params.ld,
    seed: Math.max(0, Math.floor(Number(params.seed) || 0)),
    score: Math.max(0, Math.floor(Number(params.score) || 0))
  };
}

/** The universal link path form of a challenge (native appUrlOpen routing): /ld/<token>. */
export function parseDeckChallengeRoute(pathname) {
  var m = /^\/ld\/([A-Za-z0-9_-]{16,})$/.exec(String(pathname || ''));
  return m ? { token: m[1] } : null;
}

/**
 * Create a deck challenge: publish the word set as a server deck record, then mint the foundation
 * share link that points at it. `ldRpc` is the leaderboard-shaped rpc (language_dash schema),
 * `pubRpc` the public-schema one. The cards are stored by publish_deck exactly like any shared deck;
 * the link itself carries no card contents at all.
 * @returns {Promise<{ok: boolean, token?: string, deckCode?: string, url?: string, error?: string}>}
 */
export function createDeckChallenge(ldRpc, pubRpc, opts) {
  opts = opts || {};
  var cards = Array.isArray(opts.cards) ? opts.cards : [];
  if (!cards.length) return Promise.resolve({ ok: false, error: 'Pick some words for the challenge first.' });
  return Promise.resolve(ldRpc('publish_deck', { p_name: String(opts.name || 'Deck challenge').slice(0, 60), p_cards: cards })).then(function (pub) {
    if (!pub || !pub.success) return { ok: false, error: (pub && pub.error) || 'Could not save the challenge.' };
    var code = Array.isArray(pub.data) ? pub.data[0] : pub.data;
    if (typeof code !== 'string' || !code) return { ok: false, error: 'Could not save the challenge.' };
    var expires = opts.expiresAt || new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
    return Promise.resolve(pubRpc('create_share_link', { p_app_id: PUSH_APP_ID, p_kind: DECK_CHALLENGE_KIND, p_payload_ref: code, p_expires_at: expires })).then(function (link) {
      if (!link || !link.success) return { ok: false, error: (link && link.error) || 'Could not make the challenge link.' };
      var row = Array.isArray(link.data) ? link.data[0] : link.data;
      if (!row || !row.token) return { ok: false, error: 'Could not make the challenge link.' };
      return { ok: true, token: row.token, deckCode: code, url: deckChallengeUrl(opts.base, { token: row.token, seed: opts.seed, score: opts.score, referralCode: opts.referralCode }) };
    });
  }).catch(function (e) { return { ok: false, error: (e && e.message) || 'Could not make the challenge link.' }; });
}

/**
 * Open a deck challenge: the server validates the token first (a revoked or expired link resolves to
 * no row, and no deck is fetched), then the word set comes from the server deck record.
 * @returns {Promise<{ok: boolean, cards?: object[], name?: string, deckCode?: string, error?: string}>}
 */
export function resolveDeckChallenge(ldRpc, pubRpc, token) {
  return Promise.resolve(pubRpc('resolve_share_link', { p_token: String(token || '') })).then(function (res) {
    var row = res && res.success ? (Array.isArray(res.data) ? res.data[0] : res.data) : null;
    if (!row || row.app_id !== PUSH_APP_ID || row.kind !== DECK_CHALLENGE_KIND) {
      return { ok: false, error: 'That challenge link is not valid any more.' };
    }
    return Promise.resolve(ldRpc('get_shared_deck', { p_code: String(row.payload_ref || '').slice(0, 12) })).then(function (deck) {
      var drow = deck && deck.success ? (Array.isArray(deck.data) ? deck.data[0] : deck.data) : null;
      if (!drow || !Array.isArray(drow.cards)) return { ok: false, error: 'That challenge is not available any more.' };
      return { ok: true, cards: drow.cards, name: drow.name || '', deckCode: row.payload_ref };
    });
  }).catch(function (e) { return { ok: false, error: (e && e.message) || 'That challenge link is not valid any more.' }; });
}

/**
 * Tell a study partner the challenge is waiting (database/pushshare.sql). The outbox row is written
 * either way; the dispatcher delivers it only if the partner enabled Friend challenges.
 */
export function notifyDeckChallenge(ldRpc, recipientUserId, token) {
  if (!recipientUserId || !token) return Promise.resolve({ ok: false, error: 'Choose a study partner first.' });
  return Promise.resolve(ldRpc('notify_deck_challenge', { p_recipient: recipientUserId, p_token: String(token) })).then(function (res) {
    var d = res && res.success ? res.data : null;
    if (d && typeof d === 'object' && 'ok' in d) return d;
    return { ok: false, error: (res && res.error) || 'Could not send the challenge.' };
  }).catch(function (e) { return { ok: false, error: (e && e.message) || 'Could not send the challenge.' }; });
}

/** How a partner's finished run compares with the sender's score. */
export function compareChallengeResults(senderScore, myScore) {
  var delta = Math.floor(Number(myScore) || 0) - Math.floor(Number(senderScore) || 0);
  return { delta: delta, verdict: delta > 0 ? 'ahead' : delta < 0 ? 'behind' : 'tied' };
}
