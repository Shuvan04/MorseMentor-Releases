// CW Studio: the Morse keyer (straight key or iambic paddles) and sending drills.
// A port of CWKeyer and KeyingDrill in Sources/Shared/CWStudio.swift.
import { REVERSE, pattern as patternOf } from './morse.js';

export const KEYER_MODES = ['Straight key', 'Iambic A', 'Iambic B'];

/**
 * Turns key presses into Morse code. A straight key: you time every dot and dash yourself.
 * Iambic paddles: the keyer times them; squeezing both paddles alternates dots and dashes.
 * What is keyed is decoded into characters as you go.
 */
export class CWKeyer {
  constructor(wpm = 18) {
    this.keyDown = false;
    this.ditHeld = false;
    this.dahHeld = false;
    this.morseText = '';
    this.decodedText = '';
    this.currentPattern = '';
    this._mode = 0;
    this._wpm = wpm;
    this.speedWPM = wpm;
    this.estDit = 1.2 / wpm;
    this.marks = [];
    this.downAt = 0;
    this.ditPaddle = false; this.dahPaddle = false;
    this.ditMemory = false; this.dahMemory = false;
    this.running = false;
    this.lastElement = null;
    this.squeezed = false;
    this.pattern = '';
    this.wordPending = false;
    this.generation = 0;
    // Hooks: onCharacter(pattern, text), onWordSpace(), onTone(on), onChange().
    this.onCharacter = null; this.onWordSpace = null; this.onTone = null; this.onChange = null;
    // Clock and scheduling: real time in the app, simulated time in the tests.
    this.now = () => performance.now() / 1000;
    this.schedule = (delay, work) => setTimeout(work, delay * 1000);
  }

  get mode() { return this._mode; }
  set mode(m) { if (m !== this._mode) { this._mode = m; this.resetKeying(); } }

  /** Speed of the iambic keyer, and the starting guess for a straight key. */
  get wpm() { return this._wpm; }
  set wpm(w) {
    this._wpm = w;
    if (this._mode !== 0) this.speedWPM = w;
    if (!this.marks.length) this.estDit = 1.2 / w;
    this.changed();
  }

  changed() { this.onChange?.(); }
  tone(on) { this.onTone?.(on); }

  clear() { this.morseText = ''; this.decodedText = ''; this.changed(); }

  resetKeying() {
    this.generation++;
    this.ditPaddle = this.dahPaddle = this.ditHeld = this.dahHeld = false;
    this.ditMemory = this.dahMemory = false;
    this.running = false;
    this.lastElement = null;
    if (this.keyDown) { this.keyDown = false; this.tone(false); }
    this.emitCharacter();
    this.speedWPM = this._mode === 0 ? 1.2 / this.estDit : this._wpm;
    this.changed();
  }

  // ---------------------------------------------------------------- straight key

  straightKey(down) {
    if (this._mode !== 0 || down === this.keyDown) return;
    const t = this.now();
    if (down) {
      this.generation++;
      this.keyDown = true;
      this.tone(true);
      this.downAt = t;
      this.changed();
      return;
    }
    this.keyDown = false;
    this.tone(false);
    const duration = t - this.downAt;
    if (duration >= 0.012) {   // shorter is contact bounce
      this.addElement(duration < 2 * this.estDit ? '.' : '-');
      this.learnSpeed(duration);
    }
    this.scheduleGapChecks(this.estDit, 0);
    this.changed();
  }

  /** Learns the sender's speed: dots and dashes form two groups (1 : 3). */
  learnSpeed(duration) {
    this.marks.push(duration);
    if (this.marks.length > 12) this.marks.shift();
    const sorted = [...this.marks].sort((a, b) => a - b);
    let estimate = null;
    if (sorted.length >= 2) {
      let bestRatio = 0, cut = 0;
      for (let i = 0; i < sorted.length - 1; i++) {
        const r = sorted[i + 1] / Math.max(sorted[i], 1e-6);
        if (r > bestRatio) { bestRatio = r; cut = i; }
      }
      if (bestRatio >= 1.8) {
        const dots = sorted.slice(0, cut + 1), dashes = sorted.slice(cut + 1);
        const avg = (v) => v.reduce((a, b) => a + b, 0) / v.length;
        estimate = (avg(dots) + avg(dashes) / 3) / 2;
      }
    }
    const sample = estimate ?? (duration < 2 * this.estDit ? duration : duration / 3);
    this.estDit = Math.min(Math.max(0.6 * this.estDit + 0.4 * sample, 0.03), 0.4);
    this.speedWPM = 1.2 / this.estDit;
  }

  // ---------------------------------------------------------------- iambic keyer

  paddle(dit, down) {
    if (this._mode === 0) return;
    if (dit) {
      if (down === this.ditPaddle) return;
      this.ditPaddle = this.ditHeld = down;
      if (down) this.ditMemory = true;
    } else {
      if (down === this.dahPaddle) return;
      this.dahPaddle = this.dahHeld = down;
      if (down) this.dahMemory = true;
    }
    if (this.ditPaddle && this.dahPaddle) this.squeezed = true;
    this.changed();
    if (down && !this.running) { this.running = true; this.nextElement(); }
  }

