import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { storage } from '../../js/storage.js';
import { setNativePluginForTest } from '../../js/tts.js';
import { speakRevealedCard } from '../../js/uistudy.js';
import { setPair } from '../../js/lang/pair.js';
import { LANGUAGES } from '../../js/lang/languages.js';

describe('flashcardAutoSpeak setting', function () {
  beforeEach(function () {
    localStorage.clear();
    storage.data = null;
    storage.load();
  });

  afterEach(function () {
    setNativePluginForTest(null);
    localStorage.clear();
  });

  it('defaults to true on a fresh save', function () {
    expect(storage.get('flashcardAutoSpeak')).toBe(true);
  });

  it('round trips false and true through set then get', function () {
    storage.set('flashcardAutoSpeak', false);
    expect(storage.get('flashcardAutoSpeak')).toBe(false);
    storage.set('flashcardAutoSpeak', true);
    expect(storage.get('flashcardAutoSpeak')).toBe(true);
  });

  it('lives inside the saved object settings, not in a localStorage key of its own', function () {
    storage.set('flashcardAutoSpeak', false);
    var raw = JSON.parse(localStorage.getItem('langdash_save_v1'));
    expect(raw.settings.flashcardAutoSpeak).toBe(false);
  });
});

describe('speakRevealedCard', function () {
  var fakePlugin;

  beforeEach(function () {
    localStorage.clear();
    storage.data = null;
    storage.load();
    fakePlugin = { speak: vi.fn(async function () {}), stop: vi.fn(async function () {}) };
    setNativePluginForTest(fakePlugin);
  });

  afterEach(function () {
    setNativePluginForTest(null);
    localStorage.clear();
  });

  it('speaks the target word at rate 0.8 with the correct language tag', async function () {
    setPair('en', 'ja');
    var result = speakRevealedCard({ buzzwords: ['fever'] }, '熱');
    expect(result).toBe(true);
    await new Promise(function (r) { setTimeout(r, 0); });
    expect(fakePlugin.speak).toHaveBeenCalledTimes(1);
    var arg = fakePlugin.speak.mock.calls[0][0];
    expect(arg.text).toBe('熱');
    expect(arg.lang).toBe('ja-JP');
    expect(arg.rate).toBe(0.8);
  });

  it('speaks the correct voice tag for every one of the 15 languages', async function () {
    for (var i = 0; i < LANGUAGES.length; i++) {
      var lang = LANGUAGES[i];
      fakePlugin.speak.mockClear();
      var known = lang.code === 'en' ? 'es' : 'en';
      setPair(known, lang.code);
      speakRevealedCard({ buzzwords: ['test'] }, 'word');
      await new Promise(function (r) { setTimeout(r, 0); });
      expect(fakePlugin.speak).toHaveBeenCalledTimes(1);
      var arg = fakePlugin.speak.mock.calls[0][0];
      expect(arg.lang).toBe(lang.tts);
    }
  });

  it('returns false and does not speak when the setting is off', function () {
    setPair('en', 'es');
    storage.set('flashcardAutoSpeak', false);
    var result = speakRevealedCard({ buzzwords: ['hello'] }, 'hola');
    expect(result).toBe(false);
    expect(fakePlugin.speak).not.toHaveBeenCalled();
  });

  it('returns false and does not throw when no voice is available', function () {
    setNativePluginForTest(null);
    var real = window.speechSynthesis;
    Object.defineProperty(window, 'speechSynthesis', { value: undefined, configurable: true });
    var result = speakRevealedCard({ buzzwords: ['hello'] }, 'hola');
    expect(result).toBe(false);
    Object.defineProperty(window, 'speechSynthesis', { value: real, configurable: true });
  });

  it('returns false for an empty string answer', function () {
    setPair('en', 'es');
    var result = speakRevealedCard({ buzzwords: ['hello'] }, '');
    expect(result).toBe(false);
    expect(fakePlugin.speak).not.toHaveBeenCalled();
  });

  it('returns false for a null answer', function () {
    setPair('en', 'es');
    var result = speakRevealedCard({ buzzwords: ['hello'] }, null);
    expect(result).toBe(false);
    expect(fakePlugin.speak).not.toHaveBeenCalled();
  });
});
