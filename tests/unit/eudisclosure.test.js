import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { sanitizeEuConfig, defaultEuConfig, regionOfLocale, isEuLocale, EU_COUNTRY_CODES } from '../../js/euconfig.js';
import { sanitizeConfig, loadRemoteConfig, euConfig, setEuConfigForTest, setKilledForTest } from '../../js/remoteconfig.js';
import { TRADER_DISCLOSURE_HEADING, TRADER_DISCLOSURE_LINES, traderDisclosureVisible } from '../../js/trader.js';

const store = () => { const m = {}; return { getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => { m[k] = v; } }; };

afterEach(() => {
  setEuConfigForTest(null);
  setKilledForTest([]);
});

// ═══════════════════════════════════════════════════════
// THE SANITIZER
// ═══════════════════════════════════════════════════════

describe('sanitizeEuConfig', () => {
  it('gives traderDisclosure false for null, undefined, number, string, array, empty object', () => {
    [null, undefined, 42, 'hello', [], {}].forEach((bad) => {
      expect(sanitizeEuConfig(bad).traderDisclosure).toBe(false);
    });
  });

  it('gives traderDisclosure false for { traderDisclosure: false }', () => {
    expect(sanitizeEuConfig({ traderDisclosure: false }).traderDisclosure).toBe(false);
  });

  it('gives traderDisclosure false for { traderDisclosure: "true" }', () => {
    expect(sanitizeEuConfig({ traderDisclosure: 'true' }).traderDisclosure).toBe(false);
  });

  it('gives traderDisclosure false for { traderDisclosure: 1 }', () => {
    expect(sanitizeEuConfig({ traderDisclosure: 1 }).traderDisclosure).toBe(false);
  });

  it('gives traderDisclosure true only for { traderDisclosure: true }', () => {
    expect(sanitizeEuConfig({ traderDisclosure: true }).traderDisclosure).toBe(true);
  });
});

describe('defaultEuConfig', () => {
  it('gives traderDisclosure false and a fresh object each call', () => {
    const a = defaultEuConfig();
    const b = defaultEuConfig();
    expect(a.traderDisclosure).toBe(false);
    expect(b.traderDisclosure).toBe(false);
    expect(a).not.toBe(b);
  });
});

// ═══════════════════════════════════════════════════════
// THE WIRING (sanitizeConfig, loadRemoteConfig)
// ═══════════════════════════════════════════════════════

describe('eu wiring in sanitizeConfig', () => {
  it('sanitizeConfig({}) carries eu with traderDisclosure false', () => {
    const cfg = sanitizeConfig({});
    expect(cfg.eu).toBeDefined();
    expect(cfg.eu.traderDisclosure).toBe(false);
  });

  it('sanitizeConfig with eu: { traderDisclosure: true } carries it true', () => {
    const cfg = sanitizeConfig({ eu: { traderDisclosure: true } });
    expect(cfg.eu.traderDisclosure).toBe(true);
  });

  it('the pre-existing sections are untouched by an eu key', () => {
    const cfg = sanitizeConfig({ killed: ['hazards'], eu: { traderDisclosure: true } });
    expect(cfg.killed).toEqual(['hazards']);
    expect(cfg.pro.enabled).toBe(true);
  });
});

