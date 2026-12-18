import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import JSZip from 'jszip';
import { storeGate } from '../../tools/store-gate.mjs';

// ── Helpers ─────────────────────────────────────────────────────────────────

var PRODUCT_IDS = [
  'languagedash_pro_yearly',
  'languagedash_pro_monthly',
  'languagedash_pro_pass3m',
  'languagedash_pro_lifetime',
  'languagedash_library',
  'languagedash_tip_small',
  'languagedash_tip_medium',
  'languagedash_tip_large'
];

var LANGUAGE_CODES = ['en', 'es', 'fr', 'de', 'it', 'pt', 'nl', 'sv', 'pl', 'ru', 'ja', 'ko', 'zh', 'ar', 'hi'];
var LANGUAGE_NAMES = {
  en: 'English', es: 'Spanish', fr: 'French', de: 'German', it: 'Italian',
  pt: 'Portuguese', nl: 'Dutch', sv: 'Swedish', pl: 'Polish', ru: 'Russian',
  ja: 'Japanese', ko: 'Korean', zh: 'Mandarin Chinese', ar: 'Arabic', hi: 'Hindi'
};

var SUPABASE_HOST = 'https://replaqmcwynrxclunkck.supabase.co';

/** Build a minimal healthy dist directory fixture. */
function healthyDist(overrides) {
  var root = mkdtempSync(join(tmpdir(), 'sg-'));
  var dist = join(root, 'dist');
  mkdirSync(join(dist, 'assets'), { recursive: true });

  // The main bundle carries product IDs, the Supabase host, the operator name,
  // and the YOUR_SUPABASE_URL runtime sentinel (as the real app ships)
  var mainContent = PRODUCT_IDS.join('\n') + '\n';
  mainContent += SUPABASE_HOST + '\n';
  mainContent += 'PathoMnemonic\n';
  mainContent += 'var PLACEHOLDER="YOUR_SUPABASE_URL";\n';

  var files = {
    'assets/app-a1b2c3d4.js': mainContent,
    'terms.html': '<p>the agreement between you and PathoMnemonic, a sole proprietorship</p>'
  };

  // One words chunk per language
  LANGUAGE_CODES.forEach(function (code) {
    files['assets/words-' + code + '-x1y2z3.js'] = 'export default {code:"' + code + '"}';
  });

  // Apply overrides: null removes a file, string replaces content
  if (overrides) {
    Object.keys(overrides).forEach(function (key) {
      if (overrides[key] === null) {
        delete files[key];
      } else {
        files[key] = overrides[key];
      }
    });
  }

  Object.keys(files).forEach(function (f) {
    var full = join(dist, f);
    var dir = full.substring(0, full.lastIndexOf('/'));
    mkdirSync(dir, { recursive: true });
    writeFileSync(full, files[f]);
  });

  return { root: root, dist: dist };
}

/** Build a zip artifact (AAB-style with assets/public/ prefix) from a dist fixture. */
async function buildZipArtifact(distPath, outPath) {
  var zip = new JSZip();
  var fs = await import('node:fs');
  var path = await import('node:path');

  function addDir(dir, prefix) {
    fs.readdirSync(dir).forEach(function (name) {
      var full = path.join(dir, name);
      if (fs.statSync(full).isDirectory()) {
        addDir(full, prefix + name + '/');
      } else {
        zip.file(prefix + name, fs.readFileSync(full));
      }
    });
  }

  addDir(distPath, 'assets/public/');
  var buf = await zip.generateAsync({ type: 'nodebuffer' });
  writeFileSync(outPath, buf);
  return outPath;
}

// ── Tests ───────────────────────────────────────────────────────────────────

