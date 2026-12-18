// tests/e2e/onboarding.spec.js — the goal step in the first-run flow:
// after picking a language pair, the goal screen appears; picking a goal
// makes it disappear and the level picker follows.
import { test, expect } from '@playwright/test';
import { answerConsent } from './helpers.js';

test.use({ storageState: { cookies: [], origins: [] } });

test.describe('onboarding goal step', () => {
  test('a fresh visit shows the goal screen after the pair welcome, and the picked goal is stored in the save', async ({ page }) => {
    await page.goto('/');
    await answerConsent(page);

    // The language welcome appears first
    const welcome = page.locator('#langWelcome');
    await expect(welcome).toBeVisible({ timeout: 15000 });

    // Pick a pair: English -> Spanish
    await welcome.locator('.lang-grid').nth(0).locator('[data-lang="en"]').click();
    await welcome.locator('.lang-grid').nth(1).locator('[data-lang="es"]').click();
    await page.locator('#langGo').click();

    // After the page reloads with the pair saved, the goal screen should appear
    // (applyPair reloads, so we wait for the goal overlay)
    await answerConsent(page);

    // The goal screen uses the lang-welcome class with level-card buttons carrying data-goal
    const goalCard = page.locator('[data-goal="travel"]');
    await expect(goalCard).toBeVisible({ timeout: 15000 });

    // Pick the travel goal
    await goalCard.click();

    // The goal screen disappears
    await expect(goalCard).toHaveCount(0, { timeout: 5000 });

    // The level picker follows (it has the levelTestBtn)
    const levelTest = page.locator('#levelTestBtn');
    await expect(levelTest).toBeVisible({ timeout: 15000 });

    // Verify the goal is stored in the save (not in its own localStorage key)
    const saveKey = await page.evaluate(() => {
      var keys = Object.keys(localStorage);
      for (var i = 0; i < keys.length; i++) {
        if (keys[i].indexOf('langdash_save') === 0 && keys[i].indexOf('lastgood') < 0 && keys[i].indexOf('newer') < 0 && keys[i].indexOf('damaged') < 0) return keys[i];
      }
      return null;
    });
    expect(saveKey).toBeTruthy();

    const goal = await page.evaluate((key) => {
      try { return JSON.parse(localStorage.getItem(key)).settings.learnerGoal; } catch (e) { return null; }
    }, saveKey);
    expect(goal).toBe('travel');
  });
});
