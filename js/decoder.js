// Decodes Morse code from raw audio (microphone or file).
// A line-by-line port of Sources/Shared/MorseDecoder.swift; see that file for the reasoning
// behind each step. In short: sharp, steady tonal peaks are grouped into elements; a pitch
// only counts as Morse once several elements have been heard on it; the keying is then read
// at that exact pitch with thresholds that follow the signal's own level.
import { REVERSE } from './morse.js';

/** Real FFT power spectrum with a Hann window (radix-2, in place). */
class FFT {
  constructor(n) {
    this.n = n;
    this.window = new Float32Array(n);
    for (let i = 0; i < n; i++) this.window[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / n));
    this.re = new Float64Array(n);
    this.im = new Float64Array(n);
    this.out = new Float32Array(n / 2);
    this.rev = new Uint32Array(n);
    const bits = Math.log2(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r |= ((i >> b) & 1) << (bits - 1 - b);
      this.rev[i] = r;
    }
    this.cos = new Float64Array(n / 2);
    this.sin = new Float64Array(n / 2);
    for (let i = 0; i < n / 2; i++) { this.cos[i] = Math.cos(-2 * Math.PI * i / n); this.sin[i] = Math.sin(-2 * Math.PI * i / n); }
  }

  /** Power spectrum of the n samples ending at index `end` of x. */
  power(x, end) {
    const { n, re, im, rev, window } = this;
    const s = end - n;
    for (let i = 0; i < n; i++) { re[rev[i]] = x[s + i] * window[i]; im[rev[i]] = 0; }
    for (let size = 2; size <= n; size <<= 1) {
      const half = size >> 1, step = n / size;
      for (let i = 0; i < n; i += size) {
        for (let j = 0, k = 0; j < half; j++, k += step) {
          const tr = re[i + j + half] * this.cos[k] - im[i + j + half] * this.sin[k];
          const ti = re[i + j + half] * this.sin[k] + im[i + j + half] * this.cos[k];
          re[i + j + half] = re[i + j] - tr; im[i + j + half] = im[i + j] - ti;
          re[i + j] += tr; im[i + j] += ti;
        }
      }
    }
    const out = this.out;
    for (let k = 0; k < n / 2; k++) out[k] = re[k] * re[k] + im[k] * im[k];
    out[0] = 0;
    return out;
  }
}

const log10 = Math.log10;
const median = (v) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)];
const mean = (v) => v.reduce((a, b) => a + b, 0) / Math.max(v.length, 1);

/** Splits values into a short and a long group at the biggest jump in the sorted list. */
function split(values, minRatio, minCount = 1) {
  const s = [...values].sort((a, b) => a - b);
  if (s.length < 2 * minCount || s.length < 2) return null;
  let best = 0, bestRatio = 0;
  for (let i = minCount - 1; i < s.length - minCount; i++) {
    const r = s[i + 1] / Math.max(s[i], 1e-6);
    if (r > bestRatio) { bestRatio = r; best = i; }
  }
  if (bestRatio < minRatio) return null;
  return { short: s.slice(0, best + 1), long: s.slice(best + 1) };
}

export class MorseDecoder {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.minFreq = 300;
    this.maxFreq = 3000;
    this.sensitivity = 0.5;
    this.lockedFreq = null;
    this.candidateFreq = null;
    this.levelDB = 0;
    this.keyDown = false;
    this.wpm = 0;
    this.steadyTone = false;

    const pow2 = (sec) => 1 << Math.max(7, Math.round(Math.log2(sampleRate * sec)));
    this.nS = pow2(0.0107);
    this.nL = pow2(0.085);
    this.hop = Math.max(32, this.nS / 4);
    this.hopSec = this.hop / sampleRate;
    this.binS = sampleRate / this.nS;
    this.binL = sampleRate / this.nL;
    this.fftS = new FFT(this.nS);
    this.fftL = new FFT(this.nL);
    this.nM = 2 * this.nS;
    this.binM = sampleRate / this.nM;
    this.fftM = new FFT(this.nM);
    this.loM = Math.max(1, Math.floor(this.minFreq / this.binM) - 1);
    this.hiM = Math.min(this.nM / 2 - 2, Math.floor(this.maxFreq / this.binM) + 1);
    this.loS = Math.max(1, Math.floor(this.minFreq / this.binS) - 1);
    this.hiS = Math.min(this.nS / 2 - 2, Math.floor(this.maxFreq / this.binS) + 1);
    this.loL = Math.max(4, Math.floor(this.minFreq / this.binL));
    this.hiL = Math.min(this.nL / 2 - 5, Math.floor(this.maxFreq / this.binL));
    this.historyLen = Math.floor(8 / this.hopSec);
    this.shortCols = new Float32Array(this.historyLen * (this.hiS - this.loS + 1));
    this.midCols = new Float32Array(this.historyLen * (this.hiM - this.loM + 1));
    this.peaksHist = Array.from({ length: this.historyLen }, () => []);

