// Morse code table, text tokenizer, timing and tone synthesis.
// Same rules as the Mac and Windows apps (Sources/Shared/Morse.swift and Audio.swift).

export const TABLE = {
  A: '.-', B: '-...', C: '-.-.', D: '-..', E: '.', F: '..-.', G: '--.', H: '....', I: '..', J: '.---', K: '-.-', L: '.-..',
  M: '--', N: '-.', O: '---', P: '.--.', Q: '--.-', R: '.-.', S: '...', T: '-', U: '..-', V: '...-', W: '.--', X: '-..-',
  Y: '-.--', Z: '--..',
  0: '-----', 1: '.----', 2: '..---', 3: '...--', 4: '....-', 5: '.....', 6: '-....', 7: '--...', 8: '---..', 9: '----.',
  '.': '.-.-.-', ',': '--..--', '?': '..--..', '/': '-..-.', '=': '-...-', '-': '-....-', ':': '---...', "'": '.----.',
  '(': '-.--.', ')': '-.--.-', '"': '.-..-.', '@': '.--.-.', '+': '.-.-.', '!': '-.-.--', ';': '-.-.-.', '&': '.-...',
};

/** Prosigns written in angle brackets in the text, e.g. <SK> or <AR>. */
export const PROSIGNS = {
  AR: '.-.-.', SK: '...-.-', BT: '-...-', KN: '-.--.', AS: '.-...', BK: '-...-.-', SOS: '...---...', HH: '........',
};

export const START_SIGNAL = '-.-.-';
export const END_SIGNAL = '.-.-.';

/**
 * Puts the starting signal before the tokens and the ending signal after them, each a
 * word space away. They cover no text, so nothing extra is highlighted.
 */
export function withSignals(tokens) {
  if (!tokens.length) return tokens;
  const s = tokens[0].start, e = tokens[tokens.length - 1].end;
  return [
    { pattern: START_SIGNAL, start: s, end: s, signal: true }, { pattern: null, start: s, end: s },
    ...tokens,
    { pattern: null, start: e, end: e }, { pattern: END_SIGNAL, start: e, end: e, signal: true },
  ];
}
/** True for a character of the text, not a word space or the starting or ending signal. */
export const isText = (t) => t.pattern !== null && !t.signal;

/** Pattern → text, for decoding. */
export const REVERSE = (() => {
  const r = {};
  for (const [p, code] of Object.entries(PROSIGNS)) r[code] = `<${p}>`;
  for (const [c, code] of Object.entries(TABLE)) r[code] = c;
  return r;
})();

// Teaching orders, as used by the original Windows program.
export const HOWARD = 'q7zg098o1jpwlram6bxdyckn23fu45vhsite.,?/';
export const KOCH = 'kmrsuaptlowi.njef0y,vg5/q9zh38b?427c1d6x';
export const ALPHANUM = 'abcdefghijklmnopqrstuvwxyz1234567890.,?/';
export const TEACH_NAMES = ['Howard', 'Koch', 'Alpha/Num', 'Custom'];

export const pattern = (s) => TABLE[s.toUpperCase()] ?? null;

/** Unique, sendable characters of a teaching string, upper-cased. */
export function sequence(s) {
  const out = [];
  for (const ch of s.toUpperCase()) if (pattern(ch) && !out.includes(ch)) out.push(ch);
  return out;
}

/**
 * Splits text into sendable units: characters (with their dot-dash pattern) and word
 * spaces (pattern null). Each token remembers where it came from in the text.
 */
export function tokenize(text, from = 0) {
  const tokens = [];
  let i = Math.max(0, Math.min(from, text.length));
  const isSym = (t) => t && t.pattern !== null;
  while (i < text.length) {
    const s = text[i];
    if (s === '<') {
      const close = text.indexOf('>', i + 1);
      if (close > i && close - i <= 9) {
        const p = PROSIGNS[text.slice(i + 1, close).toUpperCase()];
        if (p) { tokens.push({ pattern: p, start: i, end: close + 1 }); i = close + 1; continue; }
      }
    }
    if (/\s/.test(s)) {
      if (isSym(tokens[tokens.length - 1])) tokens.push({ pattern: null, start: i, end: i + 1 });
    } else {
      const p = pattern(s);
      if (p) tokens.push({ pattern: p, start: i, end: i + 1 });
    }
    i++;
  }
  if (tokens.length && !isSym(tokens[tokens.length - 1])) tokens.pop();
  return tokens;
}

