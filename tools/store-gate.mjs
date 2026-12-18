#!/usr/bin/env node
/**
 * store-gate.mjs — verify a built artifact (AAB, APK, IPA) or dist directory
 * contains every feature the store listing, products and paywall promise.
 *
 *   node tools/store-gate.mjs dist
 *   node tools/store-gate.mjs build/ios/ipa/App.ipa
 *   node tools/store-gate.mjs android/app/build/outputs/bundle/release/app-release.aab
 *
 * FAIL lines stop the release (exit 1); WARN lines are things to look at.
 *
 * Environment:
 *   STORE_GATE_PERSONAL_NAME  — when set, the artifact is scanned for that name
 *                                and the build fails if it appears (the name is
 *                                never printed). When unset the check is skipped
 *                                with a WARN.
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import JSZip from 'jszip';

// ── The eight verified product IDs ──────────────────────────────────────────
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

// ── The 15 languages ────────────────────────────────────────────────────────
var LANGUAGES = [
  { code: 'en', name: 'English' },
  { code: 'es', name: 'Spanish' },
  { code: 'fr', name: 'French' },
  { code: 'de', name: 'German' },
  { code: 'it', name: 'Italian' },
  { code: 'pt', name: 'Portuguese' },
  { code: 'nl', name: 'Dutch' },
  { code: 'sv', name: 'Swedish' },
  { code: 'pl', name: 'Polish' },
  { code: 'ru', name: 'Russian' },
  { code: 'ja', name: 'Japanese' },
  { code: 'ko', name: 'Korean' },
  { code: 'zh', name: 'Mandarin Chinese' },
  { code: 'ar', name: 'Arabic' },
  { code: 'hi', name: 'Hindi' }
];

// ── The verified Supabase host ──────────────────────────────────────────────
var SUPABASE_HOST = 'https://replaqmcwynrxclunkck.supabase.co';

// ── Helpers ─────────────────────────────────────────────────────────────────

/** Walk a directory tree, returning all file paths. */
function walk(dir, out) {
  out = out || [];
  readdirSync(dir).forEach(function (n) {
    var p = join(dir, n);
    if (statSync(p).isDirectory()) walk(p, out); else out.push(p);
  });
  return out;
}

/** Read all text files from a dist directory into a single concatenated string
 *  and also return per-file content for checks that need it. */
var TEXT_EXT = ['.js', '.html', '.json', '.webmanifest', '.txt', '.css', '.svg', '.xml'];

function readDistTexts(dir) {
  var files = walk(dir);
  var texts = [];
  var perFile = [];
  files.forEach(function (f) {
    if (TEXT_EXT.indexOf(extname(f)) >= 0) {
      var content = readFileSync(f, 'utf8');
      texts.push(content);
      perFile.push({ path: f, content: content });
    }
  });
  return { all: texts.join('\n'), perFile: perFile };
}

/** Given a JSZip instance, find the web-bundle prefix (assets/public/ for Android,
 *  Payload/X.app/public/ for iOS). Returns the prefix string or null. */
function findWebBundlePrefix(zip) {
  var names = Object.keys(zip.files);
  // Android: assets/public/
  if (names.some(function (n) { return n.startsWith('assets/public/'); })) {
    return 'assets/public/';
  }
  // iOS: Payload/<Something>.app/public/
  for (var i = 0; i < names.length; i++) {
    var m = /^(Payload\/[^/]+\.app\/public\/)/.exec(names[i]);
    if (m) return m[1];
  }
  return null;
}

/** Read all text entries under a prefix from a loaded zip. Returns same shape as readDistTexts. */
async function readZipTexts(zip, prefix) {
  var texts = [];
  var perFile = [];
  var entries = [];
  zip.forEach(function (path, entry) {
    if (!entry.dir && path.startsWith(prefix) && TEXT_EXT.indexOf(extname(path)) >= 0) {
      entries.push({ path: path, entry: entry });
    }
  });
  for (var i = 0; i < entries.length; i++) {
    var content = await entries[i].entry.async('string');
    texts.push(content);
    perFile.push({ path: entries[i].path, content: content });
  }
  return { all: texts.join('\n'), perFile: perFile };
}

// ── The six checks ──────────────────────────────────────────────────────────

function checkProductIds(allText, fails) {
  PRODUCT_IDS.forEach(function (id) {
    if (allText.indexOf(id) < 0) {
      fails.push('missing product ID: ' + id);
    }
  });
}

/**
 * Language presence check. Vite emits one chunk per language as
 * words-<code>-<hash>.js (from the manualChunks config in vite.config.js).
 * That chunk filename is the only reliable signal that the language's word
 * table shipped. Bare two-letter codes are not evidence (they occur
 * everywhere), and the language name string in the main bundle is metadata
 * that survives even when the table is removed, so it must not be used as
 * a fallback.
 *
 * For a dist directory we check filenames; for a zip we check entry names.
 */
function checkLanguages(perFile, fails) {
  LANGUAGES.forEach(function (lang) {
    var chunkPattern = 'words-' + lang.code;
    var found = perFile.some(function (f) {
      var normalized = f.path.split('\\').join('/');
      var basename = normalized.split('/').pop() || '';
      // matches words-en-AbCd1234.js or words-en.js
      return basename.indexOf(chunkPattern) === 0 && basename.endsWith('.js');
    });
    if (!found) {
      fails.push('missing language: ' + lang.code + ' (' + lang.name + ')');
    }
  });
}

