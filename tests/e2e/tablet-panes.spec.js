// tests/e2e/tablet-panes.spec.js
// Priority 4 — tablet two-pane layout tests.
// Appended beside tests/e2e/devices.spec.js; base tests are not changed.

import { test, expect } from '@playwright/test';
import { openApp } from './helpers.js';

async function open(page, w, h) {
  await page.setViewportSize({ width: w, height: h });
  await openApp(page, '/?debug=1');
  await page.waitForTimeout(400);
}

/** Check that an element is visible inside the viewport. */
async function isVisibleInViewport(page, selector) {
  return page.evaluate((sel) => {
    const el = document.querySelector(sel);
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.display !== 'none' && cs.visibility !== 'hidden' &&
      r.left >= -1 && r.right <= window.innerWidth + 1 && r.top >= -1 && r.bottom <= window.innerHeight + 1;
  }, selector);
}

/** Check that the page does not scroll sideways. */
async function noSidewaysScroll(page) {
  return page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
}

// Tablet viewports from D5
const TABLET_VIEWPORTS = [
  ['Android 7in tablet', 600, 960],
  ['iPad Pro 11in', 834, 1194],
];

// Phone viewport from D5
const PHONE_VIEWPORT = ['phone', 412, 915];

for (const [name, w, h] of TABLET_VIEWPORTS) {
  test.describe(`Tablet two-pane: ${name} (${w}x${h})`, () => {

    test('Phrasebook shows list and detail pane side by side', async ({ page }) => {
      await open(page, w, h);
      await page.evaluate(() => window.__ui.show('screenCardBrowser'));
      await page.waitForTimeout(500);

      // The left pane (list) should be visible
      const leftVisible = await isVisibleInViewport(page, '#screenCardBrowser .cb-left-pane');
      expect(leftVisible, 'Phrasebook left pane (list) must be visible').toBe(true);

      // The detail pane should be visible
      const detailVisible = await isVisibleInViewport(page, '#cbDetailPane');
      expect(detailVisible, 'Phrasebook detail pane must be visible').toBe(true);

      // Both panes must be side by side (left pane's right edge < detail pane's left edge, or overlapping minimally)
      const layout = await page.evaluate(() => {
        const left = document.querySelector('#screenCardBrowser .cb-left-pane');
        const right = document.getElementById('cbDetailPane');
        if (!left || !right) return null;
        const lr = left.getBoundingClientRect();
        const rr = right.getBoundingClientRect();
        return { leftRight: lr.right, detailLeft: rr.left, leftTop: lr.top, detailTop: rr.top };
      });
      expect(layout).toBeTruthy();
      // The detail pane starts at or after the left pane ends (side by side, allowing a small gap tolerance)
      expect(layout.detailLeft).toBeGreaterThanOrEqual(layout.leftRight - 20);

      // The detail pane should show selected word content (auto-selected first word)
      const hasContent = await page.evaluate(() => {
        const pane = document.getElementById('cbDetailPane');
        if (!pane) return false;
        // Should have buzzwords or answer content, not just the empty placeholder
        return pane.querySelector('.cb-detail-buzzwords') !== null || pane.querySelector('.cb-detail-answer') !== null;
      });
      expect(hasContent, 'Detail pane must show the selected word').toBe(true);

      // No sideways scroll
      expect(await noSidewaysScroll(page), 'page must not scroll sideways').toBe(true);
    });

    test('Flashcards screen shows two panes side by side', async ({ page }) => {
      await open(page, w, h);
      await page.evaluate(() => window.__ui.show('screenFlashcard'));
      await page.waitForTimeout(500);

      // The #flashcardContent should have the fc-two-pane class
      const hasTwoPane = await page.evaluate(() => {
        const content = document.getElementById('flashcardContent');
        return content ? content.classList.contains('fc-two-pane') : false;
      });
      expect(hasTwoPane, 'Flashcard content must have two-pane class at tablet width').toBe(true);

      // Both panes should exist and be visible
      const leftVisible = await isVisibleInViewport(page, '#screenFlashcard .fc-left-pane');
      expect(leftVisible, 'Flashcard left pane must be visible').toBe(true);

      const rightVisible = await isVisibleInViewport(page, '#screenFlashcard .fc-right-pane');
      expect(rightVisible, 'Flashcard right pane must be visible').toBe(true);

      // No sideways scroll
      expect(await noSidewaysScroll(page), 'page must not scroll sideways').toBe(true);
    });
  });
}

// Phone: no pane split
test.describe(`Phone: no pane split (${PHONE_VIEWPORT[0]}, ${PHONE_VIEWPORT[1]}x${PHONE_VIEWPORT[2]})`, () => {

  test('Phrasebook has no detail pane visible at phone width', async ({ page }) => {
    await open(page, PHONE_VIEWPORT[1], PHONE_VIEWPORT[2]);
    await page.evaluate(() => window.__ui.show('screenCardBrowser'));
    await page.waitForTimeout(500);

    const detailHidden = await page.evaluate(() => {
      const pane = document.getElementById('cbDetailPane');
      if (!pane) return true;
      const cs = getComputedStyle(pane);
      return cs.display === 'none';
    });
    expect(detailHidden, 'Detail pane must be hidden at phone width').toBe(true);
  });

  test('Flashcards screen has no two-pane split at phone width', async ({ page }) => {
    await open(page, PHONE_VIEWPORT[1], PHONE_VIEWPORT[2]);
    await page.evaluate(() => window.__ui.show('screenFlashcard'));
    await page.waitForTimeout(500);

    const hasTwoPane = await page.evaluate(() => {
      const content = document.getElementById('flashcardContent');
      return content ? content.classList.contains('fc-two-pane') : false;
    });
    expect(hasTwoPane, 'Flashcard content must NOT have two-pane class at phone width').toBe(false);

    // fc-left-pane and fc-right-pane should not exist
    const leftExists = await page.evaluate(() => !!document.querySelector('#screenFlashcard .fc-left-pane'));
    expect(leftExists, 'No left pane at phone width').toBe(false);
  });
});
