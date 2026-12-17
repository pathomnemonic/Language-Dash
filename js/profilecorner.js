/**
 * profilecorner.js — the profile button in the top right of Home, and the account section of the Profile tab.
 *
 * The button is only a shortcut to the Profile tab (the right-hand tab), so nothing is duplicated. The
 * account section there is where a player creates an account (email and password), signs in, resets a
 * password, signs out or deletes their account. It works even when the leaderboard's guest sign-in failed,
 * because creating or signing in to an account does not need a guest session first.
 *
 * Priority 3 addition (D3): a subtle sync indicator line beneath the profile corner button on the home
 * and study screens, driven by cloudSync.getStatus(). No popups, no nags.
 */

import { clearElement } from './dom.js';
import { renderAccountPanel } from './accountui.js';
import { iconFor, fillProfilePicture, parseHeroPicture } from './profileicons.js';

/** Short text for the button: the account's name, or an invitation to sign in. */
export function cornerLabel(status, profileName) {
  if (status && status.email && !status.anonymous) {
    var base = profileName || status.email.split('@')[0];
    return base.length > 12 ? base.slice(0, 11) + '…' : base;
  }
  return 'Sign in';
}

/** One character for the round avatar. */
export function cornerInitial(status, profileName, picture) {
  if (typeof picture === 'string' && (picture.indexOf('icon:') === 0 || parseHeroPicture(picture))) return iconFor(picture);
  if (status && status.email && !status.anonymous) {
    return ((profileName || status.email).charAt(0) || '?').toUpperCase();
  }
  return '👤';
}

/**
 * Fill the account section of the Profile tab.
 * @param {HTMLElement} container
 * @param {object} deps  getLeaderboard, getCloudSync, toast, rerender
 */
export function renderAccountSection(container, deps) {
  if (!container) return;
  clearElement(container);
  var lb = deps.getLeaderboard();
  if (!lb) {
    var loading = document.createElement('div');
    loading.className = 'mp-status';
    loading.textContent = 'Loading…';
    container.appendChild(loading);
    return;
  }
  renderAccountPanel(container, { leaderboard: lb, cloudSync: deps.getCloudSync(), toast: deps.toast, rerender: deps.rerender });
}

// ==================== D3: sync indicator text ====================

/**
 * Build the one-line sync state text for the profile corner indicator.
 * @param {object|null} syncStatus  from cloudSync.getStatus()
 * @returns {string} text to show, or '' for guests / no sync
 */
export function syncIndicatorText(syncStatus) {
  if (!syncStatus || !syncStatus.enabled) return '';
  if (syncStatus.state === 'syncing') return '☁ Saving…';
  if (syncStatus.state === 'error') return '⚠ Could not sync';
  // idle or off with enabled — show saved, with pending count if any
  var pending = (syncStatus.pendingReviews || 0) + (syncStatus.pendingQuests || 0);
  if (pending > 0) return '☁ ' + pending + ' waiting';
  if (syncStatus.state === 'idle') return '☁ Saved';
  return '';
}

/**
 * Colour for the sync indicator line.
 * @param {object|null} syncStatus
 * @returns {string} CSS colour value
 */
export function syncIndicatorColor(syncStatus) {
  if (!syncStatus) return '';
  if (syncStatus.state === 'error') return 'var(--accent-red, #e74c3c)';
  return 'var(--text-muted, rgba(255,255,255,0.45))';
}

/**
 * The corner button: shows who you are, and takes you to the Profile tab.
 * D3: also creates and maintains a subtle sync indicator line.
 * @param {object} deps
 * @param {function(): (object|null)} deps.getLeaderboard  the leaderboard service, once loaded
 * @param {object} deps.storage
 * @param {function(): void} deps.openProfileScreen
 * @param {function(): void} deps.onAuthChange  called when the account changes (so an open Profile can redraw)
 * @param {function(): (object|null)} [deps.getCloudSync]  the CloudSync instance, once loaded
 */
export function mountProfileCorner(deps) {
  var button = document.getElementById('profileCornerBtn');
  if (!button) return { refresh: function () {}, onLeaderboardReady: function () {} };

  // D3: create the sync indicator element beneath the button
  var syncLine = document.getElementById('profileCornerSync');
  if (!syncLine) {
    syncLine = document.createElement('div');
    syncLine.id = 'profileCornerSync';
    syncLine.style.cssText = 'font-size:0.65em;opacity:0.7;text-align:right;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:120px;pointer-events:none;margin-top:1px;min-height:1em;';
    // Insert right after the button
    if (button.parentNode) {
      button.parentNode.insertBefore(syncLine, button.nextSibling);
    }
  }

  function refreshSync() {
    if (!syncLine) return;
    var cs = deps.getCloudSync ? deps.getCloudSync() : null;
    var st = cs ? cs.getStatus() : null;
    var text = syncIndicatorText(st);
    syncLine.textContent = text;
    syncLine.style.color = syncIndicatorColor(st);
    syncLine.style.display = text ? '' : 'none';
  }

  function refresh() {
    var lb = deps.getLeaderboard();
    var st = lb ? lb.getStatus() : null;
    var name = deps.storage.get('profileName') || '';
    var label = document.getElementById('profileCornerLabel');
    var avatar = document.getElementById('profileCornerAvatar');
    if (label) label.textContent = cornerLabel(st, name);
    var picture = deps.storage.get('profilePicture');
    if (avatar && parseHeroPicture(picture)) fillProfilePicture(avatar, picture);
    else if (avatar) { avatar.classList.remove('has-portrait'); avatar.textContent = cornerInitial(st, name, picture); }
    button.classList.toggle('signed-in', !!(st && st.email && !st.anonymous));
    refreshSync();
  }

  button.addEventListener('click', function () { deps.openProfileScreen(); });
  document.addEventListener('ld:profile-changed', refresh);

  // D3: periodically refresh the sync indicator (every 5s) so it stays current
  var _syncInterval = setInterval(refreshSync, 5000); // kept alive intentionally for the lifetime of the app

  var subscribed = false;
  function watchAuth() {
    var lb = deps.getLeaderboard();
    if (!lb) return;
    if (!subscribed && lb.onAuthEvent) {
      subscribed = true;
      lb.onAuthEvent(function () { refresh(); deps.onAuthChange(); });
    }
    refresh();
    deps.onAuthChange();
  }

  refresh();
  return { refresh: refresh, onLeaderboardReady: watchAuth };
}
