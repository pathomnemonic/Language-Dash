/**
 * pushshareui.js — the Settings surface for push and share (js/pushshare.js).
 *
 * Lives at the end of the Study section, under the Daily reminder it complements: two opt in switches
 * (Reward news, Friend challenges; both off unless the player turns them on), the in app inbox where
 * referral credits always land, and a line about the practice cue. Turning a switch on is the moment
 * notification permission is asked for, never app start. Signed out, the card says so and does nothing.
 */

import { createElement, setText } from './dom.js';
import { isNative, getNativePlatform } from './native.js';
import {
  PUSH_CATEGORIES, categoryEnabled, fetchPreferences, setPreference, registerPush,
  getPublicClient, currentUserId, readInbox
} from './pushshare.js';

function store() { try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch (e) { return null; } }

function explain(text) {
  var n = createElement('div', { className: 'setting-sublabel', text: text });
  n.style.cssText = 'margin:6px 0 10px;line-height:1.4';
  return n;
}

/**
 * @param {HTMLElement} container the Study settings section element
 * @param {(msg: string) => void} [toast]
 */
export function renderNotificationSettings(container, toast) {
  var say = typeof toast === 'function' ? toast : function () {};
  var wrap = createElement('div', { attributes: { 'data-setting': 'notifications' } });
  wrap.appendChild(createElement('h4', { className: 'setting-subhead', text: '🔔 Notifications from friends' }));
  wrap.appendChild(explain('Two kinds of news can arrive as a phone notification, only if you switch them on. Both start off. Anything else, like the daily practice reminder above, stays on this device.'));
  var body = createElement('div');
  body.appendChild(explain('Loading…'));
  wrap.appendChild(body);
  container.appendChild(wrap);

  getPublicClient().then(function (client) {
    if (!client) { setText(body, 'Notifications need the online features, which are not set up in this build.'); return null; }
    return currentUserId(client).then(function (uid) {
      if (!uid) { setText(body, 'Sign in (Friends → Account) to switch these on. Your referral rewards are listed below either way.'); return null; }
      return fetchPreferences(client, uid).then(function (rows) { return { client: client, uid: uid, rows: rows }; });
    });
  }).then(function (ctx) {
    var inbox = createElement('div');
    var entries = readInbox(store());
    if (entries.length) {
      inbox.appendChild(explain('Rewards in the app:'));
      var ul = createElement('ul', { className: 'analytics-list' });
      ul.style.cssText = 'margin:4px 0 8px 18px;padding:0;text-align:left;font-size:13px;line-height:1.4';
      entries.slice(0, 5).forEach(function (e) {
        var li = createElement('li', { text: e.text + ' (' + new Date(e.at).toLocaleDateString() + ')' });
        ul.appendChild(li);
      });
      inbox.appendChild(ul);
    }
    if (!ctx) { body.textContent = ''; body.appendChild(inbox); return; }
    body.textContent = '';
    PUSH_CATEGORIES.forEach(function (cat) {
      var row = createElement('label', { className: 'setting-row' });
      var textWrap = createElement('span');
      textWrap.appendChild(createElement('b', { text: cat.label }));
      textWrap.appendChild(createElement('small', { text: ' ' + cat.desc }));
      row.appendChild(textWrap);
      var box = createElement('input', { attributes: { type: 'checkbox' } });
      box.checked = categoryEnabled(ctx.rows, cat.id);
      box.addEventListener('change', function () {
        var next = box.checked;
        setPreference(ctx.client, ctx.uid, cat.id, next).then(function () {
          say(next ? cat.label + ' on.' : cat.label + ' off.');
          if (next && isNative()) {
            registerPush(ctx.client, { userId: ctx.uid, platform: getNativePlatform(), appVersion: null }).catch(function () { return null; });
          }
        }).catch(function () {
          box.checked = !next;
          say('Could not save that setting. Try again.');
        });
      });
      row.appendChild(box);
      body.appendChild(row);
    });
    body.appendChild(inbox);
  }).catch(function () {
    setText(body, 'Notification settings could not be loaded right now.');
  });
}
