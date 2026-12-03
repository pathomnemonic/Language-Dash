/**
 * phrasecard.js — a shareable image of one word: the phrase card.
 *
 * Draws a 1080x1080 card on a canvas (no server, no external assets), in the same Paper Passport
 * style as the run result card (js/sharecard.js), then shares it through that card's share path.
 * The words on the card come from js/pushshare.js phraseCardData, so the text share and the image
 * can never drift apart.
 */

import { shareOrDownload } from './sharecard.js';

var W = 1080;
var H = 1080;

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

/**
 * @param {{phrase: string, translation: string, roman?: string, pairLabel: string, knownLabel: string}} data
 * @returns {Promise<Blob>}
 */
export function renderPhraseCard(data) {
  var canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  var ctx = canvas.getContext('2d');
  if (!ctx) return Promise.reject(new Error('Canvas unavailable'));

  var PAPER = '#F6EEDC', CARD = '#FFFBF2', INK = '#1B2A41', SOFT = '#4B5870', REDDEEP = '#B5341F', TEAL = '#0A7A78';
  var SERIF = '"Fraunces", "Iowan Old Style", "Palatino Linotype", Georgia, serif';
  var SANS = '"DM Sans", "Segoe UI", system-ui, sans-serif';
  ctx.fillStyle = PAPER;
  ctx.fillRect(0, 0, W, H);
  ctx.fillStyle = TEAL;
  ctx.fillRect(0, 0, W, 34);
  ctx.fillStyle = INK;
  ctx.fillRect(0, 34, W, 6);

  // the ticket
  ctx.fillStyle = INK;
  roundRect(ctx, 90, 190, W - 180, 620, 24);
  ctx.fill();
  ctx.fillStyle = CARD;
  roundRect(ctx, 80, 180, W - 180, 620, 24);
  ctx.fill();
  ctx.lineWidth = 6;
  ctx.strokeStyle = INK;
  roundRect(ctx, 80, 180, W - 180, 620, 24);
  ctx.stroke();

  ctx.textAlign = 'center';
  ctx.fillStyle = TEAL;
  ctx.font = '700 34px ' + SANS;
  ctx.fillText(('LEARNING ' + (data.pairLabel || '')).toUpperCase(), W / 2, 300);

  ctx.fillStyle = INK;
  ctx.font = '900 110px ' + SERIF;
  ctx.fillText(String(data.phrase || ''), W / 2, 470, W - 260);

  var y = 560;
  if (data.roman) {
    ctx.fillStyle = SOFT;
    ctx.font = 'italic 500 52px ' + SANS;
    ctx.fillText(String(data.roman), W / 2, y, W - 260);
    y += 110;
  }
  ctx.fillStyle = REDDEEP;
  ctx.font = '700 64px ' + SANS;
  ctx.fillText(String(data.translation || ''), W / 2, y + 40, W - 260);
  ctx.fillStyle = SOFT;
  ctx.font = '500 36px ' + SANS;
  ctx.fillText('in ' + (data.knownLabel || 'your language'), W / 2, y + 110);

  ctx.fillStyle = REDDEEP;
  ctx.font = '900 56px ' + SERIF;
  ctx.fillText('Language Dash', W / 2, 940);
  ctx.fillStyle = SOFT;
  ctx.font = 'italic 500 34px ' + SANS;
  ctx.fillText('Run the lexicon.', W / 2, 1000);

  return new Promise(function (resolve, reject) {
    canvas.toBlob(function (blob) {
      if (blob) resolve(blob); else reject(new Error('Could not encode image'));
    }, 'image/png');
  });
}

/**
 * Render and share a phrase card image (or save it where file sharing is unavailable).
 * @param {object} data phraseCardData output
 * @returns {Promise<'shared'|'downloaded'>}
 */
export function sharePhraseCard(data) {
  return renderPhraseCard(data).then(function (blob) { return shareOrDownload(blob); });
}
