/**
 * Between the model and the voice. Two jobs:
 *
 * 1. Clean: whatever the model writes is spoken, so strip what can't be said (markdown, bullets, emoji, brackets)
 *    and swap symbols for words.
 * 2. Phrase: hand the voice whole phrases, not word fragments. ElevenLabs decides intonation from the text it has; a
 *    trickle of two-word fragments makes the delivery lurch. We release text at a clause boundary (. ! ? , ; :), or
 *    once a long run has no punctuation, and the session also flushes on a short timer so the first words are never
 *    held back for long.
 */

const EMOJI = /[\p{Extended_Pictographic}\u{FE0F}\u{200D}]/gu;

export function cleanForSpeech(text: string): string {
  return text
    .replace(EMOJI, '')
    .replace(/\*\*|__|`+|#+\s?/g, '')
    .replace(/(^|\n)[ \t]*(?:[-*•]|\d+[.)])[ \t]+/g, '$1')
    .replace(/[[\]{}<>]/g, '')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s&\s/g, ' and ')
    .replace(/(\d)\s?%/g, '$1 percent')
    .replace(/\s—\s|\s–\s/g, ', ')
    .replace(/[—–]/g, ', ');
}

const CLAUSE_END = /[.!?…](?=\s)|[,;:](?=\s)|\n/g;
/** Long enough that a comma-split phrase still sounds natural. */
const MIN_PHRASE = 12;
const MAX_PHRASE = 140;

export class PhraseBuffer {
  /** Raw model text not yet spoken. Cleaning happens per phrase, so patterns that span tokens ("&", bullets) are caught. */
  private buf = '';

  /** Add model text; returns phrases ready to speak (possibly none). */
  push(delta: string): string[] {
    this.buf += delta;
    return this.take();
  }

  /** Release everything up to the last whole word (for the timer flush) or everything (end of reply). */
  flush(all: boolean): string {
    if (all) {
      const out = cleanForSpeech(this.buf);
      this.buf = '';
      return out;
    }
    const cut = this.buf.lastIndexOf(' ');
    if (cut <= 0) return '';
    const out = this.buf.slice(0, cut + 1);
    this.buf = this.buf.slice(cut + 1);
    return cleanForSpeech(out);
  }

  get pending() {
    return this.buf;
  }

  private take(): string[] {
    const out: string[] = [];
    for (;;) {
      let cut = -1;
      CLAUSE_END.lastIndex = 0;
      for (let m = CLAUSE_END.exec(this.buf); m; m = CLAUSE_END.exec(this.buf)) {
        const end = m.index + m[0].length;
        const strong = /[.!?…\n]/.test(m[0]);
        if (strong || end >= MIN_PHRASE) {
          cut = end;
          break;
        }
      }
      if (cut < 0 && this.buf.length > MAX_PHRASE) cut = this.buf.lastIndexOf(' ', MAX_PHRASE);
      if (cut <= 0) break;
      // Keep the space after the punctuation with the phrase, so the voice hears a natural gap.
      while (this.buf[cut] === ' ') cut++;
      const phrase = cleanForSpeech(this.buf.slice(0, cut));
      this.buf = this.buf.slice(cut);
      if (phrase.trim()) out.push(phrase);
    }
    return out;
  }
}

/** Rough speaking time, to know when the caller has heard the end of a reply (Twilio doesn't say). */
export function speakingMs(text: string, wordsPerSecond = 2.6): number {
  const words = text.trim().split(/\s+/).filter(Boolean).length;
  return Math.round((words / wordsPerSecond) * 1000) + 400;
}
