/**
 * leaderboard.js — Leaderboard, friends, authentication, and social services
 *
 * Agent 12 — Complete replacement file
 *
 * Architecture contract compliance:
 * - Uses Supabase Auth (auth.uid()) for all write operations
 * - No anonymous score writes
 * - Inspects resolved Supabase { error } values (not just .catch())
 * - Preserves maximum profile bests via server-side GREATEST()
 * - One best entry per user/mode/season via leaderboard_best view
 * - Invites have proper lifecycle states (not deleted on read)
 * - Supports unfriend, block, report
 * - All remote values rendered safely (textContent only — rendering is UI's job)
 * - Subscriptions are tracked for cleanup via dispose()
 * - Protocol version 3
 *
 * Dependencies expected from other agents:
 * - js/errors.js: reportError, requireSupabaseSuccess (Agent 6)
 * - js/dom.js: escapeHTML, createElement, setText, clearElement (Agent 5)
 * - js/storage.js: storage.get('profileName'), etc. (Agent 3)
 *
 * Exports:
 * - leaderboard (singleton service object)
 *
 * Removed exports (vs. prior version):
 * - renderLeaderboardScreen (moved to UI agent responsibility)
 * - bindLeaderboardEvents (moved to UI agent responsibility)
 * - getOrCreatePlayerId (replaced by authenticated user ID)
 */

// ===== CDN LOADING =====


// ===== CONFIGURATION =====
// Replace these with your Supabase project values.
// These are safe to expose — RLS handles authorization.

import { getAuthRedirectUrl, parseAuthLink, isNative } from './native.js';
import { AUTH_PROVIDERS, providerOf } from './authproviders.js';
import { authorizeWithApple, nativeAppleAvailable, isAppleCancel } from './applenative.js';

var SUPABASE_URL = 'YOUR_SUPABASE_URL';
var SUPABASE_ANON_KEY = 'YOUR_SUPABASE_ANON_KEY';

// Build-time override: set VITE_SUPABASE_URL / VITE_SUPABASE_ANON_KEY (e.g. in
// .env.local or your host's env vars) instead of editing this file.
/** @type {Record<string, any>} */
var _env = (typeof import.meta !== 'undefined' && import.meta.env) || {};
if (_env.VITE_SUPABASE_URL) SUPABASE_URL = _env.VITE_SUPABASE_URL;
if (_env.VITE_SUPABASE_ANON_KEY) SUPABASE_ANON_KEY = _env.VITE_SUPABASE_ANON_KEY;
// Tolerate a trailing slash or an accidental /rest/v1 suffix.
SUPABASE_URL = String(SUPABASE_URL).trim().replace(/\/+$/, '').replace(/\/rest\/v1$/, '');
SUPABASE_ANON_KEY = String(SUPABASE_ANON_KEY).trim();

// ===== INTERNAL STATE =====

var _client = null;
var _session = null;
var _userId = null;
var _loadPromise = null;
var _subscriptions = [];
var _disposed = false;
var _authError = null;
var _authListeners = [];
var _authSettings = null;
// Membership: this app shares one Supabase project (and one login) with other apps, but Language Dash data lives only in its
// own schema and a login becomes a Language Dash member only when the player says so (join_language_dash). Until then every
// backend feature stays off, exactly as for a guest. null = not asked yet.
var _member = null;
var _joinedAt = null;
var _membershipFor = null;   // the user id the membership answer belongs to
var _membershipPromise = null;
var _membershipError = null;
var _pendingAppleToken = '';
var DB_SCHEMA = 'language_dash';
var REMOVE_SIGNIN_CONFIRM = 'REMOVE MY SIGN-IN';

/** A guest has no email (anonymous sign-in). Guests are never members. */
function isGuestUser(user) { return !user || !!(user.is_anonymous || !user.email); }

// ===== MODE LABELS (for display — UI agent may override) =====

var MODE_LABELS = {
  'endless': 'Endless',
  'daily': 'Daily',
  'study': 'Study',
  'weakness': 'Weakness',
  'versus': 'Versus',
  'mp_highscore': 'High Score',
  'mp_suddendeath': 'Sudden Death',
  'mp_race': 'Race',
  'timed_practice': 'Timed Practice',
  'tournament': 'Weekly Tournament'
};

// ===== HELPERS =====

/**
 * Weekly season key (ISO week, UTC), e.g. "2026-W40". Scores are stored with
 * this season so the weekly board resets every Monday; the all-time board
 * reads across seasons.
 * @param {Date} [date]
 * @returns {string}
 */
function getSeasonKey(date) {
  var d = new Date(Date.UTC((date || new Date()).getUTCFullYear(), (date || new Date()).getUTCMonth(), (date || new Date()).getUTCDate()));
  var day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  var yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  var week = Math.ceil(((d.getTime() - yearStart.getTime()) / 86400000 + 1) / 7);
  return d.getUTCFullYear() + '-W' + (week < 10 ? '0' : '') + week;
}

function isConfigured() {
  return (
    SUPABASE_URL !== 'YOUR_SUPABASE_URL' &&
    SUPABASE_ANON_KEY !== 'YOUR_SUPABASE_ANON_KEY' &&
    SUPABASE_URL.length > 0 &&
    SUPABASE_ANON_KEY.length > 0
  );
}

/**
 * Load Supabase client library from CDN.
 * Caches the promise so it loads only once.
 * @returns {Promise<void>}
 */
function loadSupabaseLib() {
  if (window.supabase && window.supabase.createClient) {
    return Promise.resolve();
  }
  if (!_loadPromise) {
    // Bundled (code-split) instead of fetched from a CDN.
    _loadPromise = import('@supabase/supabase-js').then(function (mod) {
      window.supabase = { createClient: mod.createClient };
    }).catch(function (e) {
      _loadPromise = null;
      throw e;
    });
  }
  return _loadPromise;
}

/**
 * Inspect a Supabase query result and throw if error is present.
 * Architecture §17.3: Relying only on .catch() is prohibited.
 *
 * @param {object} result - { data, error, ... }
 * @param {string} [context] - Description for error reporting
 * @returns {*} result.data
 */
function requireSuccess(result, context) {
  if (result.error) {
    if (isNotMemberError(result.error)) onNotMember();
    var msg = (context || 'Supabase') + ': ' + (result.error.message || result.error.code || 'Unknown error');
    console.warn('[Leaderboard]', msg);
    throw new Error(msg);
  }
  return result.data;
}

/**
 * Get the current authenticated user ID.
 * Returns null if not authenticated.
 * @returns {string|null}
 */
function getUserId() {
  return _userId || null;
}

/** Set the signed-in user; a different user means the membership answer no longer applies. */
function setUser(id) {
  id = id || null;
  if (id !== _userId) { _member = null; _joinedAt = null; _membershipFor = null; _membershipPromise = null; _membershipError = null; }
  _userId = id;
}

/** Signed in AND a Language Dash member: the one gate every backend feature checks. */
function isMemberNow() {
  return !!_userId && _member === true && _membershipFor === _userId;
}

/** Does this error mean "signed in, but not a Language Dash member"? */
function isNotMemberError(err) {
  return !!err && (/not_a_member/i.test(String(err.message || '')) || (err.code === '42501' && /member/i.test(String(err.message || ''))));
}

function tellListeners(event) {
  setTimeout(function () {
    _authListeners.slice().forEach(function (fn) {
      try { fn(event, _session); } catch (e) { console.warn('[Leaderboard] auth listener failed:', e.message); }
    });
  }, 0);
}

function sendPendingAppleToken() {
  if (!_pendingAppleToken || !isMemberNow()) return;
  var tok = _pendingAppleToken;
  _pendingAppleToken = '';
  leaderboard.proFunction('apple_token', { refresh_token: tok });
}

function setMember(value, joinedAt, userId) {
  var was = _member === true;
  _member = value;
  _joinedAt = joinedAt || null;
  _membershipFor = userId || _userId;
  if (value === true) sendPendingAppleToken();
  if (value === true && !was) tellListeners('SIGNED_IN');          // (cloud save, friends and the rest start now)
  if (value === false && was) tellListeners('MEMBERSHIP_REQUIRED');
}

/**
 * The membership check itself failed (a network or RPC error), which says nothing about the answer: keep the
 * answer already held for this login and report the error alongside it. With no answer held yet, stay unknown
 * (the account screen shows the error and a retry) rather than declaring the login a non-member.
 */
function membershipUnknown(uid) {
  if (_member !== null && _membershipFor === uid) return { member: _member === true, joinedAt: _joinedAt, error: _membershipError };
  _membershipFor = uid;
  return { member: false, joinedAt: null, error: _membershipError };
}

/** A gated call said "not_a_member": the answer we held is out of date. Ask again, and tell the account screen. */
function onNotMember() {
  if (_member !== false) { _member = false; _membershipFor = _userId; tellListeners('MEMBERSHIP_REQUIRED'); }
  leaderboard.refreshMembership(true);
}

/** Watch a Postgrest call for the not_a_member error (the chain still works: only `then` is wrapped). */
function watchMembership(builder) {
  if (!builder || typeof builder.then !== 'function') return builder;
  var inner = builder.then.bind(builder);
  builder.then = function (ok, bad) {
    return inner(function (res) {
      if (res && res.error && isNotMemberError(res.error)) onNotMember();
      return ok ? ok(res) : res;
    }, bad);
  };
  return builder;
}

/**
 * Get the mode display label.
 * @param {string} mode
 * @returns {string}
 */
