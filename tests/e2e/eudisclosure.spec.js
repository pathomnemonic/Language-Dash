// tests/e2e/eudisclosure.spec.js — the dormant DSA trader disclosure in Settings → About & help.
//
// The route interception in these tests stands in for the owner's later edit of the remote
// config file. The shipped remote-config.json itself is never edited by a test.

import { test, expect } from '@playwright/test';
import { openApp } from './helpers.js';

test.describe('EU trader disclosure (flag on, locale de-DE)', () => {
  test.use({ locale: 'de-DE' });

  test('the trader information heading and PathoMnemonic line are visible in About & help', async ({ page }) => {
    // Intercept the remote config fetch and return eu.traderDisclosure: true
    await page.route('**/remote-config.json', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          killed: [],
          analytics: { enabled: true, sample: 1, killed: [], rates: { obstacle_outcome: 0.2 }, experiments: {} },
          pro: { enabled: true },
          eu: { traderDisclosure: true }
        })
      });
    });

    await openApp(page);

    // Navigate to Settings via the gear button
    const settingsBtn = page.locator('#settingsBtn');
    await settingsBtn.click();
    await expect(page.locator('#screenSettings')).toHaveClass(/active/);

    // Open About & help section
    const aboutCard = page.locator('.settings-card[data-section="about"]');
    await aboutCard.click();

    // The trader disclosure heading and the PathoMnemonic line should be visible
    await expect(page.getByText('Trader information')).toBeVisible({ timeout: 5000 });
    await expect(page.getByText('Language Dash is provided by PathoMnemonic, a sole proprietorship.')).toBeVisible();
  });
});

test.describe('EU trader disclosure (flag on, locale en-US)', () => {
  test.use({ locale: 'en-US' });

  test('the trader information heading is absent from About & help', async ({ page }) => {
    await page.route('**/remote-config.json', (route) => {
      route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({
          killed: [],
          analytics: { enabled: true, sample: 1, killed: [], rates: { obstacle_outcome: 0.2 }, experiments: {} },
          pro: { enabled: true },
          eu: { traderDisclosure: true }
        })
      });
    });

    await openApp(page);

    // Navigate to Settings via the gear button
    const settingsBtn = page.locator('#settingsBtn');
    await settingsBtn.click();
    await expect(page.locator('#screenSettings')).toHaveClass(/active/);

    // Open About & help section
    const aboutCard = page.locator('.settings-card[data-section="about"]');
    await aboutCard.click();

    // The heading must not appear for a non-EU locale
    await expect(page.getByText('Trader information')).toHaveCount(0);
  });
});

test.describe('EU trader disclosure (flag off / shipped default, locale de-DE)', () => {
  test.use({ locale: 'de-DE' });

  test('the trader information heading is absent when the shipped config is used', async ({ page }) => {
    // No route interception: the shipped remote-config.json has no eu key (flag off)
    await openApp(page);

    // Navigate to Settings via the gear button
    const settingsBtn = page.locator('#settingsBtn');
    await settingsBtn.click();
    await expect(page.locator('#screenSettings')).toHaveClass(/active/);

    // Open About & help section
    const aboutCard = page.locator('.settings-card[data-section="about"]');
    await aboutCard.click();

    // With the flag off, even an EU locale device sees nothing
    await expect(page.getByText('Trader information')).toHaveCount(0);
  });
});
