import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { charLength, cutText, limitLanguages, limits } from '../../src/limits.ts';

describe('cutting text to the database limits', () => {
  it('keeps a text at the limit as it is', () => {
    const s = 'a'.repeat(500);
    assert.equal(cutText(s, 500), s);
    const ja = '停'.repeat(500);
    assert.equal(cutText(ja, 500), ja);
  });

  it('cuts a text one over the limit and ends it in …', () => {
    const out = cutText('a'.repeat(501), 500);
    assert.equal(charLength(out), 500);
    assert.equal(out, `${'a'.repeat(499)}…`);
  });

  it('counts code points as the database does, not UTF-16 units or bytes', () => {
    // 𠮷 (U+20BB7) is one character in char_length, two UTF-16 units, four UTF-8 bytes.
    const s = '𠮷'.repeat(500);
    assert.equal(s.length, 1000);
    assert.equal(cutText(s, 500), s);
    const over = cutText(`${s}𠮷`, 500);
    assert.equal(charLength(over), 500);
    assert.ok(over.endsWith('𠮷…'), 'no half surrogate pair before the …');
    assert.ok(over.isWellFormed());
  });

  it('cuts Japanese text on a character boundary, never inside a kana with its combining mark', () => {
    // か + combining dakuten (U+3099) is one grapheme of two code points.
    const ga = 'が';
    const s = `${'あ'.repeat(3)}${ga}${'い'.repeat(5)}`; // 3 + 2 + 5 = 10 code points
    // Room for 4 code points before the …: あああ fits, が (2) would make 5.
    assert.equal(cutText(s, 5), 'あああ…');
    assert.equal(cutText(s, 6), `あああ${ga}…`);
    const name = '神戸市営バス三宮駅前ターミナル'.repeat(40); // 600 characters
    const cut = cutText(name, limits.name);
    assert.equal(charLength(cut), 500);
    assert.ok(cut.startsWith('神戸市営バス三宮駅前ターミナル'));
    assert.ok(cut.endsWith('…'));
  });

  it('adds no … when the limit leaves no room for it', () => {
    assert.equal(cutText('abc', 1), 'a');
    assert.equal(cutText('abc', 2), 'a…');
  });

  it('keeps at most 10 languages per name, ja and en first', () => {
    const many: Record<string, string> = {};
    for (const l of ['ko', 'zh-Hans', 'zh-Hant', 'fr', 'de', 'es', 'it', 'pt', 'th', 'vi', 'en', 'ja-Hrkt', 'ja']) many[l] = l;
    const { texts, dropped } = limitLanguages(many);
    assert.equal(Object.keys(texts).length, 10);
    for (const l of ['ja', 'en', 'ja-Hrkt', 'ko', 'zh-Hans']) assert.ok(l in texts, l);
    assert.deepEqual(dropped, ['pt', 'th', 'vi']);
    const few = { ja: '駅', en: 'Station' };
    assert.equal(limitLanguages(few).texts, few);
  });
});