describe('eu wiring in loadRemoteConfig', () => {
  it('a fetch returning { eu: { traderDisclosure: true } } makes euConfig().traderDisclosure true', async () => {
    const s = store();
    const ok = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ eu: { traderDisclosure: true } }) });
    await loadRemoteConfig({ fetchFn: ok, store: s });
    expect(euConfig().traderDisclosure).toBe(true);
  });

  it('a fetch returning a file with no eu key leaves traderDisclosure false', async () => {
    setEuConfigForTest(null);
    const s = store();
    const ok = () => Promise.resolve({ ok: true, json: () => Promise.resolve({ killed: [] }) });
    await loadRemoteConfig({ fetchFn: ok, store: s });
    expect(euConfig().traderDisclosure).toBe(false);
  });

  it('with the fetch rejecting and an empty store, traderDisclosure stays false', async () => {
    setEuConfigForTest(null);
    const s = store();
    const down = () => Promise.reject(new Error('offline'));
    await loadRemoteConfig({ fetchFn: down, store: s });
    expect(euConfig().traderDisclosure).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════
// THE LOCALE MATRIX
// ═══════════════════════════════════════════════════════

describe('regionOfLocale', () => {
  it('extracts the region subtag correctly', () => {
    expect(regionOfLocale('de-DE')).toBe('DE');
    expect(regionOfLocale('en-IE')).toBe('IE');
    expect(regionOfLocale('fr-FR')).toBe('FR');
    expect(regionOfLocale('en-US')).toBe('US');
    expect(regionOfLocale('es-MX')).toBe('MX');
  });

  it('returns null for bare language, empty, null, undefined, non-string, numeric region', () => {
    expect(regionOfLocale('de')).toBe(null);
    expect(regionOfLocale('')).toBe(null);
    expect(regionOfLocale(null)).toBe(null);
    expect(regionOfLocale(undefined)).toBe(null);
    expect(regionOfLocale(42)).toBe(null);
    expect(regionOfLocale('es-419')).toBe(null);
    expect(regionOfLocale('not a locale')).toBe(null);
  });
});

describe('isEuLocale', () => {
  it('returns true for EU member state locales', () => {
    ['de-DE', 'fr-FR', 'nl-NL', 'en-IE', 'es-ES'].forEach((tag) => {
      expect(isEuLocale(tag)).toBe(true);
    });
  });

  it('returns false for non-EU locales', () => {
    ['en-US', 'en-GB', 'es-MX', 'pt-BR', 'ja-JP', 'zh-CN'].forEach((tag) => {
      expect(isEuLocale(tag)).toBe(false);
    });
  });

  it('fails closed for bare language, empty, null, undefined, unparseable', () => {
    ['de', '', null, undefined, 'not a locale'].forEach((tag) => {
      expect(isEuLocale(tag)).toBe(false);
    });
  });
});

// ═══════════════════════════════════════════════════════
// THE VISIBILITY MATRIX
// ═══════════════════════════════════════════════════════

describe('traderDisclosureVisible', () => {
  it('flag on with de-DE is true', () => {
    expect(traderDisclosureVisible({ traderDisclosure: true }, 'de-DE')).toBe(true);
  });

  it('flag on with en-US is false', () => {
    expect(traderDisclosureVisible({ traderDisclosure: true }, 'en-US')).toBe(false);
  });

  it('flag off with de-DE is false', () => {
    expect(traderDisclosureVisible({ traderDisclosure: false }, 'de-DE')).toBe(false);
  });

  it('flag off with en-US is false', () => {
    expect(traderDisclosureVisible({ traderDisclosure: false }, 'en-US')).toBe(false);
  });

  it('a null config and a null tag are false', () => {
    expect(traderDisclosureVisible(null, 'de-DE')).toBe(false);
    expect(traderDisclosureVisible({ traderDisclosure: true }, null)).toBe(false);
    expect(traderDisclosureVisible(null, null)).toBe(false);
  });
});

// ═══════════════════════════════════════════════════════
// THE TEXT
// ═══════════════════════════════════════════════════════

describe('disclosure text', () => {
  it('heading is exactly "Trader information"', () => {
    expect(TRADER_DISCLOSURE_HEADING).toBe('Trader information');
  });

  it('lines contain PathoMnemonic and the support email', () => {
    const joined = TRADER_DISCLOSURE_LINES.join('\n');
    expect(joined).toContain('PathoMnemonic');
    expect(joined).toContain('patho.mnemonic1@gmail.com');
  });

  it('the Address and Phone lines are exactly the bracketed placeholders', () => {
    expect(TRADER_DISCLOSURE_LINES[3]).toBe('Address: [Trader address, to be added by the owner before this notice is switched on]');
    expect(TRADER_DISCLOSURE_LINES[4]).toBe('Phone: [Trader phone number, to be added by the owner before this notice is switched on]');
  });

  it('no line contains a digit sequence of seven or more digits', () => {
    TRADER_DISCLOSURE_LINES.forEach((line) => {
      expect(/\d{7,}/.test(line)).toBe(false);
    });
  });
});