    this.buffer = new Float32Array(0);
    this.consumed = 0;
    this.nextFrameEnd = this.nL;
    this.t = -1;

    this.segments = [];
    this.recentSegs = [];
    this.tracks = [];

    this.keyT = 0;
    this.keyedUntil = 0;
    this.lastLockFreq = 0;
    this.senders = new Map();
    this.peakLevel = -200;
    this.noiseLevel = -200;
    this.rawOn = false;
    this.markPeak = -200;
    this.endDrop = 10; this.onDrop = 9; this.offDrop = 12; this.agcDrop = 14;
    this.markStart = 0;
    this.heldMark = null;
    this.lastMarkEnd = 0;
    this.lastValid = 0;

    this.dit = 0.06;
    this.bias = 0;
    this.marks = [];
    this.intraGaps = [];
    this.charGaps = [];
    this.pattern = [];
    this.wordDone = true;
    this.pending = [];
    this.learning = false;
    this.held = [];
    this.sessionStart = 0;
    this.accepted = 0;
    this.refused = 0;
    this.badLocks = [];
    this.repeatTol = 5;
    this.learnCount = 16;
  }

  // ---------------------------------------------------------------- public

  /** Feeds samples; returns events: {pattern, text} for a character or {space: true}. */
  process(samples) {
    const merged = new Float32Array(this.buffer.length + samples.length);
    merged.set(this.buffer);
    merged.set(samples, this.buffer.length);
    this.buffer = merged;
    while (this.nextFrameEnd - this.consumed <= this.buffer.length) {
      this.step(this.nextFrameEnd - this.consumed);
      this.nextFrameEnd += this.hop;
    }
    const drop = this.nextFrameEnd - this.consumed - this.nL;
    if (drop > 0) { this.buffer = this.buffer.slice(drop); this.consumed += drop; }
    const out = this.pending;
    this.pending = [];
    return out;
  }

  flush() {
    if (this.lockedFreq !== null) while (this.keyT <= this.t) { this.keyStep(this.keyT); this.keyT++; }
    if (this.heldMark) { this.deliver(this.heldMark); this.heldMark = null; }
    this.finishLearning();
    this.emitChar();
    const out = this.pending;
    this.pending = [];
    return out;
  }

  get sens() { return Math.min(Math.max(this.sensitivity, 0), 1); }

  // ---------------------------------------------------------------- per time step

  step(e) {
    this.t++;
    const slot = this.t % this.historyLen;
    const pl = this.fftL.power(this.buffer, e);
    this.peaksHist[slot] = this.findPeaks(pl);

    const centre = e - this.nL / 2;
    const ps = this.fftS.power(this.buffer, centre + this.nS / 2);
    const band = this.hiS - this.loS + 1;
    for (let k = 0; k < band; k++) this.shortCols[slot * band + k] = ps[this.loS + k];
    const pm = this.fftM.power(this.buffer, centre + this.nM / 2);
    const bandM = this.hiM - this.loM + 1;
    for (let k = 0; k < bandM; k++) this.midCols[slot * bandM + k] = pm[this.loM + k];

    this.trackSegments();
    this.manageLock();
    if (this.lockedFreq !== null) {
      while (this.keyT <= this.t - this.lookahead) { this.keyStep(this.keyT); this.keyT++; }
      this.keyedUntil = this.keyT;
    } else {
      this.levelDB = 0;
      this.keyDown = false;
    }
  }

  findPeaks(p) {
    const { loL, hiL, binL } = this;
    const slice = Array.from(p.subarray(loL, hiL + 1)).sort((a, b) => a - b);
    const med = Math.max(slice[Math.floor(slice.length / 2)], 1e-20);
    const snrMin = 20 - 8 * this.sens;
    const sharpMin = 0.86 - 0.08 * this.sens;
    const found = [];
    for (let k = loL; k <= hiL; k++) {
      if (p[k] > p[k - 1] && p[k] >= p[k + 1] && 10 * log10(p[k] / med) >= snrMin) found.push([k, p[k]]);
    }
    found.sort((a, b) => b[1] - a[1]);
    const peaks = [];
    for (const [k] of found.slice(0, 24)) {
      if (peaks.length >= 6) break;
      let near = 0, wide = 0;
      for (let j = k - 1; j <= k + 1; j++) near += p[j];
      for (let j = k - 4; j <= k + 4; j++) wide += p[j];
      if (near / Math.max(wide, 1e-20) < sharpMin) continue;
      const a = Math.log(Math.max(p[k - 1], 1e-20)), b = Math.log(Math.max(p[k], 1e-20)), c = Math.log(Math.max(p[k + 1], 1e-20));
      const d = a - 2 * b + c;
      const delta = d === 0 ? 0 : Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / d));
      peaks.push({ freq: (k + delta) * binL, snr: 10 * log10(p[k] / med) });
    }
    return peaks;
  }

  // ---------------------------------------------------------------- segments and tracks

  get trackTol() { return Math.max(15, 1.5 * this.binL); }

  trackSegments() {
    const t = this.t;
    const used = this.segments.map(() => false);
    for (const pk of this.peaksHist[t % this.historyLen]) {
      const i = this.segments.findIndex((s, idx) => !used[idx] && Math.abs(s.freqs[s.freqs.length - 1] - pk.freq) <= this.binL);
      if (i >= 0) {
        this.segments[i].freqs.push(pk.freq);
        this.segments[i].snrs.push(pk.snr);
        this.segments[i].last = t;
        used[i] = true;
      } else {
        this.segments.push({ freqs: [pk.freq], snrs: [pk.snr], start: t, last: t });
        used.push(true);
      }
    }
    let steady = false;
    const keep = [];
    for (const s of this.segments) {
      const dur = (s.last - s.start + 1) * this.hopSec;
      if (s.last < t - 2) this.finishSegment(s, dur); else { keep.push(s); if (dur > 2.5) steady = true; }
    }
    this.segments = keep;
    this.steadyTone = steady;
    const horizon = t - Math.floor(4 / this.hopSec);
    this.recentSegs = this.recentSegs.filter((r) => r.end >= horizon);
    for (const tr of this.tracks) {
      const idx = tr.times.map((v, i) => i).filter((i) => tr.times[i] >= horizon);
      tr.times = idx.map((i) => tr.times[i]);
      tr.durs = idx.map((i) => tr.durs[i]);
    }
    this.tracks = this.tracks.filter((tr) => tr.times.length > 0);
    let best = null;
    for (const tr of this.tracks) if (!this.isHarmonic(tr) && (!best || tr.times.length > best.times.length)) best = tr;
    this.candidateFreq = best ? best.freq : null;
  }

  finishSegment(s, dur) {
    if (dur < 0.02 || dur > 2.5) return;
    const n = s.freqs.length;
    const inner = n >= 5 ? s.freqs.slice(Math.floor(n / 5), n - Math.floor(n / 5)) : s.freqs;
    const spread = Math.max(...inner) - Math.min(...inner);
    if (spread > 2.5) return;
    const f = mean(inner);
    const snr = Math.max(...s.snrs);
    this.recentSegs.push({ freq: f, start: s.start, end: s.last });
    const tr = this.tracks.find((x) => Math.abs(x.freq - f) <= this.repeatTol);
    if (tr) {
      tr.freq = 0.8 * tr.freq + 0.2 * f;
      tr.snr = 0.8 * tr.snr + 0.2 * snr;
      tr.times.push(s.last);
      tr.durs.push(dur);
    } else {
      this.tracks.push({ freq: f, times: [s.last], durs: [dur], firstStart: s.start, snr });
    }
  }

  get confirmCount() { return this.sens >= 0.34 ? 5 : 6; }
  get confirmSnr() { return 34 - 9 * this.sens; }

  isHarmonic(tr) {
    return this.tracks.some((base) => {
      if (!(base.freq < tr.freq * 0.9 && base.snr + 3 > tr.snr)) return false;
      const ratio = tr.freq / base.freq, m = Math.round(ratio);
      return m >= 2 && Math.abs(ratio - m) <= 0.02 * m;
    });
  }

  isChord(tr) {
    const mine = this.recentSegs.filter((r) => Math.abs(r.freq - tr.freq) <= this.repeatTol);
    if (mine.length < 3) return false;
    const slack = Math.floor(0.03 / this.hopSec);
    const together = mine.filter((m) => this.recentSegs.some((o) =>
      Math.abs(o.freq - tr.freq) > this.trackTol && !this.related(o.freq, tr.freq)
      && Math.abs(o.start - m.start) <= slack && Math.abs(o.end - m.end) <= slack));
    return together.length * 2 >= mine.length;
  }

  related(a, b) {
    const r = Math.max(a, b) / Math.min(a, b), m = Math.round(r);
    return m >= 2 && Math.abs(r - m) <= 0.02 * m;
  }

  recentlyActive(tr) {
    const last = tr.times.length ? tr.times[tr.times.length - 1] : -1e6;
    return last > this.t - Math.floor(1.5 / this.hopSec);
  }

  // ---------------------------------------------------------------- locking

  manageLock() {
    const t = this.t;
    this.badLocks = this.badLocks.filter((b) => b.until >= t);
    const confirmed = this.tracks.filter((tr) =>
      tr.times.length >= this.confirmCount && tr.snr >= this.confirmSnr && Math.max(...tr.durs) >= 0.06
      && !this.isHarmonic(tr) && !this.isChord(tr) && !this.badLocks.some((b) => Math.abs(b.freq - tr.freq) <= this.trackTol));
    const lf = this.lockedFreq;
    if (lf !== null) {
      const tr = this.tracks.find((x) => Math.abs(x.freq - lf) <= this.trackTol);
      if (tr) this.lockedFreq = 0.95 * lf + 0.05 * tr.freq;
      const quiet = (t - this.lastValid) * this.hopSec;
      const lockSnr = tr ? tr.snr : 0;
      let other = null;
      for (const o of confirmed) {
        if (Math.abs(o.freq - lf) > this.trackTol && this.recentlyActive(o) && !this.related(o.freq, lf)
          && o.times.length >= this.confirmCount + 2 && o.snr >= lockSnr - 6 && (!other || o.snr > other.snr)) other = o;
      }
      if (!this.rawOn && !this.heldMark && (quiet > 6 || (other && quiet > 3))) {
        this.finishLearning();
        this.emitChar();
        if (!this.wordDone) { this.pending.push({ space: true }); this.wordDone = true; }
        this.lockedFreq = null;
        if (other) this.lock(other);
      }
    } else if (confirmed.length) {
      this.lock(confirmed.reduce((a, b) => (b.snr > a.snr ? b : a)));
    }
  }

  lock(tr) {
    const t = this.t;
    const samePitch = Math.abs(tr.freq - this.lastLockFreq) <= this.trackTol;
    const fresh = () => { this.marks = []; this.intraGaps = []; this.charGaps = []; this.dit = 0.06; this.bias = 0; };
    if (Math.abs(tr.freq - this.lastLockFreq) > this.trackTol) {
      if (this.lastLockFreq > 0) {
        this.senders.set(Math.floor(this.lastLockFreq), { dit: this.dit, bias: this.bias, marks: this.marks, intraGaps: this.intraGaps, charGaps: this.charGaps });
      }
      let saved = null;
      for (const [k, v] of this.senders) if (Math.abs(k - tr.freq) <= 4 * this.trackTol) { saved = v; break; }
      if (saved) Object.assign(this, { dit: saved.dit, bias: saved.bias, marks: saved.marks, intraGaps: saved.intraGaps, charGaps: saved.charGaps });
      else fresh();
    } else if ((t - this.lastValid) * this.hopSec > 60) {
      fresh();
    }
    this.lastLockFreq = tr.freq;
    this.lockedFreq = tr.freq;
    const start = Math.max(tr.firstStart - Math.floor(0.2 / this.hopSec), t - this.historyLen + 1, samePitch ? this.keyedUntil : 0, 0);
    const levels = [];
    for (let i = start; i <= t; i++) levels.push(this.level(i, tr.freq));
    levels.sort((a, b) => a - b);
    this.peakLevel = levels[Math.floor((levels.length - 1) * 0.95)];
    this.noiseLevel = levels[Math.floor((levels.length - 1) * 0.2)];
    this.rawOn = false;
    this.heldMark = null;
    this.lastMarkEnd = start;
    this.lastValid = t;
    this.wordDone = true;
    this.pattern = [];
    this.keyT = start;
    this.sessionStart = start;
    this.held = [];
    this.accepted = 0;
    this.refused = 0;
    this.learning = this.marks.length < this.learnCount;
  }

  get useMid() { return this.marks.length >= 8 && this.dit >= 0.05; }

  column(time) {
    if (this.useMid) {
      const band = this.hiM - this.loM + 1;
      return { cols: this.midCols, base: (time % this.historyLen) * band, band, bin: this.binM, lo: this.loM, offset: 20 * log10(this.nM) };
    }
    const band = this.hiS - this.loS + 1;
    return { cols: this.shortCols, base: (time % this.historyLen) * band, band, bin: this.binS, lo: this.loS, offset: 20 * log10(this.nS) };
  }

  level(time, freq) {
    const { cols, base, band, bin, lo, offset } = this.column(time);
    const k = Math.round(freq / bin) - lo;
    let p = 0;
    for (let j = Math.max(0, k - 1); j <= Math.min(band - 1, k + 1); j++) p += cols[base + j];
    return 10 * log10(Math.max(p, 1e-20)) - offset;
  }

  contrast(time, freq) {
    const { cols, base, band, bin, lo } = this.column(time);
    const k = Math.round(freq / bin) - lo;
    if (k < 0 || k >= band) return 0;
    let side = 0, n = 0;
    for (const j of [k - 4, k - 3, k + 3, k + 4]) if (j >= 0 && j < band) { side += cols[base + j]; n++; }
    const centre = cols[base + k] + 0.5 * Math.max(k > 0 ? cols[base + k - 1] : 0, k + 1 < band ? cols[base + k + 1] : 0);
    return 10 * log10(Math.max(centre, 1e-20) / Math.max(side / Math.max(n, 1), 1e-20));
  }

  dominance(time, freq) {
    const band = this.hiS - this.loS + 1;
    const base = (time % this.historyLen) * band;
    const k = Math.round(freq / this.binS) - this.loS;
    let near = 0, total = 0;
    for (let j = 0; j < band; j++) {
      const v = this.shortCols[base + j];
      total += v;
      if (Math.abs(j - k) <= 1) near += v;
    }
    return near / Math.max(total, 1e-20);
  }

  // ---------------------------------------------------------------- keyer

  keyStep(time) {
    const f = this.lockedFreq;
    if (f === null) return;
    const t = this.t;
    const l = this.level(time, f);
    const c = this.contrast(time, f);
    const floor = this.noiseLevel + (10 - 4 * this.sens);
    const onThr = Math.max(floor, this.peakLevel - this.onDrop);
    const offThr = Math.max(floor - 2, this.peakLevel - this.offDrop);
    const back = Math.floor(0.01 / this.hopSec);
    const before = time - back > t - this.historyLen && time - back >= 0 ? this.level(time - back, f) : l;
    if (this.rawOn) {
      if (l > this.peakLevel) this.peakLevel = l;
      this.markPeak = Math.max(this.markPeak, l);
      if (l < offThr || l < this.markPeak - this.endDrop || c < 3) {
        if (c >= 3 && l >= Math.max(floor - 2, this.peakLevel - this.agcDrop) && l >= this.markPeak - this.agcDrop && this.holdsSteady(time, l, f)) {
          this.markPeak = l;
        } else {
          this.rawOn = false;
          this.rawOff(time);
        }
      }
    } else {
      this.noiseLevel += (l < this.noiseLevel ? 0.05 : 0.002) * (l - this.noiseLevel);
      if (c >= 6 && (l > onThr || (l - before > 8 && l > floor && l > this.peakLevel - 15))) {
        this.rawOn = true;
        this.markPeak = l;
        this.rawOnAt(time);
      }
    }
    this.peakLevel -= 3 * this.hopSec;
    if (this.peakLevel < this.noiseLevel + 12) this.peakLevel = this.noiseLevel + 12;
    this.levelDB = Math.max(0, l - this.noiseLevel);
    this.keyDown = this.rawOn;

    if (!this.rawOn && this.heldMark && (time - this.heldMark.end) * this.hopSec >= this.minGap) {
      const hm = this.heldMark;
      this.heldMark = null;
      this.deliver(hm);
    }
    if (!this.rawOn && !this.heldMark) this.checkGap(time);
  }

  holdsSteady(time, l, f) {
    const la = this.lookahead;
    if (time + la > this.t) return false;
    const future = [];
    for (let i = 1; i <= la; i++) future.push(this.level(time + i, f));
    const tail = future.slice(-Math.max(1, Math.floor(la / 3)));
    return mean(tail) >= l - 3 && Math.min(...future) >= l - 6;
  }

  get lookahead() { return Math.floor(0.06 / this.hopSec); }
  get minGap() { return Math.min(0.025, Math.max(0.008, 0.25 * this.dit)); }
  get minMark() { return Math.min(0.030, Math.max(0.010, 0.25 * this.dit)); }

  rawOnAt(time) {
    const hm = this.heldMark;
    if (hm && (time - hm.end) * this.hopSec < this.minGap) {
      this.markStart = hm.start;
    } else {
      if (hm) this.deliver(hm);
      this.markStart = time;
    }
    this.heldMark = null;
  }

  rawOff(time) {
    if ((time - this.markStart) * this.hopSec >= this.minMark) this.heldMark = { start: this.markStart, end: time };
  }

  deliver(m) {
    const f = this.lockedFreq;
    if (f === null) return;
    const t = this.t;
    const lagSlack = Math.floor(0.03 / this.hopSec);
    let support = 0;
    for (let time = m.start - lagSlack; time <= m.end + lagSlack; time++) {
      if (time >= 0 && time > t - this.historyLen && time <= t
        && this.peaksHist[time % this.historyLen].some((p) => Math.abs(p.freq - f) <= this.trackTol)) support++;
    }
    const len = m.end - m.start;
    let dominant = 0;
    if (len * this.hopSec < 0.08) {
      for (let time = m.start; time < Math.max(m.end, m.start + 1); time++) if (this.dominance(time, f) >= 0.5) dominant++;
    }
    if (!(support >= Math.max(3, Math.floor(len / 3)) || dominant * 10 >= Math.max(len, 1) * 6)) {
      this.refused++;
      this.checkBadLock();
      return;
    }
    this.accepted++;
    this.lastValid = t;
    this.timingMark(m.start, m.end);
  }

  checkBadLock() {
    const f = this.lockedFreq;
    const total = this.accepted + this.refused;
    if (f === null || total < 6 || this.refused * 10 < total * 6) return;
    this.badLocks.push({ freq: f, until: this.t + Math.floor(10 / this.hopSec) });
    if (this.learning) { this.held = []; this.learning = false; }
    this.pattern = [];
    this.lockedFreq = null;
    this.lastLockFreq = 0;
    this.heldMark = null;
    this.rawOn = false;
  }

  // ---------------------------------------------------------------- timing decoder

  timingMark(start, end, learnMarks = true) {
    const hop = this.hopSec;
    if (this.learning) {
      this.held.push({ start, end });
      this.marks.push((end - start) * hop);
      if (this.marks.length > 24) this.marks.shift();
      this.updateTiming();
      if (this.marks.length >= this.learnCount) this.finishLearning();
      return;
    }
    if (this.marks.length >= 10 && (end - start) * hop < 0.5 * (this.dit + this.bias)) return;
    const gap = (start - this.lastMarkEnd) * hop;
    const dur = (end - start) * hop;
    if (this.pattern.length && gap < this.charThreshold) {
      this.intraGaps.push(gap);
      if (this.intraGaps.length > 20) this.intraGaps.shift();
    } else if (this.pattern.length || !this.wordDone) {
      this.emitChar();
      if (gap < 3 && gap >= 2.5 * this.dit - this.bias && this.marks.length) {
        this.charGaps.push(gap);
        if (this.charGaps.length > 40) this.charGaps.shift();
      }
      if (!this.wordDone && gap > this.wordThreshold) this.pending.push({ space: true });
      this.wordDone = true;
    }
    this.pattern.push(dur);
    if (learnMarks) {
      this.marks.push(dur);
      if (this.marks.length > 24) this.marks.shift();
      this.updateTiming();
    }
    this.wordDone = false;
    this.lastMarkEnd = end;
  }

  finishLearning() {
    if (!this.learning) return;
    this.learning = false;
    this.intraGaps = [];
    this.charGaps = [];
    this.lastMarkEnd = this.sessionStart;
    this.pattern = [];
    this.wordDone = true;
    const elements = this.held;
    this.held = [];
    for (const e of elements) this.timingMark(e.start, e.end, false);
  }

  checkGap(time) {
    if (this.learning) return;
    const space = (time - this.lastMarkEnd) * this.hopSec;
    if (this.pattern.length && space > this.charThreshold + 0.5 * this.dit) this.emitChar();
    if (!this.pattern.length && !this.wordDone && space > Math.max(3, 2 * this.wordThreshold)) {
      this.pending.push({ space: true });
      this.wordDone = true;
    }
  }

  updateTiming() {
    let d = this.dit, b = this.bias;
    const typical = median(this.marks);
    let tones = this.marks.filter((m) => m >= 0.3 * typical);
    if (!tones.length) tones = this.marks;
    const minCount = Math.max(2, Math.floor(tones.length / 8));
    for (;;) {
      const s1 = split(tones, 1.7, minCount);
      if (!s1 || s1.long.length < 4 || !split(s1.long, 1.8, minCount)) break;
      tones = s1.long;
    }
    const groups = split(tones, 1.7, minCount);
    if (groups) {
      const dm = median(groups.short), hm = median(groups.long);
      d = (hm - dm) / 2;
      b = dm - d;
    } else if (this.intraGaps.length >= 2) {
      const m = median(tones), g = median(this.intraGaps);
      const d1 = (m + g) / 2, d3 = (m + g) / 4;
      if (Math.abs((m - d1) - this.bias) <= Math.abs((m - 3 * d3) - this.bias)) { d = d1; b = m - d1; } else { d = d3; b = m - 3 * d3; }
    } else {
      const m = median(tones) - this.bias;
      d = m > 2 * this.dit ? m / 3 : m;
    }
    if (!(d > 0)) return;
    if (this.marks.length > 6) d = 0.7 * this.dit + 0.3 * d;
    this.bias = Math.min(Math.max(b, -0.01), Math.min(0.06, 0.6 * d));
    this.dit = Math.min(Math.max(d, 0.02), 0.4);
    this.wpm = 1.2 / this.dit;
  }

  get dotDashThreshold() { return 2 * this.dit + this.bias; }
  get charThreshold() { return 2 * this.dit - this.bias; }

  get wordThreshold() {
    const dit = this.dit, bias = this.bias;
    const standard = Math.max(5 * dit - bias, 4 * dit);
    const usable = this.charGaps.filter((g) => g >= 2.5 * dit - bias);
    if (usable.length < 2) return standard;
    const sortedGaps = [...usable].sort((a, b) => a - b);
    const fallback = Math.max(standard, 5 / 3 * sortedGaps[Math.floor((sortedGaps.length - 1) / 2)]);
    if (usable.length < 8) return fallback;
    const logs = usable.map(Math.log).sort((a, b) => a - b);
    let best = null;
    for (let i = 2; i <= logs.length - 2; i++) {
      const a = logs.slice(0, i), b2 = logs.slice(i);
      const ma = mean(a), mb = mean(b2);
      const sa = Math.sqrt(mean(a.map((x) => (x - ma) ** 2))), sb = Math.sqrt(mean(b2.map((x) => (x - mb) ** 2)));
      const between = a.length * b2.length * (mb - ma) ** 2;
      if (between > (best ? best.score : -1)) best = { score: between, ma, mb, sa, sb };
    }
    if (best && (best.mb - best.ma) / Math.max(Math.sqrt(best.sa ** 2 + best.sb ** 2), 0.02) >= 2.5 && Math.exp(best.mb - best.ma) >= 1.3) {
      const w = Math.min(Math.max(best.sa / Math.max(best.sa + best.sb, 1e-6), 0.3), 0.7);
      return Math.max(4 * dit, Math.exp(best.ma + (best.mb - best.ma) * w));
    }
    return fallback;
  }

  emitChar() {
    if (!this.pattern.length) return;
    const code = this.pattern.map((d) => (d < this.dotDashThreshold ? '.' : '-')).join('');
    this.pending.push({ pattern: code, text: REVERSE[code] ?? '*' });
    this.pattern = [];
  }
}
