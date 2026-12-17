/**
 * uibrowse.js — the Phrasebook (word browser) and the custom word list.
 *
 * Split out of ui.js. These methods are attached to UI.prototype (see the end of ui.js), so
 * `this` is the UI controller and nothing about how they are called has changed.
 */

import { renderLibraryBanner } from './proui.js';
import { track } from './analytics/index.js';
import { setText, createElement, clearElement } from './dom.js';
import { openCardReport } from './cardreport.js';
import { SUBJECTS, CARDS } from './cardhub.js';
import { storage } from './storage.js';
import { customCards } from './customcards.js';
import { debounce } from './uihelpers.js';
import { getLanguage } from './lang/languages.js';
import { getPairOrDefault, getShowRoman } from './lang/pair.js';

/** True when the viewport is wide enough for the two-pane tablet layout. Guarded for test environments without matchMedia. */
function _isWideLayout() {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 600px)').matches;
}

export var browseMethods = {

  /** The currently selected card id in the Phrasebook (tablet detail pane). */
  _cbSelectedId: null,

  renderCardBrowser() {
    var container = document.getElementById('cardBrowserContent');
    if (!container) return;
    if (!container.querySelector('#cbSearch')) track('card_browser', { action: 'opened' });
    var self = this;
    // Preserve existing search input if mounted
    var existingSearch = container.querySelector('#cbSearch');
    if (!existingSearch) {
      clearElement(container);
      // Build controls (only once, kept mounted during typing)
      var searchInput = createElement('input', {
        className: 'card-browser-search',
        attributes: { type: 'text', placeholder: '🔍 Search words, meanings, word cards...', id: 'cbSearch' }
      });
      searchInput.value = this.cardBrowserSearch || '';
      var debouncedSearch = debounce(function () {
        self.cardBrowserSearch = searchInput.value;
        if (searchInput.value) track('card_browser', { action: 'searched' });
        self.cardBrowserPage = 0;
        self._renderCardBrowserResults();
      }, 300);
      searchInput.addEventListener('input', debouncedSearch);
      container.appendChild(searchInput);

      // Filter row
      var filterRow = createElement('div', { className: 'card-browser-filters' });

      var subjectSelect = createElement('select', {
        attributes: { id: 'cbSubjectFilter', 'aria-label': 'Filter by topic' }
      });
      subjectSelect.style.cssText = 'padding:6px;border-radius:8px;background:var(--field);color:var(--ink);border:2px solid var(--line);font-size:11px';
      subjectSelect.appendChild(createElement('option', { text: 'All Topics', attributes: { value: '' } }));
      SUBJECTS.forEach(function (s) {
        var opt = createElement('option', { text: s, attributes: { value: s } });
        if (self.cardBrowserSubject === s) opt.selected = true;
        subjectSelect.appendChild(opt);
      });
      subjectSelect.addEventListener('change', function () {
        self.cardBrowserSubject = subjectSelect.value;
        self.cardBrowserPage = 0;
        self._cbSelectedId = null;
        self._renderCardBrowserResults();
      });
      filterRow.appendChild(subjectSelect);

      var statusSelect = createElement('select', {
        attributes: { id: 'cbStatusFilter', 'aria-label': 'Filter by status' }
      });
      statusSelect.style.cssText = 'padding:6px;border-radius:8px;background:var(--field);color:var(--ink);border:2px solid var(--line);font-size:11px';
      ['all', 'seen', 'unseen', 'disabled'].forEach(function (val) {
        var labels = { all: 'All Words', seen: 'Seen', unseen: 'Unseen', disabled: 'Disabled' };
        var opt = createElement('option', { text: labels[val], attributes: { value: val } });
        if (self.cardBrowserFilter === val) opt.selected = true;
        statusSelect.appendChild(opt);
      });
      statusSelect.addEventListener('change', function () {
        self.cardBrowserFilter = statusSelect.value;
        self.cardBrowserPage = 0;
        self._cbSelectedId = null;
        self._renderCardBrowserResults();
      });
      filterRow.appendChild(statusSelect);

      container.appendChild(filterRow);

      // Results container
      container.appendChild(createElement('div', { attributes: { id: 'cbResults' } }));
    }

    this._renderCardBrowserResults();
  },

  _renderCardBrowserResults() {
    var resultsContainer = document.getElementById('cbResults');
    if (!resultsContainer) return;
    clearElement(resultsContainer);
    renderLibraryBanner(resultsContainer, 'card_browser');

    var self = this;
    var allCards = CARDS.concat(customCards.getAll());
    var disabledCards = storage.get('disabledCards') || [];

    // Apply filters
    var filtered = allCards;
    if (this.cardBrowserSubject) {
      filtered = filtered.filter(function (c) { return c.subj === self.cardBrowserSubject; });
    }
    if (this.cardBrowserSearch) {
      var q = this.cardBrowserSearch.toLowerCase();
      filtered = filtered.filter(function (c) {
        var text = (c.bw.join(' ') + ' ' + c.ans + ' ' + c.tp).toLowerCase();
        return text.indexOf(q) >= 0;
      });
    }
    if (this.cardBrowserFilter === 'seen') {
      filtered = filtered.filter(function (c) { return storage.getCardStat(c.id).seen > 0; });
    } else if (this.cardBrowserFilter === 'unseen') {
      filtered = filtered.filter(function (c) { return storage.getCardStat(c.id).seen === 0; });
    } else if (this.cardBrowserFilter === 'disabled') {
      filtered = filtered.filter(function (c) { return disabledCards.indexOf(c.id) >= 0; });
    }

    // Auto-select: if nothing is selected or the selection is not in the filtered list, select the first word
    var wide = _isWideLayout();
    if (wide) {
      var filteredIds = filtered.map(function (c) { return c.id; });
      if (!self._cbSelectedId || filteredIds.indexOf(self._cbSelectedId) < 0) {
        self._cbSelectedId = filtered.length > 0 ? filtered[0].id : null;
      }
    }

    // Pagination
    var pageSize = this.cardBrowserPageSize;
    var totalPages = Math.ceil(filtered.length / pageSize);
    var page = Math.min(this.cardBrowserPage, totalPages - 1);
    if (page < 0) page = 0;
    var start = page * pageSize;
    var displayCards = filtered.slice(start, start + pageSize);

    // Count
    var countEl = createElement('div', {
      className: 'card-browser-stats',
      text: 'Showing ' + (start + 1) + '-' + Math.min(start + pageSize, filtered.length) + ' of ' + filtered.length + ' words'
    });
    resultsContainer.appendChild(countEl);

    // Words list
    var list = createElement('div', { className: 'card-browser-list' });

    displayCards.forEach(function (c) {
      var stat = storage.getCardStat(c.id);
      var isDisabled = disabledCards.indexOf(c.id) >= 0;
      var accuracy = stat.seen > 0 ? Math.round(stat.correct / stat.seen * 100) : -1;

      var item = createElement('div', {
        className: 'card-browser-item' + (isDisabled ? ' disabled-card' : '') + (stat.wrong > 2 ? ' missed-card' : '') + (wide && self._cbSelectedId === c.id ? ' cb-selected' : '')
      });

      // Make the whole row clickable for selection on wide layout
      item.addEventListener('click', function () {
        if (!_isWideLayout()) return;
        self._cbSelectedId = c.id;
        // Update selection highlight
        list.querySelectorAll('.card-browser-item').forEach(function (el) { el.classList.remove('cb-selected'); });
        item.classList.add('cb-selected');
        self._renderCbDetailPane();
      });

      // Hint word (safe)
      var bwEl = createElement('div', { className: 'cb-buzzwords' });
      setText(bwEl, c.bw.join(' • '));
      item.appendChild(bwEl);

      // Answer (safe)
      var ansEl = createElement('div', { className: 'cb-answer' });
      setText(ansEl, c.ans + (c.ansRoman && getShowRoman() ? ' (' + c.ansRoman + ')' : ''));
      var tl = getLanguage(getPairOrDefault().target);
      if (tl) { ansEl.setAttribute('lang', tl.code); ansEl.setAttribute('dir', tl.rtl ? 'rtl' : 'ltr'); }
      item.appendChild(ansEl);

      // Meta row
      var meta = createElement('div', { className: 'cb-meta' });
      var subjTag = createElement('span', { className: 'tag tag-subject' });
      setText(subjTag, c.subj);
      meta.appendChild(subjTag);

      if (accuracy >= 0) {
        var accTag = createElement('span', {
          className: 'tag ' + (accuracy >= 70 ? 'tag-correct' : 'tag-wrong'),
          text: accuracy + '% (' + stat.seen + ')'
        });
        meta.appendChild(accTag);
      } else {
        meta.appendChild(createElement('span', { className: 'tag', text: 'Not seen' }));
      }

      // Toggle button
      var toggleBtn = createElement('div', {
        className: 'card-browser-toggle' + (isDisabled ? '' : ' enabled'),
        text: isDisabled ? '🚫 Disabled' : '✅ Enabled'
      });
      toggleBtn.addEventListener('click', function (e) {
        e.stopPropagation();
        if (storage.isCardDisabled) {
          storage.toggleCardDisabled(c.id);
        } else {
          var disabled = storage.get('disabledCards') || [];
          var idx = disabled.indexOf(c.id);
          if (idx >= 0) disabled.splice(idx, 1);
          else disabled.push(c.id);
          storage.set('disabledCards', disabled);
        }
        self._renderCardBrowserResults();
      });
      meta.appendChild(toggleBtn);

      // A small flag to report a problem with this word (a wrong translation, a typo, ...)
      var flagBtn = createElement('button', { className: 'cb-flag', text: '🚩', attributes: { type: 'button', 'aria-label': 'Report a problem with this word', title: 'Report a problem with this word' } });
      flagBtn.addEventListener('click', function (e) { e.stopPropagation(); openCardReport(c, function (m) { self._showToast(m); }); });
      meta.appendChild(flagBtn);

      item.appendChild(meta);
      list.appendChild(item);
    });

    resultsContainer.appendChild(list);

    // Pagination controls
    if (totalPages > 1) {
      var pagRow = createElement('div');
      pagRow.style.cssText = 'display:flex;justify-content:center;gap:8px;margin-top:10px';

      if (page > 0) {
        var prevBtn = createElement('button', { className: 'btn btn-outline btn-sm', text: '← Prev' });
        prevBtn.addEventListener('click', function () { self.cardBrowserPage--; self._renderCardBrowserResults(); });
        pagRow.appendChild(prevBtn);
      }

      pagRow.appendChild(createElement('span', { text: 'Page ' + (page + 1) + ' of ' + totalPages }));
      pagRow.lastChild.style.cssText = 'font-size:11px;color:var(--text-muted);display:flex;align-items:center';

      if (page < totalPages - 1) {
        var nextBtn = createElement('button', { className: 'btn btn-outline btn-sm', text: 'Next →' });
        nextBtn.addEventListener('click', function () { self.cardBrowserPage++; self._renderCardBrowserResults(); });
        pagRow.appendChild(nextBtn);
      }

      resultsContainer.appendChild(pagRow);
    }

    // Update the detail pane on wide layout
    if (wide) {
      this._renderCbDetailPane();
    }
  },

  /** Render the detail pane for the currently selected word (tablet layout only). */
  _renderCbDetailPane() {
    var pane = document.getElementById('cbDetailPane');
    if (!pane) return;
    clearElement(pane);

    var self = this;
    if (!this._cbSelectedId) {
      pane.appendChild(createElement('div', { className: 'cb-detail-empty', text: 'Select a word to see its details.' }));
      return;
    }

    // Find the card
    var allCards = CARDS.concat(customCards.getAll());
    var card = null;
    for (var i = 0; i < allCards.length; i++) {
      if (allCards[i].id === this._cbSelectedId) { card = allCards[i]; break; }
    }
    if (!card) {
      pane.appendChild(createElement('div', { className: 'cb-detail-empty', text: 'Word not found.' }));
      return;
    }

    var disabledCards = storage.get('disabledCards') || [];
    var isDisabled = disabledCards.indexOf(card.id) >= 0;
    var stat = storage.getCardStat(card.id);
    var accuracy = stat.seen > 0 ? Math.round(stat.correct / stat.seen * 100) : -1;

    // Buzzwords
    var bwEl = createElement('div', { className: 'cb-detail-buzzwords' });
    setText(bwEl, card.bw.join(' • '));
    pane.appendChild(bwEl);

    // Answer with romanization
    var ansEl = createElement('div', { className: 'cb-detail-answer' });
    setText(ansEl, card.ans + (card.ansRoman && getShowRoman() ? ' (' + card.ansRoman + ')' : ''));
    var tl = getLanguage(getPairOrDefault().target);
    if (tl) { ansEl.setAttribute('lang', tl.code); ansEl.setAttribute('dir', tl.rtl ? 'rtl' : 'ltr'); }
    pane.appendChild(ansEl);

    // Subject
    var subjEl = createElement('div', { className: 'cb-detail-subject' });
    var subjTag = createElement('span', { className: 'tag tag-subject' });
    setText(subjTag, card.subj);
    subjEl.appendChild(subjTag);
    pane.appendChild(subjEl);

    // Per-word stats
    var statsEl = createElement('div', { className: 'cb-detail-stats' });
    if (accuracy >= 0) {
      setText(statsEl, 'Accuracy: ' + accuracy + '% — Seen: ' + stat.seen + ' — Correct: ' + stat.correct + ' — Wrong: ' + stat.wrong);
    } else {
      setText(statsEl, 'Not seen yet');
    }
    pane.appendChild(statsEl);

    // Teaching point if available
    if (card.tp) {
      var tpEl = createElement('p');
      setText(tpEl, card.tp);
      tpEl.style.cssText = 'font-size:12.5px;color:var(--ink);line-height:1.6;margin:8px 0;padding:10px;background:var(--paper-deep);border:2px dashed var(--ink-faint);border-radius:var(--radius-sm);border-left:6px solid var(--teal)';
      pane.appendChild(tpEl);
    }

    // Actions: toggle and flag (same as the row, wired to the same storage calls)
    var actions = createElement('div', { className: 'cb-detail-actions' });

    var toggleBtn = createElement('div', {
      className: 'card-browser-toggle' + (isDisabled ? '' : ' enabled'),
      text: isDisabled ? '🚫 Disabled' : '✅ Enabled'
    });
    toggleBtn.style.cursor = 'pointer';
    toggleBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      if (storage.isCardDisabled) {
        storage.toggleCardDisabled(card.id);
      } else {
        var disabled = storage.get('disabledCards') || [];
        var idx = disabled.indexOf(card.id);
        if (idx >= 0) disabled.splice(idx, 1);
        else disabled.push(card.id);
        storage.set('disabledCards', disabled);
      }
      // Re-render results to update the row, and re-render the detail pane
      self._renderCardBrowserResults();
    });
    actions.appendChild(toggleBtn);

    var flagBtn = createElement('button', { className: 'cb-flag', text: '🚩', attributes: { type: 'button', 'aria-label': 'Report a problem with this word', title: 'Report a problem with this word' } });
    flagBtn.addEventListener('click', function (e) { e.stopPropagation(); openCardReport(card, function (m) { self._showToast(m); }); });
    actions.appendChild(flagBtn);

    pane.appendChild(actions);
  },

  renderCustomCardList() {
    var all = customCards.getAll();
    var container = document.getElementById('customCardList');
    if (!container) return;
    clearElement(container);
    var self = this;

    if (all.length === 0) {
      var empty = createElement('div', { text: 'No words of your own yet. Tap "Create New Word" to add one, or bring in words from Anki below.' });
      empty.style.cssText = 'text-align:center;padding:20px;color:var(--text-muted);font-size:13px';
      container.appendChild(empty);
      return;
    }

    var PAGE = 50;
    var query = (this._myCardsQuery || '').trim().toLowerCase();
    var page = Math.max(0, this._myCardsPage || 0);
    var cards = query ? all.filter(function (c) {
      return (c.bw.join(' ') + ' ' + c.ans + ' ' + (c.tp || '')).toLowerCase().indexOf(query) >= 0;
    }) : all;
    var pages = Math.max(1, Math.ceil(cards.length / PAGE));
    if (page >= pages) page = pages - 1;
    this._myCardsPage = page;

    var flashOnly = all.filter(function (c) { return Array.isArray(c.enabledModes) && c.enabledModes.length === 1 && c.enabledModes[0] === 'flashcard'; });

    var countLabel = createElement('p', { text: all.length + ' word' + (all.length === 1 ? '' : 's') + ' of your own' + (flashOnly.length ? ' (' + flashOnly.length + ' flashcard-only)' : '') });
    countLabel.style.cssText = 'font-size:12px;color:var(--text-secondary);margin-bottom:8px';
    container.appendChild(countLabel);

    // Search (only worth showing once there are enough words to lose things in)
    if (all.length > 8) {
      var search = createElement('input', { className: 'card-browser-search', attributes: { type: 'search', placeholder: '🔍 Search your words', 'aria-label': 'Search your words' } });
      search.value = this._myCardsQuery || '';
      search.addEventListener('input', debounce(function () {
        self._myCardsQuery = search.value;
        self._myCardsPage = 0;
        self.renderCustomCardList();
        var again = document.querySelector('#customCardList input[type="search"]');
        if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length); }
      }, 250));
      container.appendChild(search);
    }

    // Bulk removal: an imported deck can be thousands of words, which cannot be deleted one by one
    if (all.length > 1) {
      var bulk = createElement('div');
      bulk.style.cssText = 'display:flex;gap:6px;flex-wrap:wrap;margin:6px 0';
      if (flashOnly.length) {
        var delFlash = createElement('button', { className: 'btn btn-outline btn-sm', text: '🗑 Delete imported flashcards (' + flashOnly.length + ')', attributes: { type: 'button' } });
        delFlash.style.cssText = 'border-color:var(--red);color:var(--accent-red)';
        delFlash.addEventListener('click', function () {
          if (!confirm('Delete all ' + flashOnly.length + ' flashcard-only words (the ones imported from Anki or a spreadsheet)? This cannot be undone.')) return;
          var n = customCards.removeWhere(function (c) { return Array.isArray(c.enabledModes) && c.enabledModes.length === 1 && c.enabledModes[0] === 'flashcard'; });
          self._showToast('Deleted ' + n + ' words.');
          self.renderCustomCardList();
        });
        bulk.appendChild(delFlash);
      }
      var delAll = createElement('button', { className: 'btn btn-outline btn-sm', text: '🗑 Delete all my words', attributes: { type: 'button' } });
      delAll.style.cssText = 'border-color:var(--red);color:var(--accent-red)';
      delAll.addEventListener('click', function () {
        if (!confirm('Delete ALL ' + all.length + ' of your own words? This cannot be undone. (Save a backup first if unsure.)')) return;
        var n = customCards.removeWhere(function () { return true; });
        self._showToast('Deleted ' + n + ' words.');
        self.renderCustomCardList();
      });
      bulk.appendChild(delAll);
      container.appendChild(bulk);
    }

    if (query && cards.length === 0) {
      container.appendChild(createElement('p', { text: 'No word matches "' + query + '".' }));
      return;
    }

    cards.slice(page * PAGE, page * PAGE + PAGE).forEach(function (card) {
      var cardEl = createElement('div', { className: 'review-card' });
      cardEl.style.borderLeftColor = 'var(--accent-blue)';

      // Hint word (safe text)
      var h4 = createElement('h4');
      setText(h4, card.bw.join(' • '));
      cardEl.appendChild(h4);

      // Tags
      var tagRow = createElement('div');
      var ansTag = createElement('span', { className: 'tag tag-correct' });
      setText(ansTag, card.ans);
      tagRow.appendChild(ansTag);
      var subjTag = createElement('span', { className: 'tag tag-subject' });
      setText(subjTag, card.subj);
      tagRow.appendChild(subjTag);
      cardEl.appendChild(tagRow);

      // Word card (safe text)
      var tp = createElement('p');
      setText(tp, card.tp);
      tp.style.marginTop = '4px';
      cardEl.appendChild(tp);

      // Action buttons
      var btnRow = createElement('div');
      btnRow.style.cssText = 'display:flex;gap:6px;margin-top:6px';

      var editBtn = createElement('button', { className: 'btn btn-outline btn-sm', text: '✏️ Edit' });
      editBtn.addEventListener('click', function () { self.openCardEditor(card.id); });
      btnRow.appendChild(editBtn);

      var deleteBtn = createElement('button', { className: 'btn btn-outline btn-sm', text: '🗑️ Delete' });
      deleteBtn.style.cssText = 'border-color:var(--red);color:var(--accent-red)';
      deleteBtn.addEventListener('click', function () {
        if (confirm('Delete this word? This cannot be undone.')) {
          customCards.remove(card.id);
          self.renderCustomCardList();
        }
      });
      btnRow.appendChild(deleteBtn);

      cardEl.appendChild(btnRow);
      container.appendChild(cardEl);
    });

    if (pages > 1) {
      var nav = createElement('div');
      nav.style.cssText = 'display:flex;align-items:center;justify-content:center;gap:12px;margin:10px 0';
      var prev = createElement('button', { className: 'btn btn-outline btn-sm', text: '‹ Prev', attributes: { type: 'button' } });
      prev.disabled = page === 0;
      prev.addEventListener('click', function () { self._myCardsPage = page - 1; self.renderCustomCardList(); });
      var next = createElement('button', { className: 'btn btn-outline btn-sm', text: 'Next ›', attributes: { type: 'button' } });
      next.disabled = page >= pages - 1;
      next.addEventListener('click', function () { self._myCardsPage = page + 1; self.renderCustomCardList(); });
      nav.appendChild(prev);
      nav.appendChild(createElement('span', { text: 'Page ' + (page + 1) + ' of ' + pages }));
      nav.appendChild(next);
      container.appendChild(nav);
    }
  },
};