var MIN_PASSWORD = 8;
var EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Where Supabase's email links (confirm, reset) send the player back to. */
function getRedirectUrl() {
  return getAuthRedirectUrl();
}

/** @returns {string|null} a message for the first problem, or null */
function validateCredentials(email, password, isSignUp) {
  if (!EMAIL_PATTERN.test(String(email || '').trim())) return 'Enter a valid email address.';
  if (!password) return 'Enter your password.';
  if (isSignUp && String(password).length < MIN_PASSWORD) return 'Use at least ' + MIN_PASSWORD + ' characters for your password.';
  return null;
}

/** Turn Supabase auth errors into plain language. */
function friendlyAuthError(error) {
  var msg = (error && error.message) || 'Something went wrong.';
  if (/invalid login credentials/i.test(msg)) return 'Email or password is incorrect.';
  if (/email not confirmed/i.test(msg)) return 'Confirm your email first: check your inbox for the link.';
  if (/already (been )?registered|already exists/i.test(msg)) return 'That email already has an account. Try signing in instead.';
  if (/rate limit|too many/i.test(msg)) return 'Too many attempts. Please wait a few minutes and try again.';
  if (/password.*(weak|short|least)/i.test(msg)) return msg;
  return msg;
}

/** Plain-language messages for a failed "Continue with ..." sign-in. */
function providerError(error, label, linking) {
  var msg = (error && error.message) || '';
  if (/provider.*not enabled|unsupported provider|not enabled/i.test(msg)) return label + ' sign-in is not switched on for this game yet.';
  if (/manual linking/i.test(msg)) return 'Linking is not switched on yet. Use the email option, or try again later.';
  if (/already (been )?(linked|registered|exists)|identity.*exists/i.test(msg)) return 'That ' + label + ' login already has an account. Choose "I have an account" to sign in with it.';
  return friendlyAuthError(error);
}

function getModeLabel(mode) {
  return MODE_LABELS[mode] || mode || 'Unknown';
}

// ===== LEADERBOARD SERVICE =====