/**
 * Supabase host check. The verified host must be present. No *other*
 * *.supabase.co host may appear.
 *
 * The app ships the literal string YOUR_SUPABASE_URL as a runtime sentinel
 * (js/leaderboard.js, js/pushshare.js, js/analytics/backend.js) even in a
 * correctly configured build, so its presence is not an error. An
 * unconfigured build is already caught by the verified host being absent.
 */
function checkSupabaseHost(allText, fails) {
  if (allText.indexOf(SUPABASE_HOST) < 0) {
    fails.push('the verified Supabase host (' + SUPABASE_HOST + ') was not found in the artifact');
  }
  // Check for any other *.supabase.co host
  var hostRe = /https?:\/\/[a-z0-9-]+\.supabase\.co/gi;
  var match;
  while ((match = hostRe.exec(allText)) !== null) {
    if (match[0] !== SUPABASE_HOST) {
      fails.push('unexpected Supabase host found: ' + match[0] + ' (only ' + SUPABASE_HOST + ' is allowed)');
      break;
    }
  }
}

/**
 * DeepL check: case-insensitive, word-bounded. Must not trip on "deeply"
 * or "DeepLink" / "handleDeepLink" / "pendingDeepLink".
 */
function checkDeepL(allText, fails) {
  var re = /deepl/gi;
  var match;
  while ((match = re.exec(allText)) !== null) {
    var start = match.index;
    var end = start + 5; // length of "deepl"
    var after = allText.slice(end, end + 4).toLowerCase();
    // "deeply" — the character after "deepl" is "y"
    if (after.charAt(0) === 'y') continue;
    // "deeplink" / "DeepLink" — after "deepl" comes "ink" or "i"
    if (after.startsWith('ink') || after.startsWith('i')) continue;
    // Check word boundary before: the character before must be non-word or start of string
    if (start > 0) {
      var before = allText.charAt(start - 1);
      if (/\w/.test(before)) continue; // part of a larger word
    }

    fails.push('DeepL reference found in the artifact');
    return; // one failure is enough
  }
}

function checkOperatorName(allText, fails) {
  if (allText.indexOf('PathoMnemonic') < 0) {
    fails.push('the operator name "PathoMnemonic" was not found in the artifact');
  }
}

// ── Exported checker ────────────────────────────────────────────────────────

/**
 * @param {string[]} targets — paths to AAB/APK/IPA files and/or dist directories
 * @param {{env?: object}} [opts] — optional overrides (env for testing)
 * @returns {Promise<{fails: string[], warns: string[], info: string[]}>}
 */
export async function storeGate(targets, opts) {
  var fails = [];
  var warns = [];
  var info = [];
  var env = (opts && opts.env) || process.env;

  if (!targets || !targets.length) {
    fails.push('no artifact or dist path provided');
    return { fails: fails, warns: warns, info: info };
  }

  for (var t = 0; t < targets.length; t++) {
    var target = targets[t];

    if (!existsSync(target)) {
      fails.push(target + ' does not exist');
      continue;
    }

    var isDir = statSync(target).isDirectory();
    var allText;
    var perFile;

    if (isDir) {
      // Dist directory
      info.push('scanning dist directory: ' + target);
      var dist = readDistTexts(target);
      allText = dist.all;
      perFile = dist.perFile;
    } else {
      // Zip artifact (AAB / APK / IPA)
      info.push('scanning artifact: ' + target);
      var buf = readFileSync(target);
      var zip;
      try {
        zip = await JSZip.loadAsync(buf);
      } catch {
        fails.push(target + ' is not a valid zip file');
        continue;
      }
      var prefix = findWebBundlePrefix(zip);
      if (!prefix) {
        fails.push(target + ': could not find the Capacitor web bundle (expected assets/public/ or Payload/*.app/public/)');
        continue;
      }
      info.push('web bundle prefix: ' + prefix);
      var zipTexts = await readZipTexts(zip, prefix);
      allText = zipTexts.all;
      perFile = zipTexts.perFile;
    }

    if (!allText) {
      fails.push(target + ': no text content found in the web bundle');
      continue;
    }

    // Run the six checks
    checkProductIds(allText, fails);
    checkLanguages(perFile, fails);
    checkSupabaseHost(allText, fails);
    checkDeepL(allText, fails);
    checkOperatorName(allText, fails);

    // Personal name check uses env override for testability
    var personalName = env.STORE_GATE_PERSONAL_NAME;
    if (!personalName) {
      warns.push('STORE_GATE_PERSONAL_NAME is not set: the personal name check was not run');
    } else {
      if (allText.toLowerCase().indexOf(personalName.toLowerCase()) >= 0) {
        fails.push('the personal name (from STORE_GATE_PERSONAL_NAME) was found in the artifact');
      }
    }
  }

  return { fails: fails, warns: warns, info: info };
}

// ── CLI main ────────────────────────────────────────────────────────────────

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  var targets = process.argv.slice(2);
  if (!targets.length) {
    console.log('FAIL no artifact or dist path provided');
    console.log('Usage: node tools/store-gate.mjs <dist|artifact.aab|artifact.apk|artifact.ipa> [...]');
    process.exit(1);
  }
  storeGate(targets).then(function (r) {
    r.info.forEach(function (l) { console.log('INFO ' + l); });
    r.warns.forEach(function (l) { console.log('WARN ' + l); });
    r.fails.forEach(function (l) { console.log('FAIL ' + l); });
    console.log(r.fails.length ? 'Store gate FAILED' : 'Store gate passed' + (r.warns.length ? ' with warnings' : ''));
    process.exit(r.fails.length ? 1 : 0);
  }).catch(function (err) {
    console.log('FAIL unexpected error: ' + err.message);
    process.exit(1);
  });
}
