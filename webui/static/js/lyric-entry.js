// lyric-entry.js — turning typed lyrics into syllables, one per note (stage 8.7).
//
// Pure text and commands; the box on the score is the editor's. A syllable is
// kept as the model keeps it, [text, goes on into the next]. Hanzi are split
// the way an `H:` line of jianpu-ly is (primitives.split_hanzi_lyrics): each
// takes a note of its own unless `_` joins it to the one before.

const HANZI = /[\u3400-\ua6ff]/;
const OPEN_QUOTES = '\u2018\u201c\u300a';
// 实测（.verify/lyric_chars.py）：数字被 LilyPond 当成时值吞掉，其余几个要么让字消失、要么整份谱出不了 PDF
const UNPRINTABLE = /[0-9"\\{}#$%*|]/g;

// jianpu-ly 的 fix_fullwidth 会把全角 ASCII 变回半角，所以全角的数字、符号同样印不出来，－＿ 同样是连字符和连接符
const FULLWIDTH = /[０-９＂＼｛｝＃＄％＊｜－＿]/g;

/** *text* without a leading verse number and the characters LilyPond cannot print in a lyric. */
export const printableLyric = (text) => text
  .replace(FULLWIDTH, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
  .replace(/^\s*\d+[.．]\s*/, '').replace(UNPRINTABLE, '');

/** Splits typed text into syllables: at spaces, after a hyphen, and before each hanzi or opening quote that follows a hanzi. */
export function splitLyrics(text) {
  const out = [];
  let word = '';
  let afterHanzi = false;
  const close = (hyphen) => { if (word) out.push([word, hyphen]); word = ''; afterHanzi = false; };
  for (const c of text) {
    if (/\s/.test(c)) close(false);
    else if (c === '-') close(true);
    else if (c === '_') afterHanzi = false;   // 与下一个汉字连在同一个音上；本身不印
    else {
      if (afterHanzi && (HANZI.test(c) || OPEN_QUOTES.includes(c))) close(false);
      if (HANZI.test(c)) afterHanzi = true;
      word += c;
    }
  }
  close(false);
  return out;
}

/** One note's syllable as it is typed: hanzi that share the note joined by `_`, so that splitLyrics() keeps them together. */
export function typedLyric(text) {
  return [...text].map((c, i, all) => (
    i && !OPEN_QUOTES.includes(all[i - 1]) && (HANZI.test(c) || OPEN_QUOTES.includes(c)) ? `_${c}` : c)).join('');
}

/**
 * The commands that put *syllables* on successive notes. *targets* are { ref, note } from the note being
 * typed under on; with no syllables, its own is taken away. What is there already needs no command.
 */
export function lyricCommands(targets, verse, syllables) {
  const wanted = syllables.length ? syllables : [null];
  return targets.slice(0, wanted.length).flatMap(({ ref, note }, i) => {
    const had = (note.lyrics || {})[verse] || null;
    const now = wanted[i];
    const same = had && now ? had[0] === now[0] && !!had[1] === now[1] : had === now;
    return same ? [] : [{ type: 'set_lyric', ref, verse, value: now }];
  });
}