/** Timing and tone parameters for generating Morse audio. */
export class Keying {
  constructor({ charWPM = 18, textWPM = 10, frequency = 700, riseMs = 5, harmonics = 0, square = false } = {}) {
    Object.assign(this, { charWPM, textWPM, frequency, riseMs, harmonics, square });
  }
  get dit() { return 1.2 / this.charWPM; }
  /** One spacing unit between characters and words; stretched for Farnsworth spacing. */
  get spacingUnit() {
    const c = this.charWPM, s = Math.min(this.textWPM, this.charWPM);
    if (s >= c) return this.dit;
    return (60 * c - 37.2 * s) / (s * c) / 19;
  }
  get charGap() { return 3 * this.spacingUnit; }
  get wordGap() { return 7 * this.spacingUnit; }
}

const AMPLITUDE = 0.6;

/** Sine wave, optionally with odd harmonics, or a band-limited square wave. */
function waveform(k, sampleRate) {
  const nyquistLimit = Math.floor(sampleRate / 2 / Math.max(k.frequency, 1));
  let parts = [[1, 1]];
  if (k.square) {
    parts = [];
    for (let m = 1; m <= Math.min(15, nyquistLimit); m += 2) parts.push([m, 1 / m]);
  } else if (k.harmonics > 0) {
    for (let h = 1; h <= k.harmonics; h++) if (2 * h + 1 <= nyquistLimit) parts.push([2 * h + 1, 0.5 / (h + 1)]);
  }
  const norm = k.square ? 1.2 * Math.PI / 4 : parts.reduce((a, p) => a + p[1], 0);
  return (theta) => { let v = 0; for (const [m, a] of parts) v += a * Math.sin(m * theta); return v / norm; };
}

/** Renders on/off segments [[on, seconds], …] to samples, with raised-cosine edges. */
export function render(segs, k, sampleRate, shaped = true) {
  const lengths = segs.map(([, d]) => Math.max(1, Math.round(d * sampleRate)));
  const out = new Float32Array(lengths.reduce((a, b) => a + b, 0));
  if (!k) return out;
  const w = 2 * Math.PI * k.frequency / sampleRate;
  const rise = k.riseMs / 1000 * sampleRate;
  const wave = waveform(k, sampleRate);
  let n = 0;
  segs.forEach(([on], si) => {
    const len = lengths[si];
    if (on) {
      const r = Math.max(1, Math.min(rise, len / 2));
      for (let j = 0; j < len; j++) {
        let env = 1;
        if (shaped) {
          if (j < r) env = 0.5 - 0.5 * Math.cos(Math.PI * j / r);
          else if (len - j < r) env = 0.5 - 0.5 * Math.cos(Math.PI * (len - j) / r);
        }
        out[n + j] = AMPLITUDE * env * wave(w * (n + j));
      }
    }
    n += len;
  });
  return out;
}

/** One character followed by `gapAfter` seconds of silence. */
export function character(p, gapAfter, k, sampleRate) {
  const segs = [];
  [...p].forEach((e, i) => {
    segs.push([true, e === '-' ? 3 * k.dit : k.dit]);
    if (i < p.length - 1) segs.push([false, k.dit]);
  });
  segs.push([false, gapAfter]);
  return render(segs, k, sampleRate);
}

export const silence = (d, sampleRate) => new Float32Array(Math.max(1, Math.round(Math.max(d, 0.001) * sampleRate)));
export const steadyTone = (k, sampleRate) =>
  render([[true, 1]], new Keying({ ...k, frequency: Math.round(k.frequency), riseMs: 0 }), sampleRate, false);
export const dits = (k, sampleRate) => render([[true, k.dit], [false, k.dit]], k, sampleRate);

/** Practice texts: files P0…P9, one text per line starting with ": ". */
export function parsePracticeTexts(files) {
  const all = [];
  for (const s of files) for (let line of s.split(/\r?\n/)) {
    line = line.trim();
    if (!line) continue;
    if (line.startsWith(':')) line = line.slice(1).trim();
    all.push(line);
  }
  return all;
}

/** 16-bit mono WAV file from float samples. */
export function wavBlob(samples, sampleRate) {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + samples.length * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true); v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); str(36, 'data');
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[i])) * 32767, true);
  return new Blob([buf], { type: 'audio/wav' });
}
