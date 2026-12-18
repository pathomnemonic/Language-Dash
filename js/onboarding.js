/**
 * onboarding.js — the learner goal step: "What brings you here?"
 *
 * Three choices (travel, school, fun) shown once to a new player between the language welcome
 * and the level picker. The goal is stored in settings.learnerGoal inside the save, so it syncs
 * to the cloud for signed in players. A player with any progress, or a stored goal, never sees
 * it again.
 *
 * Pure overlay logic (no storage import): the caller passes a storage instance and a done callback.
 */

import { createElement } from './dom.js';
import { trapFocus, releaseFocusTrap } from './uihelpers.js';

/** The three learner goals. No hyphen or em dash in any user facing string. */
export var GOALS = Object.freeze([
  { id: 'travel', label: 'For travel', blurb: 'Ordering food, asking for directions, getting around' },
  { id: 'school', label: 'For school', blurb: 'Class work, exams, reading and writing practice' },
  { id: 'fun', label: 'Just for fun', blurb: 'Curiosity, movies, music, talking to friends' }
]);

/**
 * True when the player still needs the goal step: no learnerGoal stored AND no real progress.
 * @param {function(string): *} get  a storage.get style getter
 * @returns {boolean}
 */
export function goalNeeded(get) {
  var goal = get('learnerGoal');
  if (goal && typeof goal === 'string' && goal.length > 0) return false;
  // A player with any progress never needs the goal screen
  var encounters = Number(get('totalEncounters')) || 0;
  if (encounters > 0) return false;
  if (get('firstRunComplete')) return false;
  return true;
}

/**
 * If the goal is needed, show the goal screen; otherwise call done() at once.
 * @param {object} storage  the storage singleton (has .get and .set)
 * @param {function} done   called when the step is finished or skipped
 */
export function ensureGoal(storage, done) {
  if (!goalNeeded(storage.get.bind(storage))) {
    done();
    return;
  }

  // Build the overlay, reusing the lang-welcome pattern from langui.js
  var overlay = createElement('div', {
    className: 'lang-welcome',
    attributes: {
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': 'Choose your goal'
    }
  });

  var card = createElement('div', { className: 'lang-welcome-card' });

  card.appendChild(createElement('div', {
    className: 'lang-logo',
    text: 'Your goal',
    attributes: { 'aria-hidden': 'true' }
  }));

  card.appendChild(createElement('h2', { text: 'What brings you here?' }));

  card.appendChild(createElement('p', {
    className: 'lang-sub',
    text: 'Pick the one that fits best. You can always change it later.'
  }));

  var list = createElement('div', { className: 'level-list' });

  function pick(goalId) {
    storage.set('learnerGoal', goalId);
    releaseFocusTrap();
    if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
    done();
  }

  for (var i = 0; i < GOALS.length; i++) {
    var g = GOALS[i];
    (function (goal) {
      var btn = createElement('button', {
        className: 'level-card',
        attributes: { type: 'button', 'data-goal': goal.id }
      });
      btn.appendChild(createElement('span', { className: 'level-name', text: goal.label }));
      btn.appendChild(createElement('span', { className: 'level-blurb', text: goal.blurb }));
      btn.addEventListener('click', function () { pick(goal.id); });
      list.appendChild(btn);
    })(g);
  }

  card.appendChild(list);

  var skip = createElement('button', {
    className: 'btn btn-outline btn-block',
    text: 'Skip this step',
    attributes: { type: 'button' }
  });
  skip.addEventListener('click', function () {
    pick('skipped');
  });
  card.appendChild(skip);

  overlay.appendChild(card);
  document.body.appendChild(overlay);
  trapFocus(card);
}