  nextElement() {
    const wantDit = this.ditPaddle || this.ditMemory;
    const wantDah = this.dahPaddle || this.dahMemory;
    let element;
    if (wantDit && wantDah) element = this.lastElement === '.' ? '-' : '.';
    else if (wantDit) element = '.';
    else if (wantDah) element = '-';
    else {
      this.running = false;
      this.lastElement = null;
      this.scheduleGapChecks(1.2 / this._wpm, 1);
      return;
    }
    // Memory only counts presses made while an element is sounding.
    this.ditMemory = this.dahMemory = false;
    this.squeezed = this.ditPaddle && this.dahPaddle;
    this.lastElement = element;
    this.generation++;
    const dit = 1.2 / this._wpm;
    this.keyDown = true;
    this.tone(true);
    this.changed();
    this.schedule(element === '.' ? dit : 3 * dit, () => {
      if (!this.running) return;
      this.keyDown = false;
      this.tone(false);
      this.addElement(element);
      // Mode B: if both paddles were squeezed during the element and are now released,
      // one more opposite element follows.
      if (this._mode === 2 && this.squeezed && !this.ditPaddle && !this.dahPaddle) {
        if (element === '.') this.dahMemory = true; else this.ditMemory = true;
      }
      this.changed();
      this.schedule(dit, () => { if (this.running) this.nextElement(); });
    });
  }

  // ---------------------------------------------------------------- characters

  addElement(e) {
    this.pattern += e;
    this.currentPattern = this.pattern;
  }

  /** A character ends after 2 dots of silence, a word after 6. */
  scheduleGapChecks(unit, elapsedDots) {
    const g = this.generation;
    this.schedule(Math.max(0, 2 - elapsedDots) * unit, () => {
      if (g === this.generation) { this.emitCharacter(); this.changed(); }
    });
    this.schedule(Math.max(0, 6 - elapsedDots) * unit, () => {
      if (g !== this.generation || !this.wordPending) return;
      this.wordPending = false;
      this.morseText += '/ ';
      this.decodedText += ' ';
      this.onWordSpace?.();
      this.changed();
    });
  }

  emitCharacter() {
    if (!this.pattern) return;
    const code = this.pattern;
    const text = REVERSE[code] ?? '*';
    this.pattern = '';
    this.currentPattern = '';
    this.morseText += code + ' ';
    this.decodedText += text;
    this.wordPending = true;
    this.onCharacter?.(code, text);
  }
}

// -------------------------------------------------------------------- drills

export const DRILL_KINDS = ['Letters', 'Numbers', 'Mixed', 'CW words', 'Callsigns'];
const WORDS = ['CQ', 'DE', 'TEST', 'QTH', 'RST', '599', '73', 'TNX', 'FB', 'OM', 'ES', 'HW', 'WX',
  'ANT', 'RIG', 'PSE', 'AGN', 'NAME', 'GM', 'GE', 'QSL', 'QRZ', 'CW', 'SOS', 'UR', 'FER', 'HR'];
const PREFIXES = ['VU2', 'VU3', 'W1', 'K6', 'G4', 'DL1', 'JA1', 'VK2', 'ZL1', 'F5', 'EA4', 'I2', 'PA3', 'ON4', 'OH2'];
const pick = (s) => s[Math.floor(Math.random() * s.length)];

/** Shows something to key (a character, word or callsign) and checks what was keyed. */
export class KeyingDrill {
  constructor() {
    this._kind = 0;
    this.target = '';
    this.position = 0;
    this.feedback = '';
    this.feedbackGood = true;
    this.completed = 0;
    this.rightChars = 0;
    this.wrongChars = 0;
    this.showHint = false;
    this._active = false;
    this.onChange = null;
    this.next();
  }

  get kind() { return this._kind; }
  set kind(k) { if (k !== this._kind) { this._kind = k; this.next(); } }
  get active() { return this._active; }
  set active(a) { const was = this._active; this._active = a; if (a && !was) this.next(); else this.changed(); }
  changed() { this.onChange?.(); }

  get accuracy() {
    const total = this.rightChars + this.wrongChars;
    return total === 0 ? 0 : Math.round(100 * this.rightChars / total);
  }

  get nextPattern() { return this.position < this.target.length ? patternOf(this.target[this.position]) ?? '' : ''; }

  next() {
    this.target = KeyingDrill.makeTarget(this._kind);
    this.position = 0;
    this.feedback = this._kind <= 2 ? 'Key the character shown.' : 'Key the word shown.';
    this.feedbackGood = true;
    this.changed();
  }

  static makeTarget(kind) {
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', digits = '0123456789';
    switch (kind) {
      case 0: return pick(letters);
      case 1: return pick(digits);
      case 2: return pick(letters + digits + '.,?/=');
      case 3: return pick(WORDS);
      default: {
        const n = 2 + Math.floor(Math.random() * 2);
        let s = pick(PREFIXES);
        for (let i = 0; i < n; i++) s += pick(letters);
        return s;
      }
    }
  }

  /** A character was keyed. */
  keyed(code, text) {
    if (!this._active || this.position >= this.target.length) return;
    const expected = this.target[this.position];
    if (text.toUpperCase() === expected) {
      this.rightChars++;
      this.position++;
      if (this.position === this.target.length) {
        this.completed++;
        this.feedback = `✓ ${this.target}  Well done!`;
        this.feedbackGood = true;
        const done = this.target;
        setTimeout(() => { if (this.target === done) this.next(); }, 900);
      } else {
        this.feedback = `✓ ${expected}`;
        this.feedbackGood = true;
      }
    } else {
      this.wrongChars++;
      this.feedback = `You keyed ${text} (${code}). ${expected} is ${patternOf(expected) ?? ''}`;
      this.feedbackGood = false;
    }
    this.changed();
  }

  resetScore() { this.completed = 0; this.rightChars = 0; this.wrongChars = 0; this.next(); }
}