var leaderboard = {

  /**
   * Initialize the leaderboard service.
   * Loads Supabase, creates client, and listens for auth state changes.
   * @returns {Promise<void>}
   */
  init: function () {
    if (_disposed) return Promise.reject(new Error('Leaderboard disposed'));
    if (!isConfigured()) {
      console.info('[Leaderboard] Not configured — leaderboard features disabled.');
      return Promise.resolve();
    }

    return loadSupabaseLib().then(function () {
      if (_client) return; // Already initialized

      _client = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, { db: { schema: DB_SCHEMA }, auth: { storageKey: 'langdash-auth' } }); // (its own schema in the shared project; its own session key, never shared with another app on this host)
      var plainRpc = _client.rpc;
      if (typeof plainRpc === 'function') _client.rpc = function () { return watchMembership(plainRpc.apply(_client, arguments)); };

      // Listen for auth state changes
      var authSubscription = _client.auth.onAuthStateChange(function (event, session) {
        _session = session;
        setUser(session && session.user ? session.user.id : null);
        if (event === 'SIGNED_OUT') { _member = null; }
        // A real login: find out (deferred, never inside the auth lock) whether it already belongs to Language Dash.
        if (session && session.user && !isGuestUser(session.user) && event !== 'SIGNED_OUT') setTimeout(function () { leaderboard.refreshMembership(); }, 0);
        // Sign in with Apple hands over a token only now, at sign-in. Keep it (server side, never in the page) so that
        // deleting the account can revoke the Apple login, which the App Store requires.
        if (event === 'SIGNED_IN' && session && session.provider_refresh_token && providerOf(session.user) === 'apple') {
          var appleToken = session.provider_refresh_token;
          // (held in memory until this login is a Language Dash member: nothing is sent to our functions before that)
          _pendingAppleToken = appleToken;
          setTimeout(function () { sendPendingAppleToken(); }, 0);
        }
        // Deferred so listeners never run inside the Supabase auth lock.
        setTimeout(function () {
          _authListeners.slice().forEach(function (fn) {
            try { fn(event, session); } catch (e) { console.warn('[Leaderboard] auth listener failed:', e.message); }
          });
        }, 0);
      });

      // Store for cleanup
      if (authSubscription && authSubscription.data && authSubscription.data.subscription) {
        _subscriptions.push(authSubscription.data.subscription);
      }

      // Check the initial session. A visitor with no session stays a local guest: no anonymous account is created
      // (an anonymous login can never be a member, and the auth pool is shared with other apps).
      return _client.auth.getSession().then(function (result) {
        if (result.data && result.data.session) {
          _session = result.data.session;
          setUser(result.data.session.user ? result.data.session.user.id : null);
          return leaderboard.refreshMembership();
        }
        return null;
      });
    }).catch(function (e) {
      console.warn('[Leaderboard] Init failed:', e.message);
    });
  },

  /**
   * Sign in anonymously (requires "Allow anonymous sign-ins" in Supabase).
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  signInAnonymously: function () {
    if (!_client) return Promise.resolve({ success: false, error: 'Not configured' });
    return _client.auth.signInAnonymously().then(function (res) {
      if (res.error || !res.data || !res.data.session) {
        _authError = (res.error && res.error.message) || 'Sign-in failed';
        console.warn('[Leaderboard] Anonymous sign-in failed:', _authError);
        return { success: false, error: _authError };
      }
      _authError = null;
      _session = res.data.session;
      setUser(res.data.session.user.id);
      return { success: true, error: null };
    }).catch(function (e) {
      _authError = e.message;
      return { success: false, error: e.message };
    });
  },

  /**
   * Attach an email to the current (anonymous) account so progress on the
   * leaderboard survives clearing the browser. Supabase emails a confirmation
   * link. If already signed out, sends a magic sign-in link instead.
   * @param {string} email
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  linkEmail: function (email) {
    if (!_client) return Promise.resolve({ success: false, error: 'Not configured' });
    email = String(email || '').trim();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return Promise.resolve({ success: false, error: 'Enter a valid email address.' });
    }
    // A real login already has its email, and changing it is not what this is for; a signed out visitor gets a sign-in link that
    // never creates an account (an account is made on purpose, in the account screen).
    if (_userId && !isGuestUser(_session && _session.user)) return Promise.resolve({ success: false, error: 'You are already signed in.' });
    var request = _userId
      ? _client.auth.updateUser({ email: email })
      : _client.auth.signInWithOtp({ email: email, options: { shouldCreateUser: false } });
    return request.then(function (res) {
      if (res.error) return { success: false, error: res.error.message };
      return { success: true, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Create a real account. A guest keeps their identity (scores, friends and
   * groups stay attached) by upgrading the existing anonymous user; a signed-out
   * visitor gets a brand new account.
   * @param {string} email
   * @param {string} password - at least 8 characters
   * @returns {Promise<{success: boolean, needsConfirm?: boolean, error: string|null}>}
   */
  signUp: function (email, password) {
    if (!_client) return Promise.resolve({ success: false, error: 'Not configured' });
    var problem = validateCredentials(email, password, true);
    if (problem) return Promise.resolve({ success: false, error: problem });
    email = String(email).trim();
    var user = _session && _session.user;
    var request = user && user.is_anonymous
      ? _client.auth.updateUser({ email: email, password: password }, { emailRedirectTo: getRedirectUrl() })
      : _client.auth.signUp({ email: email, password: password, options: { emailRedirectTo: getRedirectUrl() } });
    return request.then(function (res) {
      if (res.error) return { success: false, error: friendlyAuthError(res.error) };
      var data = res.data || {};
      var created = data.user || null;
      var pending = !!(created && (created.new_email || (!created.email_confirmed_at && !data.session)));
      return { success: true, needsConfirm: pending, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Sign in to an existing account.
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  signIn: function (email, password) {
    if (!_client) return Promise.resolve({ success: false, error: 'Not configured' });
    var problem = validateCredentials(email, password, false);
    if (problem) return Promise.resolve({ success: false, error: problem });
    return _client.auth.signInWithPassword({ email: String(email).trim(), password: password }).then(function (res) {
      if (res.error || !res.data || !res.data.session) {
        return { success: false, error: friendlyAuthError(res.error) };
      }
      _session = res.data.session;
      setUser(res.data.session.user.id);
      return leaderboard.refreshMembership().then(function (m) { return { success: true, member: !!m.member, error: null }; });
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Which sign-in providers are switched on in Supabase (its public auth settings), so only working buttons are shown.
   * Resolves the "external" map ({ google: true, ... }), or null when it could not be read.
   */
  getAuthSettings: function () {
    if (!isConfigured()) return Promise.resolve(null);
    if (_authSettings) return Promise.resolve(_authSettings);
    return fetch(SUPABASE_URL + '/auth/v1/settings', { headers: { apikey: SUPABASE_ANON_KEY } }).then(function (res) {
      return res.ok ? res.json() : null;
    }).then(function (j) {
      _authSettings = j && j.external && typeof j.external === 'object' ? j.external : null;
      return _authSettings;
    }).catch(function () { return null; });
  },

  /**
   * Email a one-tap sign-in link (no password).
   *  - `link: true` (a guest choosing "I am new"): the guest account is upgraded in place with that email, which Supabase
   *    asks them to confirm; their scores, friends and groups stay.
   *  - otherwise (a returning player): signs in to the existing account. It never makes a new one by accident.
   * @param {string} email
   * @param {{link?: boolean}} [opts]
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  sendSignInLink: function (email, opts) {
    if (!_client) return Promise.resolve({ success: false, error: 'Not configured' });
    email = String(email || '').trim();
    if (!EMAIL_PATTERN.test(email)) return Promise.resolve({ success: false, error: 'Enter a valid email address.' });
    var guest = !!(_session && _session.user && _session.user.is_anonymous);
    var request = (opts && opts.link && guest)
      ? _client.auth.updateUser({ email: email }, { emailRedirectTo: getRedirectUrl() })
      : _client.auth.signInWithOtp({ email: email, options: { emailRedirectTo: getRedirectUrl(), shouldCreateUser: false } });
    return request.then(function (res) {
      if (res.error) {
        var msg = (res.error && res.error.message) || '';
        if (/signups? not allowed|user not found|otp/i.test(msg) && /not allowed|not found/i.test(msg)) return { success: false, error: 'There is no account with that email. Choose "I am new" to create one.' };
        return { success: false, error: friendlyAuthError(res.error) };
      }
      return { success: true, error: null };
    }).catch(function (e) {
      return { success: false, error: (e && e.message) || 'Could not send the email.' };
    });
  },

  /**
   * Sign in with Google, Apple, ... through Supabase.
   *  - `link: true` (a guest choosing "I am new"): the guest account is upgraded in place, so its scores, friends and groups
   *    stay with it. Needs "Allow manual linking" in Supabase. If that login already belongs to another account, say so.
   *  - otherwise (a returning player): sign in to that account, which then loads its cloud save.
   * On the website the page leaves for the provider and comes back signed in. In the phone app the provider opens in the
   * system browser (Google refuses embedded web views) and the app's link brings the player back (handleAuthLink).
   * @param {string} provider a key of AUTH_PROVIDERS
   * @param {{link?: boolean}} [opts]
   * @returns {Promise<{success: boolean, redirected?: boolean, error: string|null}>}
   */
  signInWithProvider: function (provider, opts) {
    function nativeAppleSignIn() {
      return authorizeWithApple().then(function (a) {
        return _client.auth.signInWithIdToken({ provider: 'apple', token: a.identityToken, nonce: a.nonce }).then(function (res) {
          if (res.error) return { success: false, error: providerError(res.error, 'Apple', false) };
          // Keep a revocable token server side (an App Store rule for deleting the account); never blocks signing in.
          if (a.authorizationCode) setTimeout(function () { leaderboard.proFunction('apple_code', { code: a.authorizationCode }); }, 500);
          return { success: true, redirected: false, error: null };
        });
      }).catch(function (e) {
        if (isAppleCancel(e)) return { success: false, cancelled: true, error: null };
        return { success: false, error: 'Could not sign in with Apple. Try the email option instead.' };
      });
    }
    if (!_client) return Promise.resolve({ success: false, error: 'Not configured' });
    var def = AUTH_PROVIDERS[provider];
    if (!def) return Promise.resolve({ success: false, error: 'That sign-in option is not available.' });
    var native = isNative();
    var wantsLink = !!(opts && opts.link) && !!(_session && _session.user && _session.user.is_anonymous);
    // iPhone and iPad: the system "Sign in with Apple" sheet signs an existing account in. (A guest upgrading in place
    // and the website keep the web sign-in, which can attach the login to the guest.)
    if (provider === 'apple' && !wantsLink && nativeAppleAvailable()) return nativeAppleSignIn();
    var options = { redirectTo: getRedirectUrl(), skipBrowserRedirect: native };
    if (def.scopes) options.scopes = def.scopes;
    var link = wantsLink;
    var request = link
      ? _client.auth.linkIdentity({ provider: provider, options: options })
      : _client.auth.signInWithOAuth({ provider: provider, options: options });
    return request.then(function (res) {
      if (res.error) return { success: false, error: providerError(res.error, def.label, link) };
      var url = res.data && res.data.url;
      if (!native) return { success: true, redirected: true, error: null }; // (the library is already taking the page to the provider)
      if (!url || !/^https:\/\//.test(url)) return { success: false, error: 'Could not start the ' + def.label + ' sign-in.' };
      return import('@capacitor/browser').then(function (mod) {
        return mod.Browser.open({ url: url });
      }).then(function () {
        return { success: true, redirected: true, error: null };
      }, function () {
        return { success: false, error: 'Could not open the ' + def.label + ' sign-in. Try the email option instead.' };
      });
    }).catch(function (e) {
      return { success: false, error: (e && e.message) || 'Could not start the sign-in.' };
    });
  },

  /**
   * Sign out, then continue as a fresh guest so the game keeps working.
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  signOut: function () {
    if (!_client) return Promise.resolve({ success: false, error: 'Not configured' });
    return _client.auth.signOut().then(function (res) {
      if (res.error) return { success: false, error: res.error.message };
      _session = null;
      setUser(null);
      return { success: true, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Email a password-reset link.
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  sendPasswordReset: function (email) {
    if (!_client) return Promise.resolve({ success: false, error: 'Not configured' });
    email = String(email || '').trim();
    if (!EMAIL_PATTERN.test(email)) return Promise.resolve({ success: false, error: 'Enter a valid email address.' });
    return _client.auth.resetPasswordForEmail(email, { redirectTo: getRedirectUrl() }).then(function (res) {
      if (res.error) return { success: false, error: friendlyAuthError(res.error) };
      return { success: true, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Set a new password for the signed-in account (also used after a reset link).
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  updatePassword: function (password) {
    if (!_client || !_userId) return Promise.resolve({ success: false, error: 'Not signed in' });
    if (String(password || '').length < MIN_PASSWORD) {
      return Promise.resolve({ success: false, error: 'Use at least ' + MIN_PASSWORD + ' characters.' });
    }
    return _client.auth.updateUser({ password: password }).then(function (res) {
      if (res.error) return { success: false, error: friendlyAuthError(res.error) };
      return { success: true, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Finish an email link (confirm, reset) that reopened the app through its
   * custom URL scheme, by turning its tokens into a session.
   * @param {string} url
   * @returns {Promise<{success: boolean, type: string, error: string|null}>}
   */
  handleAuthLink: function (url) {
    var link = parseAuthLink(url);
    if (!_client || !link) return Promise.resolve({ success: false, type: '', error: 'Not an account link' });
    var request = link.code
      ? _client.auth.exchangeCodeForSession(link.code)
      : _client.auth.setSession({ access_token: link.accessToken, refresh_token: link.refreshToken });
    return request.then(function (res) {
      if (res.error || !res.data || !res.data.session) {
        return { success: false, type: link.type, error: friendlyAuthError(res.error) };
      }
      _session = res.data.session;
      setUser(res.data.session.user.id);
      leaderboard.refreshMembership();
      // Browsers get this event from Supabase itself; a deep link has to announce it
      if (link.type === 'recovery') {
        setTimeout(function () {
          _authListeners.slice().forEach(function (fn) { try { fn('PASSWORD_RECOVERY', _session); } catch (e) { /* listener error */ } });
        }, 0);
      }
      return { success: true, type: link.type, error: null };
    }).catch(function (e) {
      return { success: false, type: link.type, error: e.message };
    });
  },

  /**
   * Is this a Language Dash member? (Signed in with a real login AND has created a Language Dash account.)
   * @returns {boolean}
   */
  isMember: function () {
    return isMemberNow();
  },

  /**
   * Ask the database whether this login already has a Language Dash account (my_membership).
   * A guest never has one and is not asked. Always resolves: { member, joinedAt, error }.
   * When the check itself fails, error is set and the previously held answer stands (see membershipUnknown).
   * @param {boolean} [force] ask again even if an answer is held
   */
  refreshMembership: function (force) {
    if (!_client || !_userId) return Promise.resolve({ member: false, joinedAt: null, error: null });
    if (isGuestUser(_session && _session.user)) { setMember(false, null, _userId); return Promise.resolve({ member: false, joinedAt: null, error: null }); }
    var uid = _userId;
    if (!force && _membershipFor === uid && _member !== null) return Promise.resolve({ member: _member === true, joinedAt: _joinedAt, error: _membershipError });
    if (_membershipPromise && _membershipPromise.uid === uid) return _membershipPromise.p;
    var p = Promise.resolve().then(function () { return _client.rpc('my_membership'); }).then(function (res) {
      if (uid !== _userId) return { member: false, joinedAt: null, error: null }; // (signed in as someone else meanwhile)
      if (res.error) {
        _membershipError = res.error.message || 'Could not check your Language Dash account.';
        return membershipUnknown(uid);
      }
      var d = res.data || {};
      _membershipError = null;
      setMember(d.member === true, d.joined_at || null, uid);
      return { member: d.member === true, joinedAt: d.joined_at || null, error: null };
    }).catch(function (e) {
      _membershipError = (e && e.message) || 'Could not check your Language Dash account.';
      return membershipUnknown(uid);
    }).then(function (out) { if (_membershipPromise && _membershipPromise.p === p) _membershipPromise = null; return out; });
    _membershipPromise = { uid: uid, p: p };
    return p;
  },

  /**
   * The deliberate step: create this login's Language Dash account (join_language_dash, safe to repeat).
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  joinLanguageDash: function () {
    if (!_client || !_userId) return Promise.resolve({ success: false, error: 'Not signed in' });
    if (isGuestUser(_session && _session.user)) return Promise.resolve({ success: false, error: 'Sign in with an email or a Google login first.' });
    var uid = _userId;
    return Promise.resolve().then(function () { return _client.rpc('join_language_dash'); }).then(function (res) {
      if (res.error) return { success: false, error: res.error.message || 'Could not create your Language Dash account.' };
      var d = res.data || {};
      if (d.member !== true) return { success: false, error: 'Could not create your Language Dash account.' };
      _membershipError = null;
      setMember(true, d.joined_at || null, uid);
      return { success: true, error: null };
    }).catch(function (e) {
      return { success: false, error: (e && e.message) || 'Could not create your Language Dash account.' };
    });
  },

  /**
   * Delete this login's Language Dash account and everything in it (delete_my_ld_data): profile, scores, friends, groups,
   * cloud save, Pro and items. The LOGIN stays (other apps may use it) and so does progress on this device. Cancel a
   * subscription that is still billing first (Manage subscription), otherwise it would keep charging an account that is gone.
   * @returns {Promise<{success: boolean, counts?: object, error: string|null}>}
   */
  deleteLanguageDashAccount: function () {
    if (!_client || !_userId) return Promise.resolve({ success: false, error: 'Not signed in' });
    var uid = _userId;
    var cancel = leaderboard.isGuest() ? Promise.resolve({}) : leaderboard.proFunction('cancel_subscription');
    return cancel.then(function (c) {
      if (c && c.error && !/not set up|not available|not found|unknown request|failed to send|could not reach|No web subscription/i.test(c.error)) return { error: { message: c.error } };
      return _client.rpc('delete_my_ld_data');
    }).then(function (res) {
      if (res.error) return { success: false, error: res.error.message };
      setMember(false, null, uid);
      return { success: true, counts: res.data || {}, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Remove this sign-in itself, from EVERY app that uses it (ld-remove-signin). It needs the typed confirmation. The server
   * deletes this app's data, cancels any subscription, revokes an Apple login and deletes the login. Then the player
   * continues as a fresh guest on this device.
   * @param {string} confirm must be exactly 'REMOVE MY SIGN-IN'
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  removeSignIn: function (confirm) {
    if (!_client || !_userId || leaderboard.isGuest()) return Promise.resolve({ success: false, error: 'Not signed in' });
    if (confirm !== REMOVE_SIGNIN_CONFIRM) return Promise.resolve({ success: false, error: 'Type ' + REMOVE_SIGNIN_CONFIRM + ' to confirm.' });
    return _client.functions.invoke('ld-remove-signin', { body: { confirm: confirm } }).then(function (res) {
      if (res.error) {
        var ctx = res.error.context;
        if (ctx && typeof ctx.json === 'function') return ctx.json().then(function (j) { return { error: (j && j.error) || res.error.message }; }, function () { return { error: res.error.message }; });
        return { error: res.error.message };
      }
      return res.data && res.data.ok ? {} : { error: (res.data && res.data.error) || 'Could not remove the sign-in.' };
    }).then(function (r) {
      if (r.error) return { success: false, error: r.error };
      return _client.auth.signOut().catch(function () { return null; }).then(function () {
        _session = null;
        setUser(null);
      }).then(function () { return { success: true, error: null }; });
    }).catch(function (e) {
      return { success: false, error: (e && e.message) || 'Could not remove the sign-in.' };
    });
  },

  /**
   * Listen for sign-in, sign-out, email confirmation and password-recovery
   * events. @param {function(string, object|null)} fn @returns {function} unsubscribe
   */
  onAuthEvent: function (fn) {
    _authListeners.push(fn);
    return function () { _authListeners = _authListeners.filter(function (f) { return f !== fn; }); };
  },

  /**
   * Read this account's cloud save.
   * @returns {Promise<{success: boolean, save: ({data: object, runCount: number, updatedAt: string}|null), error: string|null}>}
   */
  pullSave: function () {
    if (!_client || !isMemberNow()) return Promise.resolve({ success: false, save: null, error: 'Not signed in' });
    return _client.from('player_saves').select('data, run_count, updated_at').maybeSingle().then(function (res) {
      if (res.error) return { success: false, save: null, error: res.error.message };
      var row = res.data;
      return {
        success: true,
        save: row ? { data: row.data, runCount: row.run_count, updatedAt: row.updated_at } : null,
        error: null
      };
    }).catch(function (e) {
      return { success: false, save: null, error: e.message };
    });
  },

  /**
   * Save progress to the cloud. `base` is the updated_at this device last
   * synced; if another device saved since, nothing is written and
   * `conflict` is true.
   * @returns {Promise<{success: boolean, conflict?: boolean, updatedAt?: string, error: string|null}>}
   */
  pushSave: function (data, runCount, base) {
    if (!_client || !isMemberNow()) return Promise.resolve({ success: false, error: 'Not signed in' });
    return _client.rpc('push_save', { p_data: data, p_run_count: runCount || 0, p_base: base || null }).then(function (res) {
      if (res.error) return { success: false, error: res.error.message };
      if (!res.data) return { success: false, conflict: true, error: null };
      return { success: true, updatedAt: res.data, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Overwrite the cloud save (the player chose "keep this device").
   * @returns {Promise<{success: boolean, updatedAt?: string, error: string|null}>}
   */
  forceSave: function (data, runCount) {
    if (!_client || !isMemberNow()) return Promise.resolve({ success: false, error: 'Not signed in' });
    return _client.rpc('force_save', { p_data: data, p_run_count: runCount || 0 }).then(function (res) {
      if (res.error) return { success: false, error: res.error.message };
      return { success: true, updatedAt: res.data, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Put the richest save the account ever had back as the cloud save (it is kept server-side whenever a smaller save
   * replaces it). Resolves with updatedAt null when there is nothing kept.
   * @returns {Promise<{success: boolean, updatedAt?: string|null, error: string|null}>}
   */
  restoreBackupSave: function () {
    if (!_client || !isMemberNow()) return Promise.resolve({ success: false, error: 'Not signed in' });
    return _client.rpc('restore_backup_save').then(function (res) {
      if (res.error) return { success: false, error: res.error.message };
      return { success: true, updatedAt: res.data || null, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Describe the current account for the UI.
   * @returns {{configured: boolean, ready: boolean, authenticated: boolean, signedIn: boolean, member: boolean, membershipKnown: boolean, membershipError: string|null, joinedAt: string|null, anonymous: boolean, email: string, provider: string, pendingEmail: string, error: string|null}}
   */
  getStatus: function () {
    var user = _session && _session.user;
    return {
      configured: isConfigured(),
      ready: !!_client,
      authenticated: isMemberNow(),
      signedIn: !!_userId,
      member: isMemberNow(),
      membershipKnown: _member !== null && _membershipFor === _userId,
      membershipError: _membershipError,
      joinedAt: _joinedAt,
      anonymous: !!(user && user.is_anonymous),
      email: (user && user.email) || '',
      provider: providerOf(user),
      pendingEmail: (user && user.new_email) || '',
      error: _authError
    };
  },

  /**
   * Create or refresh the current player's public profile so they can be
   * found by search and receive friend requests before their first score.
   * @param {object} profile - { playerName, avatar, badges, visible }
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  ensureProfile: function (profile) {
    if (!_client || !isMemberNow()) return Promise.resolve({ success: false, error: 'Not authenticated' });
    profile = profile || {};
    return _client.rpc('upsert_player_profile', {
      p_user_id: _userId,
      p_player_name: String(profile.playerName || 'Anonymous').slice(0, 30),
      p_avatar: String(profile.avatar || 'avatar_intern'),
      p_badges: Array.isArray(profile.badges) ? profile.badges.slice(0, 6) : [],
      p_best_score: 0,
      p_best_streak: 0,
      p_visible: profile.visible !== false
    }).then(function (res) {
      if (res.error) return { success: false, error: res.error.message };
      return { success: true, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Get the current Supabase session (for auth state checks).
   * @returns {Promise<object|null>}
   */
  getSession: function () {
    if (!_client) return Promise.resolve(null);

    return _client.auth.getSession().then(function (result) {
      if (result.data && result.data.session) {
        _session = result.data.session;
        setUser(result.data.session.user ? result.data.session.user.id : null);
        return result.data.session;
      }
      return null;
    }).catch(function () {
      return null;
    });
  },

  /**
   * May this player use the backend? Signed in AND a Language Dash member (see isSignedIn for the plain sign-in).
   * @returns {boolean}
   */
  isAuthenticated: function () {
    return isMemberNow();
  },

  /** Signed in with any session (a guest, or a login that is not a Language Dash member yet). Backend features need isMember(). */
  isSignedIn: function () {
    return !!_userId;
  },

  /**
   * Get the authenticated user ID.
   * @returns {string|null}
   */
  getUserId: function () {
    return getUserId();
  },

  /** Is this a guest (no email yet)? Web Pro belongs to an account, so a guest is told to sign up to keep it. */
  isGuest: function () {
    return !!(_session && _session.user && (_session.user.is_anonymous || !_session.user.email));
  },

  /**
   * Ask the web-payments function (supabase/functions/ld-pro-checkout): 'prices', 'checkout' ({plan}) or 'portal'.
   * Always resolves: { plans } | { url } | { error }.
   */
  proFunction: function (action, extra) {
    if (!_client) return Promise.resolve({ error: 'Web payments are not available right now.' });
    return _client.functions.invoke('ld-pro-checkout', { body: Object.assign({ action: action }, extra || {}) }).then(function (res) {
      if (res.error) {
        var ctx = res.error.context;
        if (ctx && typeof ctx.json === 'function') return ctx.json().then(function (j) { return { error: (j && j.error) || res.error.message }; }, function () { return { error: res.error.message }; });
        return { error: res.error.message };
      }
      return res.data || {};
    }).catch(function (e) { return { error: (e && e.message) || 'Could not reach the payment service.' }; });
  },

  /**
   * Ask the server to check a phone-store purchase with Google Play / the App Store and attach it to this account.
   * Always resolves: { ok, valid, granted } | { error }.
   */
  iapVerify: function (platform, productId, token) {
    if (!_client || !isMemberNow()) return Promise.resolve({ error: 'Not signed in' });
    return _client.functions.invoke('ld-iap-verify', { body: { platform: platform, product_id: productId, token: token } }).then(function (res) {
      if (res.error) {
        var ctx = res.error.context;
        if (ctx && typeof ctx.json === 'function') return ctx.json().then(function (j) { return { error: (j && j.error) || res.error.message }; }, function () { return { error: res.error.message }; });
        return { error: res.error.message };
      }
      return res.data || {};
    }).catch(function (e) { return { error: (e && e.message) || 'Could not reach the purchase check.' }; });
  },

  /**
   * Submit a verified score from a completed run.
   * Architecture §27.3: Profile bests use maximum values (server-side GREATEST).
   * Architecture §27.6: Requires authentication.
   *
   * @param {object} summary - Canonical run summary
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  submitVerifiedScore: function (summary) {
    if (!_client || !isMemberNow()) {
      return Promise.resolve({ success: false, error: 'Not authenticated' });
    }
    if (!summary || !summary.runId) {
      return Promise.resolve({ success: false, error: 'Invalid summary' });
    }

    var totalAnswered = (summary.correct || 0) + (summary.wrong || 0);
    var accuracy = totalAnswered > 0 ? Math.round((summary.correct || 0) / totalAnswered * 100) : 0;

    var scoreRow = {
      user_id: _userId,
      player_name: String(summary.playerName || 'Anonymous').slice(0, 30),
      avatar: String(summary.avatar || 'avatar_intern'),
      score: Number(summary.score) || 0,
      accuracy: accuracy,
      best_streak: Number(summary.bestStreak) || 0,
      speed: Number(summary.userSpeed) || 1,
      mode: String(summary.mode || 'endless'),
      badges: Array.isArray(summary.badges) ? summary.badges.slice(0, 6) : [],
      run_id: String(summary.runId),
      season: getSeasonKey()
    };

    // Insert score (idempotent by run_id unique constraint)
    var scorePromise = _client
      .from('scores')
      .insert(scoreRow)
      .then(function (res) {
        // Duplicate run_id will cause a constraint violation — treat as success
        if (res.error && res.error.code === '23505') {
          return { data: null, error: null }; // Already submitted
        }
        return res;
      });

    // Upsert profile with GREATEST for bests (via server function)
    var profilePromise = _client.rpc('upsert_player_profile', {
      p_user_id: _userId,
      p_player_name: scoreRow.player_name,
      p_avatar: scoreRow.avatar,
      p_badges: scoreRow.badges,
      p_best_score: scoreRow.score,
      p_best_streak: scoreRow.best_streak,
      p_visible: true
    });

    return Promise.all([scorePromise, profilePromise]).then(function (results) {
      // Check both results for errors
      try {
        requireSuccess(results[0], 'Score insert');
      } catch (e) {
        // If it's a duplicate constraint, that's fine
        if (results[0].error && results[0].error.code !== '23505') {
          return { success: false, error: e.message };
        }
      }
      try {
        requireSuccess(results[1], 'Profile upsert');
      } catch (e) {
        // Profile upsert failure is non-fatal for the score
        console.warn('[Leaderboard] Profile upsert failed:', e.message);
      }
      return { success: true, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Get top scores for the leaderboard.
   * Uses the leaderboard_best view for one-best-per-user-mode-season.
   *
   * @param {object} [options]
   * @param {string} [options.mode] - Filter by mode
   * @param {string} [options.season] - Filter by season
   * @param {number} [options.limit] - Max results (default 50)
   * @param {string} [options.period] - 'week' (default) or 'all'
   * @returns {Promise<object[]>}
   */
  getTopScores: function (options) {
    if (!_client) return Promise.resolve([]);
    options = options || {};

    // period: 'week' (default, current season) or 'all' (all-time bests)
    var allTime = options.period === 'all';
    var query = _client
      .from(allTime ? 'leaderboard_alltime' : 'leaderboard_best')
      .select('*')
      .order('score', { ascending: false })
      .limit(options.limit || 50);

    if (options.mode) {
      query = query.eq('mode', options.mode);
    }
    if (!allTime) {
      query = query.eq('season', options.season || getSeasonKey());
    } else if (options.season) {
      query = query.eq('season', options.season);
    }

    return query.then(function (res) {
      try {
        return requireSuccess(res, 'getTopScores');
      } catch (e) {
        return [];
      }
    }).catch(function () {
      return [];
    });
  },

  /**
   * Get the current player's best score(s).
   *
   * @param {object} [options]
   * @param {string} [options.mode]
   * @returns {Promise<object|null>}
   */
  getPlayerBest: function (options) {
    if (!_client || !isMemberNow()) return Promise.resolve(null);
    options = options || {};

    var query = _client
      .from('leaderboard_best')
      .select('*')
      .eq('user_id', _userId)
      .order('score', { ascending: false })
      .limit(1);

    if (options.mode) {
      query = query.eq('mode', options.mode);
    }

    return query.then(function (res) {
      try {
        var data = requireSuccess(res, 'getPlayerBest');
        return (data && data.length > 0) ? data[0] : null;
      } catch (e) {
        return null;
      }
    }).catch(function () {
      return null;
    });
  },

  /**
   * Search for players by name.
   * Only returns visible profiles.
   *
   * @param {string} queryStr
   * @returns {Promise<object[]>}
   */
  searchPlayers: function (queryStr) {
    if (!_client || !queryStr || typeof queryStr !== 'string') return Promise.resolve([]);

    // % _ and backslash are wildcards in LIKE; a player typing one means the character itself
    var sanitized = queryStr.trim().slice(0, 50).replace(/[\\%_]/g, function (c) { return '\\' + c; });
    if (sanitized.replace(/\\/g, '').length === 0) return Promise.resolve([]);

    return _client
      .from('player_profiles')
      .select('user_id, player_name, avatar, best_score, best_streak, badges')
      .eq('visible', true)
      .ilike('player_name', '%' + sanitized + '%')
      .limit(20)
      .then(function (res) {
        try {
          return requireSuccess(res, 'searchPlayers');
        } catch (e) {
          return [];
        }
      }).catch(function () {
        return [];
      });
  },

  // ===== FRIENDS =====

  /**
   * Send a friend request to another user.
   *
   * @param {string} targetUserId
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  sendFriendRequest: function (targetUserId) {
    if (!_client || !isMemberNow()) {
      return Promise.resolve({ success: false, error: 'Not authenticated' });
    }
    if (_userId === targetUserId) {
      return Promise.resolve({ success: false, error: 'Cannot friend yourself' });
    }

    // A block in either direction stops the request. If the check itself fails, nothing is sent (it never fails open).
    var me = _userId;
    return _client
      .from('friend_blocks')
      .select('id')
      .or('and(blocker_id.eq.' + targetUserId + ',blocked_id.eq.' + me + '),and(blocker_id.eq.' + me + ',blocked_id.eq.' + targetUserId + ')')
      .limit(1)
      .then(function (blockRes) {
        if (blockRes && blockRes.error) return { success: false, error: 'Could not send the request just now. Please try again.' };
        if (blockRes && blockRes.data && blockRes.data.length > 0) {
          return { success: false, error: 'Unable to send request' };
        }

        return _client
          .from('friends')
          .insert({
            requester_id: me,
            addressee_id: targetUserId,
            status: 'pending'
          })
          .then(function (res) {
            if (!res.error) return { success: true, error: null };
            // The row exists already. If it is my own request that was declined, send it again; any other state is "already sent".
            if (res.error.code === '23505') {
              return _client.from('friends').update({ status: 'pending' })
                .eq('requester_id', me).eq('addressee_id', targetUserId).eq('status', 'declined').select('id')
                .then(function (r2) {
                  if (!r2.error && Array.isArray(r2.data) && r2.data.length > 0) return { success: true, error: null };
                  return { success: false, error: 'Request already sent' };
                });
            }
            if (isNotMemberError(res.error)) onNotMember();
            return { success: false, error: res.error.message || 'Could not send the request.' };
          });
      }).catch(function (e) {
        return { success: false, error: e.message };
      });
  },

  /**
   * Accept a friend request.
   * Only the addressee can accept.
   *
   * @param {number} requestId
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  acceptFriendRequest: function (requestId) {
    if (!_client || !isMemberNow()) {
      return Promise.resolve({ success: false, error: 'Not authenticated' });
    }

    return _client
      .from('friends')
      .update({ status: 'accepted' })
      .eq('id', requestId)
      .eq('addressee_id', _userId)
      .eq('status', 'pending')
      .select('id')
      .then(function (res) {
        try {
          var rows = requireSuccess(res, 'acceptFriendRequest');
          // nothing changed means the request is gone, or was already answered: say so instead of reporting success
          if (!Array.isArray(rows) || rows.length === 0) return { success: false, error: 'That request is no longer waiting.' };
          return { success: true, error: null };
        } catch (e) {
          return { success: false, error: e.message };
        }
      }).catch(function (e) {
        return { success: false, error: e.message };
      });
  },

  /**
   * Decline a friend request.
   * Only the addressee can decline.
   *
   * @param {number} requestId
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  declineFriendRequest: function (requestId) {
    if (!_client || !isMemberNow()) {
      return Promise.resolve({ success: false, error: 'Not authenticated' });
    }

    return _client
      .from('friends')
      .update({ status: 'declined' })
      .eq('id', requestId)
      .eq('addressee_id', _userId)
      .eq('status', 'pending')
      .select('id')
      .then(function (res) {
        try {
          var rows = requireSuccess(res, 'declineFriendRequest');
          // nothing changed means the request is gone, or was already answered: say so instead of reporting success
          if (!Array.isArray(rows) || rows.length === 0) return { success: false, error: 'That request is no longer waiting.' };
          return { success: true, error: null };
        } catch (e) {
          return { success: false, error: e.message };
        }
      }).catch(function (e) {
        return { success: false, error: e.message };
      });
  },

  /**
   * Remove a friend (unfriend). Either party can do this.
   *
   * @param {string} friendUserId
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  removeFriend: function (friendUserId, opts) {
    if (!_client || !isMemberNow()) {
      return Promise.resolve({ success: false, error: 'Not authenticated' });
    }
    // Normally only an accepted friendship is removed; a block (opts.all) also clears pending and declined requests, so nothing
    // is left in either direction
    var everything = !!(opts && opts.all);
    function del(requester, addressee) {
      var q = _client.from('friends').delete().eq('requester_id', requester).eq('addressee_id', addressee);
      if (!everything) q = q.eq('status', 'accepted');
      return q.select('id');
    }
    // Delete both directions (only one will exist, but this is safe), and look at what the database said
    return Promise.all([del(_userId, friendUserId), del(friendUserId, _userId)]).then(function (results) {
      var removed = 0;
      for (var i = 0; i < results.length; i++) {
        var res = results[i];
        if (res && res.error) return { success: false, error: res.error.message || 'Could not remove the friend.' };
        removed += Array.isArray(res && res.data) ? res.data.length : 0;
      }
      return { success: true, error: null, removed: removed };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Block a user. Removes existing friendship and prevents future requests.
   *
   * @param {string} targetUserId
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  blockUser: function (targetUserId) {
    if (!_client || !isMemberNow()) {
      return Promise.resolve({ success: false, error: 'Not authenticated' });
    }
    if (_userId === targetUserId) {
      return Promise.resolve({ success: false, error: 'Cannot block yourself' });
    }

    // Remove existing friendship first
    var removeFriend = leaderboard.removeFriend(targetUserId, { all: true });

    return removeFriend.then(function (removed) {
      if (removed && removed.success === false) return { success: false, error: removed.error || 'Could not block this player.' };
      return _client
        .from('friend_blocks')
        .insert({
          blocker_id: _userId,
          blocked_id: targetUserId
        })
        .then(function (res) {
          try {
            requireSuccess(res, 'blockUser');
            return { success: true, error: null };
          } catch (e) {
            // Duplicate block is fine
            if (res.error && res.error.code === '23505') {
              return { success: true, error: null };
            }
            return { success: false, error: e.message };
          }
        });
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  /**
   * Report a user for abuse.
   *
   * @param {string} targetUserId
   * @param {string} reason
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  reportUser: function (targetUserId, reason) {
    if (!_client || !isMemberNow()) {
      return Promise.resolve({ success: false, error: 'Not authenticated' });
    }
    if (!reason || typeof reason !== 'string' || reason.trim().length === 0) {
      return Promise.resolve({ success: false, error: 'Reason required' });
    }

    return _client
      .from('user_reports')
      .insert({
        reporter_id: _userId,
        reported_id: targetUserId,
        reason: reason.trim().slice(0, 500)
      })
      .then(function (res) {
        try {
          requireSuccess(res, 'reportUser');
          return { success: true, error: null };
        } catch (e) {
          return { success: false, error: e.message };
        }
      }).catch(function (e) {
        return { success: false, error: e.message };
      });
  },

  /**
   * Send a card-quality report to the server so it can be reviewed.
   * @param {string} cardId
   * @param {string} reason
   * @param {string} [details]
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  reportCard: function (cardId, reason, details) {
    if (!_client || !isMemberNow()) return Promise.resolve({ success: false, error: 'Not authenticated' });
    if (!cardId || !reason) return Promise.resolve({ success: false, error: 'Missing fields' });
    return _client.from('card_reports').insert({
      reporter_id: _userId,
      card_id: String(cardId).slice(0, 64),
      reason: String(reason).slice(0, 100),
      details: String(details || '').slice(0, 1000)
    }).then(function (res) {
      if (res.error) return { success: false, error: res.error.message };
      return { success: true, error: null };
    }).catch(function (e) {
      return { success: false, error: e.message };
    });
  },

  // ===== STUDY GROUPS =====

  /** Wrap an RPC call into {success, data, error}. */
  _rpc: function (name, args) {
    if (!_client || !isMemberNow()) return Promise.resolve({ success: false, data: null, error: 'Not signed in' });
    return _client.rpc(name, args || {}).then(function (res) {
      if (res.error) return { success: false, data: null, error: res.error.message };
      return { success: true, data: res.data, error: null };
    }).catch(function (e) {
      return { success: false, data: null, error: e.message };
    });
  },

  createGroup: function (name) {
    return leaderboard._rpc('create_group', { p_name: String(name || '').slice(0, 40) });
  },

  joinGroup: function (code) {
    return leaderboard._rpc('join_group', { p_code: String(code || '').slice(0, 12) });
  },

  leaveGroup: function (groupId) {
    return leaderboard._rpc('leave_group', { p_group_id: groupId });
  },

  getMyGroups: function () {
    return leaderboard._rpc('my_groups').then(function (r) { return r.success ? (r.data || []) : []; });
  },

  getGroupScores: function (groupId, options) {
    options = options || {};
    return leaderboard._rpc('group_leaderboard', {
      p_group_id: groupId,
      p_mode: options.mode || 'endless',
      p_period: options.period === 'all' ? 'all' : 'week'
    }).then(function (r) { return r.success ? (r.data || []) : []; });
  },

  // ===== SHARED DECKS =====

  /**
   * Publish custom cards and get a share code back.
   * @param {string} name
   * @param {object[]} cards
   */
  publishDeck: function (name, cards) {
    return leaderboard._rpc('publish_deck', { p_name: String(name || 'My deck').slice(0, 60), p_cards: cards });
  },

  /** Fetch a shared deck by code. Resolves to {success, deck: {name, cards}}. */
  fetchDeck: function (code) {
    return leaderboard._rpc('get_shared_deck', { p_code: String(code || '').slice(0, 12) }).then(function (r) {
      if (!r.success) return { success: false, error: r.error, deck: null };
      var row = Array.isArray(r.data) ? r.data[0] : r.data;
      if (!row) return { success: false, error: 'No deck with that code', deck: null };
      return { success: true, error: null, deck: { name: row.name, cards: row.cards } };
    });
  },

  // ===== LANGUAGE DASH PRO (database/pro.sql) =====

  /** Do I have Pro from the server (web payment, a code, a school seat)? Resolves to {active, until, plan, source, trial}. */
  getMyPro: function () {
    return leaderboard._rpc('get_my_pro', {}).then(function (r) {
      var d = r.success ? r.data : null;
      // an answer that did not come (a network or server hiccup) is NOT "no Pro": the caller must keep what it had
      return d && typeof d === 'object' && !Array.isArray(d) ? d : { error: true };
    });
  },

  /** Start the free 7-day trial every signed-in (not guest) account gets once. Resolves {ok, until, days} or {ok: false, error}. */
  startProTrial: function () {
    return leaderboard._rpc('start_my_trial', {}).then(function (r) {
      if (!r.success) return { ok: false, error: r.error || 'Could not start the trial.' };
      var d = r.data;
      return d && typeof d === 'object' && !Array.isArray(d) ? d : { ok: false, error: 'Could not start the trial.' };
    });
  },

  /** Redeem a promo or seat code. Resolves to {ok, until, days} or {ok: false, error}. */
  redeemProCode: function (code) {
    return leaderboard._rpc('redeem_pro_code', { p_code: String(code || '').slice(0, 40) }).then(function (r) {
      if (!r.success) return { ok: false, error: r.error || 'Could not check that code.' };
      var d = r.data;
      return d && typeof d === 'object' && !Array.isArray(d) ? d : { ok: false, error: 'Could not check that code.' };
    });
  },

  /** My referral code and how it is doing (database/referral.sql). Resolves to {ok, code, joined, earned_days} or {ok: false, error}. */
  myReferral: function () {
    return leaderboard._rpc('my_referral', {}).then(function (r) {
      if (!r.success) return { ok: false, error: r.error || 'Could not load your referral code.' };
      var d = r.data;
      return d && typeof d === 'object' && !Array.isArray(d) ? d : { ok: false, error: 'Could not load your referral code.' };
    });
  },

  /** Claim a friend's referral code: both sides get 30 days of Pro. Resolves to {ok, days, until} or {ok: false, error}. */
  claimReferral: function (code) {
    return leaderboard._rpc('claim_referral', { p_code: String(code || '').slice(0, 40) }).then(function (r) {
      if (!r.success) return { ok: false, error: r.error || 'Could not claim that code.' };
      var d = r.data;
      return d && typeof d === 'object' && !Array.isArray(d) ? d : { ok: false, error: 'Could not claim that code.' };
    });
  },

  // ===== TOURNAMENT STANDING =====

  /** The player's rank among everyone who scored this season, or null. */
  getSeasonStanding: function (mode, season) {
    return leaderboard._rpc('season_standing', { p_mode: mode, p_season: season || getSeasonKey() }).then(function (r) {
      var row = r.success && Array.isArray(r.data) ? r.data[0] : null;
      return row ? { rank: Number(row.rank), total: Number(row.total) } : null;
    });
  },

  // ===== ACTIVITY FEED =====

  /**
   * Post an activity event. `visibility` is 'friends' (the default) or 'private' (only the poster sees it).
   * @param {'new_best'|'streak'|'tournament'|'exam'|'group_join'|'run'|'milestone'|'streak_days'} kind
   * @param {object} payload small JSON object (include the display name)
   * @param {'friends'|'private'} [visibility]
   */
  postActivity: function (kind, payload, visibility) {
    if (!_client || !isMemberNow()) return Promise.resolve({ success: false, error: 'Not signed in' });
    var row = { user_id: _userId, kind: kind, payload: payload || {}, visibility: visibility === 'private' ? 'private' : 'friends' };
    function send(r) {
      return _client.from('activity_events').insert(r).then(function (res) { return res.error ? { success: false, error: res.error.message } : { success: true, error: null }; });
    }
    return send(row).then(function (out) {
      // A database set up before visibility existed has no such column: never share a private run there
      if (!out.success && /visibility/i.test(out.error || '')) {
        return row.visibility === 'private' ? out : send({ user_id: _userId, kind: kind, payload: payload || {} });
      }
      return out;
    }).catch(function (e) { return { success: false, error: e.message }; });
  },

  /**
   * The feed: the player's posts and their friends' (what a friend kept private is never included), newest first,
   * each with {kudos_count, i_gave, kudos_by}. scope: 'all' | 'friends' | 'mine'.
   */
  getFeed: function (opts) {
    if (!_client || !isMemberNow()) return Promise.resolve([]);
    opts = opts || {};
    return _client.rpc('get_feed', { p_limit: opts.limit || 40, p_before: opts.before || null, p_scope: opts.scope || 'all' })
      .then(function (res) {
        if (!res.error) return res.data || [];
        // Only an older database that has no get_feed falls back to reading the table (no kudos there); any other error shows no feed
        // rather than reading around the function that applies the privacy rules
        var missing = res.error.code === 'PGRST202' || res.error.code === '42883' || /could not find the function|does not exist/i.test(res.error.message || '');
        if (!missing) return [];
        var since = new Date(Date.now() - 14 * 86400000).toISOString();
        return _client.from('activity_events')
          .select('id, user_id, kind, payload, created_at')
          .gt('created_at', since)
          .order('created_at', { ascending: false })
          .limit(40)
          .then(function (r2) { try { return requireSuccess(r2, 'getFeed') || []; } catch (e) { return []; } });
      }).catch(function () { return []; });
  },

  /** Give (or change) kudos on a friend's post. emoji: 'kudos' | 'fire' | 'brain' | 'clap'. */
  giveKudos: function (eventId, emoji) {
    return leaderboard._rpc('give_kudos', { p_event: eventId, p_emoji: emoji || 'kudos' });
  },

  removeKudos: function (eventId) {
    return leaderboard._rpc('remove_kudos', { p_event: eventId });
  },

  /** Change who can see one of the player's own posts: 'friends' or 'private'. */
  setActivityVisibility: function (eventId, visibility) {
    return leaderboard._rpc('set_activity_visibility', { p_event: eventId, p_visibility: visibility === 'private' ? 'private' : 'friends' });
  },

  /** Delete one of the player's own posts. */
  deleteActivity: function (eventId) {
    if (!_client || !isMemberNow()) return Promise.resolve({ success: false, error: 'Not signed in' });
    return _client.from('activity_events').delete().eq('id', eventId).eq('user_id', _userId)
      .then(function (res) { return res.error ? { success: false, error: res.error.message } : { success: true, error: null }; })
      .catch(function (e) { return { success: false, error: e.message }; });
  },

  /** Kudos friends gave the player recently: [{event_id, kind, giver_name, emoji, created_at}]. */
  getRecentKudos: function () {
    return leaderboard._rpc('my_recent_kudos').then(function (r) { return r.success ? (r.data || []) : []; });
  },

  // ===== DIAGNOSTICS (opt-in) =====

  /** Send one anonymous crash or slow-frame report (only ever called when the player switched reports on). */
  reportDiagnostic: function (report) {
    return leaderboard._rpc('report_diagnostic', {
      p_kind: report.kind === 'perf' ? 'perf' : 'error',
      p_message: String(report.message || '').slice(0, 300),
      p_system: report.system ? String(report.system).slice(0, 40) : null,
      p_operation: report.operation ? String(report.operation).slice(0, 40) : null,
      p_version: report.version ? String(report.version).slice(0, 20) : null,
      p_tier: report.tier || null
    });
  },

  /** Send a player's feedback to the owner's inbox. mood: 'unhappy' | 'idea' | 'bug'. */
  submitFeedback: function (feedback) {
    return leaderboard._rpc('submit_feedback', {
      p_mood: ['unhappy', 'idea', 'bug'].indexOf(feedback.mood) >= 0 ? feedback.mood : 'unhappy',
      p_message: String(feedback.message || '').slice(0, 1000),
      p_contact: feedback.contact ? String(feedback.contact).slice(0, 120) : null,
      p_version: feedback.version ? String(feedback.version).slice(0, 20) : null,
      p_platform: feedback.platform || null
    });
  },

  // ===== DISCOVERY (study buddies and public groups; hidden until FEATURES.discovery) =====

  getBuddyListing: function () {
    return leaderboard._rpc('my_buddy_listing').then(function (r) {
      var row = r.success ? (Array.isArray(r.data) ? r.data[0] : r.data) : null;
      return row && row.user_id ? row : null;
    });
  },

  /** listing: {exam, examDate, subjects, pace, utcOffset, discoverable} */
  setBuddyListing: function (listing) {
    return leaderboard._rpc('set_buddy_listing', {
      p_exam: String(listing.exam || 'Other').slice(0, 30),
      p_exam_date: listing.examDate || null,
      p_subjects: (listing.subjects || []).slice(0, 8).map(function (s) { return String(s).slice(0, 40); }),
      p_pace: ['relaxed', 'steady', 'intense'].indexOf(listing.pace) >= 0 ? listing.pace : 'steady',
      p_utc_offset: typeof listing.utcOffset === 'number' ? Math.max(-12, Math.min(14, Math.round(listing.utcOffset))) : null,
      p_discoverable: !!listing.discoverable
    });
  },

  removeBuddyListing: function () { return leaderboard._rpc('remove_buddy_listing'); },

  findBuddies: function () {
    return leaderboard._rpc('find_buddies', { p_limit: 20 });
  },

  discoverGroups: function (query, exam) {
    return leaderboard._rpc('discover_groups', { p_query: String(query || '').slice(0, 40), p_exam: exam || null, p_limit: 20 })
      .then(function (r) { return r.success ? (r.data || []) : []; });
  },

  /** @returns {Promise<{success: boolean, data?: ('joined'|'requested'), error?: string}>} */
  joinPublicGroup: function (groupId) { return leaderboard._rpc('join_public_group', { p_group_id: groupId }); },
  cancelGroupRequest: function (groupId) { return leaderboard._rpc('cancel_group_request', { p_group_id: groupId }); },
  getGroupRequests: function (groupId) {
    return leaderboard._rpc('group_requests', { p_group_id: groupId }).then(function (r) { return r.success ? (r.data || []) : []; });
  },
  resolveGroupRequest: function (groupId, userId, accept) {
    return leaderboard._rpc('resolve_group_request', { p_group_id: groupId, p_user: userId, p_accept: !!accept });
  },
  setGroupDiscovery: function (groupId, isPublic, exam, joinMode) {
    return leaderboard._rpc('set_group_discovery', { p_group_id: groupId, p_public: !!isPublic, p_exam: exam || '', p_join_mode: joinMode === 'request' ? 'request' : 'open' });
  },
  /** kind: 'buddy' | 'group'; reason: 'spam' | 'harassment' | 'inappropriate_name' | 'other' */
  reportContent: function (kind, targetId, reason) {
    return leaderboard._rpc('report_content', { p_kind: kind, p_target: String(targetId), p_reason: reason });
  },

  // ===== GROUP WEEKLY GOALS =====

  /** Report cards studied this week (server keeps the max). */
  reportStudy: function (cards) {
    return leaderboard._rpc('report_study', { p_season: getSeasonKey(), p_cards: Math.max(0, Math.floor(cards || 0)) });
  },

  setGroupGoal: function (groupId, goal) {
    return leaderboard._rpc('set_group_goal', { p_group_id: groupId, p_goal: Math.floor(goal) });
  },

  /** One row per member: {goal, user_id, player_name, cards}. */
  getGroupGoal: function (groupId) {
    return leaderboard._rpc('group_goal_status', { p_group_id: groupId, p_season: getSeasonKey() })
      .then(function (r) { return r.success ? (r.data || []) : []; });
  },

  /** Current weekly season key. */
  getSeasonKey: getSeasonKey,

  /**
   * Get all accepted friends with their profiles.
   *
   * @returns {Promise<object[]>}
   */
  getFriends: function () {
    if (!_client || !isMemberNow()) return Promise.resolve([]);

    // Get friend rows where current user is either party and status is accepted
    var q1 = _client
      .from('friends')
      .select('requester_id, addressee_id')
      .eq('requester_id', _userId)
      .eq('status', 'accepted');

    var q2 = _client
      .from('friends')
      .select('requester_id, addressee_id')
      .eq('addressee_id', _userId)
      .eq('status', 'accepted');

    return Promise.all([q1, q2]).then(function (results) {
      var friendIds = [];
      var rows1, rows2;

      try { rows1 = requireSuccess(results[0], 'getFriends q1'); } catch (e) { rows1 = []; }
      try { rows2 = requireSuccess(results[1], 'getFriends q2'); } catch (e) { rows2 = []; }

      for (var i = 0; i < rows1.length; i++) {
        friendIds.push(rows1[i].addressee_id);
      }
      for (var j = 0; j < rows2.length; j++) {
        friendIds.push(rows2[j].requester_id);
      }

      if (friendIds.length === 0) return [];

      // Deduplicate
      var unique = [];
      var seen = {};
      for (var k = 0; k < friendIds.length; k++) {
        if (!seen[friendIds[k]]) {
          seen[friendIds[k]] = true;
          unique.push(friendIds[k]);
        }
      }

      // Fetch profiles
      return _client
        .from('player_profiles')
        .select('user_id, player_name, avatar, best_score, best_streak, badges')
        .in('user_id', unique)
        .then(function (profileRes) {
          try {
            return requireSuccess(profileRes, 'getFriends profiles');
          } catch (e) {
            return [];
          }
        });
    }).catch(function () {
      return [];
    });
  },

  /**
   * Get pending friend requests addressed to the current user.
   *
   * @returns {Promise<object[]>}
   */
  getPendingRequests: function () {
    if (!_client || !isMemberNow()) return Promise.resolve([]);

    return _client
      .from('friends')
      .select('id, requester_id, created_at')
      .eq('addressee_id', _userId)
      .eq('status', 'pending')
      .order('created_at', { ascending: false })
      .then(function (res) {
        try {
          var rows = requireSuccess(res, 'getPendingRequests');

          if (!rows || rows.length === 0) return [];

          // Fetch requester profiles
          var requesterIds = rows.map(function (r) { return r.requester_id; });

          return _client
            .from('player_profiles')
            .select('user_id, player_name, avatar')
            .in('user_id', requesterIds)
            .then(function (profileRes) {
              var profiles;
              try { profiles = requireSuccess(profileRes, 'getPendingRequests profiles'); } catch (e) { profiles = []; }

              var profileMap = {};
              for (var p = 0; p < profiles.length; p++) {
                profileMap[profiles[p].user_id] = profiles[p];
              }

              return rows.map(function (r) {
                var profile = profileMap[r.requester_id] || {};
                return {
                  id: r.id,
                  requester_id: r.requester_id,
                  player_name: profile.player_name || 'Unknown',
                  avatar: profile.avatar || 'avatar_intern',
                  created_at: r.created_at
                };
              });
            });
        } catch (e) {
          return [];
        }
      }).catch(function () {
        return [];
      });
  },

  /**
   * Get friend leaderboard scores.
   *
   * @param {object} [options]
   * @param {string} [options.mode]
   * @param {number} [options.limit]
   * @param {string} [options.season] a season key (default: the current season)
   * @returns {Promise<object[]>}
   */
  getFriendScores: function (options) {
    if (!_client || !isMemberNow()) return Promise.resolve([]);
    options = options || {};

    return leaderboard.getFriends().then(function (friends) {
      if (friends.length === 0) return [];

      var friendIds = friends.map(function (f) { return f.user_id; });
      // Include current player in friend leaderboard
      if (friendIds.indexOf(_userId) < 0) {
        friendIds.push(_userId);
      }

      var query = _client
        .from('leaderboard_best')
        .select('*')
        .in('user_id', friendIds)
        .order('score', { ascending: false })
        .limit(options.limit || 50);

      if (options.mode) {
        query = query.eq('mode', options.mode);
      }
      // one best per friend per season: this week's unless another season is named (mixing seasons showed old scores)
      query = query.eq('season', options.season || getSeasonKey());

      return query.then(function (res) {
        try {
          return requireSuccess(res, 'getFriendScores');
        } catch (e) {
          return [];
        }
      });
    }).catch(function () {
      return [];
    });
  },

  // ===== INVITES =====

  /**
   * Send a match invite to a friend.
   * Architecture §27.5: Invites are not deleted on read.
   *
   * @param {object} options
   * @param {string} options.toUserId
   * @param {string} options.roomCode
   * @param {string} [options.matchId]
   * @param {string} [options.mode]
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  sendInvite: function (options) {
    if (!_client || !isMemberNow()) {
      return Promise.resolve({ success: false, error: 'Not authenticated' });
    }
    if (!options || !options.toUserId || !options.roomCode) {
      return Promise.resolve({ success: false, error: 'Missing required fields' });
    }

    return _client
      .from('match_invites')
      .insert({
        from_user: _userId,
        to_user: options.toUserId,
        room_code: String(options.roomCode).slice(0, 10),
        match_id: options.matchId || null,
        mode: options.mode || 'mp_highscore',
        status: 'pending'
      })
      .then(function (res) {
        try {
          requireSuccess(res, 'sendInvite');
          return { success: true, error: null };
        } catch (e) {
          return { success: false, error: e.message };
        }
      }).catch(function (e) {
        return { success: false, error: e.message };
      });
  },

  /**
   * Get pending invites for the current user.
   * Does NOT delete invites on read (Architecture §27.5).
   *
   * @returns {Promise<object[]>}
   */
  getInvites: function () {
    if (!_client || !isMemberNow()) return Promise.resolve([]);

    return _client
      .from('match_invites')
      .select('id, from_user, room_code, match_id, mode, status, created_at, expires_at')
      .eq('to_user', _userId)
      .eq('status', 'pending')
      .gt('expires_at', new Date().toISOString())
      .order('created_at', { ascending: false })
      .limit(20)
      .then(function (res) {
        try {
          return requireSuccess(res, 'getInvites');
        } catch (e) {
          return [];
        }
      }).catch(function () {
        return [];
      });
  },

  /**
   * Accept a match invite.
   *
   * @param {number} inviteId
   * @returns {Promise<{success: boolean, invite: object|null, error: string|null}>}
   */
  acceptInvite: function (inviteId) {
    if (!_client || !isMemberNow()) {
      return Promise.resolve({ success: false, invite: null, error: 'Not authenticated' });
    }

    return _client
      .from('match_invites')
      .update({ status: 'accepted' })
      .eq('id', inviteId)
      .eq('to_user', _userId)
      .eq('status', 'pending')
      .select()
      .then(function (res) {
        try {
          var data = requireSuccess(res, 'acceptInvite');
          var invite = (data && data.length > 0) ? data[0] : null;
          return { success: !!invite, invite: invite, error: invite ? null : 'Invite not found or expired' };
        } catch (e) {
          return { success: false, invite: null, error: e.message };
        }
      }).catch(function (e) {
        return { success: false, invite: null, error: e.message };
      });
  },

  /**
   * Decline a match invite.
   *
   * @param {number} inviteId
   * @returns {Promise<{success: boolean, error: string|null}>}
   */
  declineInvite: function (inviteId) {
    if (!_client || !isMemberNow()) {
      return Promise.resolve({ success: false, error: 'Not authenticated' });
    }

    return _client
      .from('match_invites')
      .update({ status: 'declined' })
      .eq('id', inviteId)
      .eq('to_user', _userId)
      .eq('status', 'pending')
      .then(function (res) {
        try {
          requireSuccess(res, 'declineInvite');
          return { success: true, error: null };
        } catch (e) {
          return { success: false, error: e.message };
        }
      }).catch(function (e) {
        return { success: false, error: e.message };
      });
  },

  /**
   * Subscribe to real-time invite notifications.
   * Architecture §27.5: Invites are not deleted on read.
   *
   * @param {function} callback - Called with new invite payload
   * @returns {object|null} Subscription channel (for manual unsubscribe)
   */
  subscribeToInvites: function (callback) {
    if (!_client || !isMemberNow()) return null;

    try {
      var channel = _client
        .channel('invites-' + _userId)
        .on('postgres_changes', {
          event: 'INSERT',
          schema: DB_SCHEMA,
          table: 'match_invites',
          filter: 'to_user=eq.' + _userId
        }, function (payload) {
          if (callback && payload.new) {
            callback(payload.new);
          }
        })
        .subscribe();

      _subscriptions.push(channel);
      return channel;
    } catch (e) {
      console.warn('[Leaderboard] subscribeToInvites failed:', e.message);
      return null;
    }
  },

  // ===== UTILITY =====

  /**
   * Get the Supabase client (for advanced use by other agents).
   * @returns {object|null}
   */
  getClient: function () {
    return _client;
  },

  /**
   * Get mode display label.
   * @param {string} mode
   * @returns {string}
   */
  getModeLabel: getModeLabel,

  /**
   * Check if leaderboard is configured and ready.
   * @returns {boolean}
   */
  isReady: function () {
    return isConfigured() && !!_client;
  },

  /**
   * Dispose all subscriptions and clean up.
   * Architecture: Clean up subscriptions.
   */
  dispose: function () {
    _disposed = true;

    for (var i = 0; i < _subscriptions.length; i++) {
      try {
        var sub = _subscriptions[i];
        if (sub && typeof sub.unsubscribe === 'function') {
          sub.unsubscribe();
        }
      } catch (e) {
        // Best-effort cleanup: subscription may already be closed.
      }
    }
    _subscriptions = [];

    _session = null;
    setUser(null);
    // Do not null _client — Supabase client may be shared
  }
};

// ===== EXPORTS =====

export { leaderboard };
