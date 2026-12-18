/**
 * euconfig.js — EU locale detection and the DSA trader disclosure config section.
 *
 * This module mirrors js/proconfig.js in shape. There is one deliberate difference:
 * sanitizeProConfig defaults enabled to true (Pro ships on), while sanitizeEuConfig
 * defaults traderDisclosure to false (the disclosure ships off). Only the literal
 * boolean true in the remote config file turns it on. The string "true", the number 1,
 * and every other value leave it off. This asymmetry is the heart of this build: the
 * disclosure is dormant until the owner edits the remote file.
 *
 * The region subtag of the device locale is a device language setting. It is not proof
 * of where the player lives, it is not a store territory, and a player in the EU whose
 * device is set to en-US will not see the disclosure. The language itself is never the
 * test: es-MX is not EU (Mexico), pt-BR is not EU (Brazil), and the taught languages
 * in js/lang/languages.js and the player's pair in js/lang/pair.js say what a player
 * is learning, not where they are, and must never be consulted for this. A tag with no
 * region subtag fails closed: the disclosure is not shown.
 */

/**
 * The 27 EU member state ISO 3166-1 alpha-2 country codes, frozen.
 */
export var EU_COUNTRY_CODES = Object.freeze([
  'AT', 'BE', 'BG', 'HR', 'CY', 'CZ',
  'DK', 'EE', 'FI', 'FR', 'DE', 'GR',
  'HU', 'IE', 'IT', 'LV', 'LT', 'LU',
  'MT', 'NL', 'PL', 'PT', 'RO', 'SK',
  'SI', 'ES', 'SE'
]);

/** @typedef {{traderDisclosure: boolean}} EuConfig */

/** @returns {EuConfig} a fresh default object (traderDisclosure is always false) */
export function defaultEuConfig() {
  return { traderDisclosure: false };
}

/**
 * Sanitize a raw eu config section. Only the literal boolean true turns
 * traderDisclosure on; every other value (including "true", 1, null,
 * undefined, missing key, wrong type) leaves it off.
 * @param {*} raw
 * @returns {EuConfig}
 */
export function sanitizeEuConfig(raw) {
  var out = defaultEuConfig();
  if (!raw || typeof raw !== 'object') return out;
  if (raw.traderDisclosure === true) out.traderDisclosure = true;
  return out;
}

/**
 * Extract the upper-case two-letter region subtag from a BCP 47 language tag.
 *
 * de-DE gives "DE", en-IE gives "IE", fr-FR gives "FR".
 * A bare language ("de"), a numeric region ("es-419"), an empty string,
 * a non-string, or anything unparseable all give null.
 *
 * @param {*} tag
 * @returns {string|null}
 */
export function regionOfLocale(tag) {
  if (typeof tag !== 'string' || !tag) return null;
  // BCP 47: language[-script][-region][-variant…]
  // Region is a two-letter alpha code. We split on hyphen or underscore
  // and look for the first two-letter all-alpha subtag after the initial
  // language subtag. Script subtags are four letters, so they are skipped.
  var parts = tag.split(/[-_]/);
  for (var i = 1; i < parts.length; i++) {
    if (/^[A-Za-z]{2}$/.test(parts[i])) {
      return parts[i].toUpperCase();
    }
  }
  return null;
}

/**
 * True exactly when the region subtag of the given locale tag is one of the
 * 27 EU member state codes.
 * @param {*} tag
 * @returns {boolean}
 */
export function isEuLocale(tag) {
  var region = regionOfLocale(tag);
  if (!region) return false;
  return EU_COUNTRY_CODES.indexOf(region) >= 0;
}

/**
 * Returns the device locale tag: navigator.language when a navigator with a
 * language string exists, else the first entry of navigator.languages when
 * that exists, else the empty string. Guarded with try/catch the way the
 * surrounding code guards browser globals, and never throws.
 * @returns {string}
 */
export function deviceLocaleTag() {
  try {
    if (typeof navigator !== 'undefined') {
      if (typeof navigator.language === 'string' && navigator.language) return navigator.language;
      if (navigator.languages && navigator.languages.length && typeof navigator.languages[0] === 'string') return navigator.languages[0];
    }
  } catch (e) { /* browser global not available */ }
  return '';
}