describe('store gate', () => {
  var savedEnv;

  beforeEach(() => {
    savedEnv = process.env.STORE_GATE_PERSONAL_NAME;
    delete process.env.STORE_GATE_PERSONAL_NAME;
  });

  afterEach(() => {
    if (savedEnv !== undefined) {
      process.env.STORE_GATE_PERSONAL_NAME = savedEnv;
    } else {
      delete process.env.STORE_GATE_PERSONAL_NAME;
    }
  });

  it('passes a healthy dist directory', async () => {
    var f = healthyDist();
    var r = await storeGate([f.dist], { env: {} });
    expect(r.fails).toEqual([]);
  });

  it('passes a healthy dist directory that ships the YOUR_SUPABASE_URL runtime sentinel', async () => {
    // The real app ships YOUR_SUPABASE_URL as a runtime sentinel in
    // js/leaderboard.js, js/pushshare.js and js/analytics/backend.js.
    // The gate must not fail on it.
    var f = healthyDist();
    var r = await storeGate([f.dist], { env: {} });
    expect(r.fails).toEqual([]);
    // Verify the sentinel is actually in the fixture
    var fs = await import('node:fs');
    var main = fs.readFileSync(join(f.dist, 'assets/app-a1b2c3d4.js'), 'utf8');
    expect(main).toContain('YOUR_SUPABASE_URL');
  });

  it('passes a healthy zip artifact', async () => {
    var f = healthyDist();
    var zipPath = join(f.root, 'app.aab');
    await buildZipArtifact(f.dist, zipPath);
    var r = await storeGate([zipPath], { env: {} });
    expect(r.fails).toEqual([]);
  });

  // ── Product ID checks ──────────────────────────────────────────────────

  it('fails naming a missing product ID', async () => {
    // Remove one product ID from the main bundle
    var mainContent = PRODUCT_IDS.filter(function (id) { return id !== 'languagedash_tip_medium'; }).join('\n') + '\n';
    mainContent += SUPABASE_HOST + '\nPathoMnemonic\n';

    var f = healthyDist({ 'assets/app-a1b2c3d4.js': mainContent });
    var r = await storeGate([f.dist], { env: {} });
    expect(r.fails.join('\n')).toContain('languagedash_tip_medium');
  });

  it('fails for each missing product ID individually', async () => {
    for (var i = 0; i < PRODUCT_IDS.length; i++) {
      var omitted = PRODUCT_IDS[i];
      var kept = PRODUCT_IDS.filter(function (id) { return id !== omitted; });
      var mainContent = kept.join('\n') + '\n' + SUPABASE_HOST + '\nPathoMnemonic\n';
      var f = healthyDist({ 'assets/app-a1b2c3d4.js': mainContent });
      var r = await storeGate([f.dist], { env: {} });
      expect(r.fails.some(function (line) { return line.indexOf(omitted) >= 0; }), 'expected failure for ' + omitted).toBe(true);
    }
  });

  // ── Language checks ───────────────────────────────────────────────────

  it('fails naming a missing language by code and English name when the chunk is removed', async () => {
    // Remove the Hindi words chunk only; the main bundle still has the name
    var f = healthyDist({ 'assets/words-hi-x1y2z3.js': null });
    var r = await storeGate([f.dist], { env: {} });
    var failText = r.fails.join('\n');
    expect(failText).toContain('hi');
    expect(failText).toContain('Hindi');
  });

  it('fails for each missing language individually (chunk removed)', async () => {
    for (var i = 0; i < LANGUAGE_CODES.length; i++) {
      var omittedCode = LANGUAGE_CODES[i];
      var omittedName = LANGUAGE_NAMES[omittedCode];

      var overrides = {};
      overrides['assets/words-' + omittedCode + '-x1y2z3.js'] = null;

      var f = healthyDist(overrides);
      var r = await storeGate([f.dist], { env: {} });
      expect(r.fails.some(function (line) {
        return line.indexOf(omittedCode) >= 0 && line.indexOf(omittedName) >= 0;
      }), 'expected failure naming ' + omittedCode + ' (' + omittedName + ')').toBe(true);
    }
  });

  // ── Supabase host checks ──────────────────────────────────────────────

  it('fails when the Supabase host is missing', async () => {
    var mainContent = PRODUCT_IDS.join('\n') + '\nPathoMnemonic\n';
    var f = healthyDist({ 'assets/app-a1b2c3d4.js': mainContent });
    var r = await storeGate([f.dist], { env: {} });
    expect(r.fails.join('\n')).toMatch(/supabase/i);
  });

  it('fails when another *.supabase.co host appears alongside the verified one', async () => {
    var mainContent = PRODUCT_IDS.join('\n') + '\n' + SUPABASE_HOST + '\nhttps://evil.supabase.co\nPathoMnemonic\n';
    var f = healthyDist({ 'assets/app-a1b2c3d4.js': mainContent });
    var r = await storeGate([f.dist], { env: {} });
    expect(r.fails.join('\n')).toMatch(/unexpected Supabase host/i);
  });

  it('does not fail on the YOUR_SUPABASE_URL placeholder when the verified host is also present', async () => {
    // This is the normal configured-build case: the verified host is there
    // AND the placeholder ships as a runtime sentinel
    var f = healthyDist();
    var r = await storeGate([f.dist], { env: {} });
    expect(r.fails).toEqual([]);
  });

  // ── DeepL checks ──────────────────────────────────────────────────────

  it('fails on a word-bounded DeepL reference', async () => {
    var mainContent = PRODUCT_IDS.join('\n') + '\n' + SUPABASE_HOST + '\nPathoMnemonic\n';
    mainContent += 'powered by DeepL translation\n';
    var f = healthyDist({ 'assets/app-a1b2c3d4.js': mainContent });
    var r = await storeGate([f.dist], { env: {} });
    expect(r.fails.join('\n')).toMatch(/DeepL/i);
  });

  it('does not trip on "deeply"', async () => {
    var mainContent = PRODUCT_IDS.join('\n') + '\n' + SUPABASE_HOST + '\nPathoMnemonic\n';
    mainContent += 'I am deeply grateful\n';
    var f = healthyDist({ 'assets/app-a1b2c3d4.js': mainContent });
    var r = await storeGate([f.dist], { env: {} });
    expect(r.fails.filter(function (l) { return /deepl/i.test(l); })).toEqual([]);
  });

  it('does not trip on "DeepLink", "handleDeepLink" or "pendingDeepLink"', async () => {
    var mainContent = PRODUCT_IDS.join('\n') + '\n' + SUPABASE_HOST + '\nPathoMnemonic\n';
    mainContent += 'var DeepLink = handleDeepLink(pendingDeepLink);\n';
    var f = healthyDist({ 'assets/app-a1b2c3d4.js': mainContent });
    var r = await storeGate([f.dist], { env: {} });
    expect(r.fails.filter(function (l) { return /deepl/i.test(l); })).toEqual([]);
  });

  // ── Operator name check ───────────────────────────────────────────────

  it('fails when the operator name is missing', async () => {
    var mainContent = PRODUCT_IDS.join('\n') + '\n' + SUPABASE_HOST + '\n';
    var f = healthyDist({
      'assets/app-a1b2c3d4.js': mainContent,
      'terms.html': '<p>the agreement between you and SomeOtherName</p>'
    });
    var r = await storeGate([f.dist], { env: {} });
    expect(r.fails.join('\n')).toMatch(/PathoMnemonic/);
  });

  // ── Personal name check ───────────────────────────────────────────────

  it('warns (does not fail) when STORE_GATE_PERSONAL_NAME is unset', async () => {
    var f = healthyDist();
    var r = await storeGate([f.dist], { env: {} });
    expect(r.fails).toEqual([]);
    expect(r.warns.join('\n')).toMatch(/STORE_GATE_PERSONAL_NAME/);
  });

  it('fails when the personal name is found and the variable is set', async () => {
    var mainContent = PRODUCT_IDS.join('\n') + '\n' + SUPABASE_HOST + '\nPathoMnemonic\n';
    mainContent += 'Created by John Testname\n';
    var f = healthyDist({ 'assets/app-a1b2c3d4.js': mainContent });
    var r = await storeGate([f.dist], { env: { STORE_GATE_PERSONAL_NAME: 'John Testname' } });
    expect(r.fails.join('\n')).toMatch(/personal name/i);
    // The failure line must NOT print the actual name
    expect(r.fails.join('\n')).not.toContain('John Testname');
  });

  it('passes when the personal name is set but not found in a healthy build', async () => {
    var f = healthyDist();
    var r = await storeGate([f.dist], { env: { STORE_GATE_PERSONAL_NAME: 'John Testname' } });
    expect(r.fails).toEqual([]);
  });

  // ── Edge cases ────────────────────────────────────────────────────────

  it('fails when given a nonexistent path', async () => {
    var r = await storeGate(['/tmp/does-not-exist-sg-test'], { env: {} });
    expect(r.fails.join('\n')).toMatch(/does not exist/);
  });

  it('fails when given no targets', async () => {
    var r = await storeGate([], { env: {} });
    expect(r.fails.join('\n')).toMatch(/no artifact/i);
  });
});
