/**
 * trader.js — the DSA trader disclosure text and the one visibility rule.
 *
 * The disclosure is shown only when the remote config flag is on AND the
 * device locale carries an EU member state region subtag. Every other
 * combination returns false.
 *
 * The two bracketed placeholder lines (Address and Phone) are intentional:
 * the owner adds the real values before the notice is ever switched on.
 * No other address or phone text of any kind may appear in this file.
 */

import { isEuLocale } from './euconfig.js';

/** The heading shown above the disclosure lines. */
export var TRADER_DISCLOSURE_HEADING = 'Trader information';

/** The six disclosure lines, in order, word for word. */
export var TRADER_DISCLOSURE_LINES = [
  'Language Dash is provided by PathoMnemonic, a sole proprietorship.',
  'Name: PathoMnemonic',
  'Email: patho.mnemonic1@gmail.com',
  'Address: [Trader address, to be added by the owner before this notice is switched on]',
  'Phone: [Trader phone number, to be added by the owner before this notice is switched on]',
  'This notice is shown to players in the European Union under the Digital Services Act.'
];

/**
 * Returns true exactly when config is an object with traderDisclosure === true
 * AND isEuLocale(tag) is true. Every other combination returns false, including
 * a missing config, a missing tag, and a tag with no region.
 *
 * @param {*} config  the eu config section (from euConfig())
 * @param {*} tag     the device locale tag (from deviceLocaleTag())
 * @returns {boolean}
 */
export function traderDisclosureVisible(config, tag) {
  if (!config || typeof config !== 'object') return false;
  if (config.traderDisclosure !== true) return false;
  return isEuLocale(tag);
}
