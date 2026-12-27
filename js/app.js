// MorseMentor web app: Practice (send and teach), Listening Mode and CW Studio.
// Same behaviour as the Mac and Windows apps; Morse logic lives in morse.js, decoder.js, keyer.js.
import * as M from './morse.js';
import { CWKeyer, KeyingDrill, KEYER_MODES, DRILL_KINDS } from './keyer.js';
import { PRACTICE_FILES } from './practice-texts.js';

const $ = (id) => document.getElementById(id);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// ===================================================================== settings

const DEFAULTS = {
  charWPM: 18, textWPM: 10, frequency: 700, riseMs: 5, harmonics: 0, squareWave: false, volume: 0.8, fastMode: false,
  fontSize: 16, monospaced: true, showText: true, showClock: true, showProgress: true, showQuickscreen: true, clock12Hour: false,
  startAfterSecs: 0, sendSignals: false, pauseAfterChars: 0, pauseAfterMins: 0, clearAfterChars: 0, clearAfterPause: false, resumeFromCursor: false,
  practiceNumber: 1, randomChars: '', groupCount: 20, groupSize: 5,
  teachString: 1, customTeach: 'etaoinshrdlu', teachStart: [2, 2, 2, 2],
  autoSave: true, keyerMode: 0, keyerWPM: 18,
};
const STORE = 'morsementor.settings';
const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage blocked */ } },
  del(k) { try { localStorage.removeItem(k); } catch { /* storage blocked */ } },
};

let S = { ...DEFAULTS, teachStart: [...DEFAULTS.teachStart] };
try { const saved = JSON.parse(store.get(STORE) || 'null'); if (saved && saved.autoSave !== false) S = { ...S, ...saved }; } catch { /* ignore */ }

const speedRange = () => (S.fastMode ? [6, 40] : [3, 20]);
function normalize() {
  const [lo, hi] = speedRange();
  S.charWPM = Math.min(Math.max(S.charWPM, lo), hi);
  S.textWPM = Math.min(Math.max(S.textWPM, lo), S.charWPM);
  S.startAfterSecs = Math.min(Math.max(S.startAfterSecs | 0, 0), 20);
  S.keyerMode = Math.min(Math.max(S.keyerMode | 0, 0), 2);
  S.keyerWPM = Math.min(Math.max(S.keyerWPM, 5), 40);
}
const keying = () => new M.Keying({ charWPM: S.charWPM, textWPM: S.textWPM, frequency: S.frequency, riseMs: S.riseMs, harmonics: S.harmonics, square: S.squareWave });
const teachSource = () => [M.HOWARD, M.KOCH, M.ALPHANUM, S.customTeach][Math.min(S.teachString, 3)];

function setSetting(k, v) {
  S[k] = v;
  normalize();
  if (S.autoSave) store.set(STORE, JSON.stringify(S)); else store.del(STORE);
  refreshAll();
}

let statusText = 'Load text into the text box, or press Start teach.';
const status = (s) => { statusText = s; if (page === 'practice') $('status').textContent = s; };

// ===================================================================== audio

let ctx = null, out = null;
function audio() {
  if (!ctx) {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    out = ctx.createGain();
    out.connect(ctx.destination);
  }
  out.gain.value = S.volume;
  if (ctx.state === 'suspended' && !manualPause) ctx.resume();
  return ctx;
}
function playBuffer(samples, at, onEnd) {
  const c = audio();
  const buf = c.createBuffer(1, samples.length, c.sampleRate);
  buf.copyToChannel(samples, 0);
  const src = c.createBufferSource();
  src.buffer = buf;
  src.connect(out);
  src.start(at ?? c.currentTime + 0.03);
  if (onEnd) src.onended = onEnd;
  return src;
}

// ===================================================================== practice texts

const PRACTICE = M.parsePracticeTexts(PRACTICE_FILES);

// ===================================================================== text and sending

const textEl = $('text'), displayEl = $('display');
textEl.value = '';
let mode = 'edit';                 // edit | sending | review
let sendState = 'idle';            // idle | sending | paused
let tokens = [], sendText = '', nextIdx = 0, nextTime = 0, hi = 0;
let tokStart = [], sources = [];
let manualPause = false, holdScheduling = false, charsSincePause = 0, secondsSincePause = 0;
let symbolsSent = 0, totalSymbols = 0, sendStart = 0, sentEnd = 0, displayStart = 0, progress = 0;
let countdown = 0, countdownTimer = null;   // seconds left before sending starts
let recording = null;              // array of Float32Array chunks while recording

function setText(s) {
  if (sendState !== 'idle') abort(false);
  textEl.value = s;
  mode = 'edit';
  refreshText();
}

function loadPractice() {
  const n = Math.min(Math.max(S.practiceNumber, 1), PRACTICE.length);
  setText(PRACTICE[n - 1]);
  status(`Practice text ${n} loaded. Press Send text to start.`);
}

function generateGroups() {
  const chars = M.sequence(S.randomChars);
  if (chars.length < 2) { status('Enter at least 2 characters in the group letters box, then press Generate.'); return; }
  const lines = []; let line = [];
  for (let g = 0; g < Math.max(S.groupCount, 1); g++) {
    let w = '';
    for (let i = 0; i < Math.max(S.groupSize, 1); i++) w += chars[Math.floor(Math.random() * chars.length)];
    line.push(w);
    if (line.length === 5) { lines.push(line.join(' ')); line = []; }
  }
  if (line.length) lines.push(line.join(' '));
  setText(lines.join('\n'));
  status('Random groups generated. Press Send text to send them.');
}

function send() {
  stopTone();
  if (teaching) stopTeach();
  const c = audio();
  sendText = textEl.value;
  const start = S.resumeFromCursor ? textEl.selectionStart : 0;
  tokens = M.tokenize(sendText, start);
  // Nothing after the cursor (it sits at the end right after pasting): send it all.
  if (!tokens.length) tokens = M.tokenize(sendText);
  totalSymbols = tokens.filter((t) => t.pattern).length;
  if (!totalSymbols) { status('Nothing to send. Type or load some text first.'); return; }
  if (S.sendSignals) tokens = M.withSignals(tokens);
  nextIdx = 0; hi = 0; sources = []; tokStart = [];
  manualPause = false; holdScheduling = false; charsSincePause = 0; secondsSincePause = 0;
  symbolsSent = 0; progress = 0;
  sendStart = sentEnd = displayStart = tokens[0].start;
  nextTime = c.currentTime + 0.08;
  sendState = 'sending'; mode = 'sending';
  startCountdown();
  status(sendingStatus());
  pump();
  refreshText();
}

const sendingStatus = () => (countdown > 0 ? `Sending starts in ${countdown} s. Press Stop to cancel.` : 'Sending. Stop shows the text that was sent.');

/** Holds the first tone back for the "Start after" time. Pausing also pauses the countdown. */
function startCountdown() {
  clearInterval(countdownTimer);
  countdown = S.startAfterSecs;
  if (countdown <= 0) return;
  countdownTimer = setInterval(() => {
    if (manualPause) return;
    countdown--;
    status(sendingStatus());
    if (countdown <= 0) {
      clearInterval(countdownTimer);
      nextTime = ctx.currentTime + 0.08;
      pump();
    }
    refreshText();
  }, 1000);
}

/** Keeps about half a second of Morse queued ahead of what is being heard. */
function pump() {
  if (sendState !== 'sending' || manualPause || countdown > 0) return;
  const k = keying(), c = audio();
  while (!holdScheduling && nextIdx < tokens.length && nextTime < c.currentTime + 0.6) {
    const t = tokens[nextIdx];
    const samples = t.pattern ? M.character(t.pattern, k.charGap, k, c.sampleRate) : M.silence(k.wordGap - k.charGap, c.sampleRate);
    if (recording) recording.push(samples.slice());
    tokStart[nextIdx] = nextTime;
    sources.push(playBuffer(samples, nextTime));
    nextTime += samples.length / c.sampleRate;
    nextIdx++;
    if (M.isText(t)) {
      charsSincePause++;
      // No pause once the text is done: the ending signal follows straight on.
      if (S.pauseAfterChars > 0 && charsSincePause >= S.pauseAfterChars && tokens.slice(nextIdx).some(M.isText)) holdScheduling = true;
    }
  }
}

/** Runs ~30 times a second: moves the highlight with the sound and refills the queue. */
function tickSend() {
  if (sendState !== 'sending' || manualPause || countdown > 0 || !ctx) return;
  const now = ctx.currentTime;
  let moved = false;
  while (hi < nextIdx && tokStart[hi] <= now) {
    const t = tokens[hi];
    sentEnd = t.end;
    if (M.isText(t)) {
      symbolsSent++;
      if (S.clearAfterChars > 0 && symbolsSent % S.clearAfterChars === 0) displayStart = t.end;
    }
    hi++; moved = true;
  }
  progress = symbolsSent / Math.max(totalSymbols, 1);
  pump();
  const drained = now >= nextTime - 0.01;
  if (nextIdx >= tokens.length && drained) finish();
  else if (holdScheduling && drained) autoPause();
  if (moved) refreshText();
}

function autoPause() {
  sendState = 'paused';
  status('Paused automatically. Press Resume to continue.');
  refreshText();
}

function togglePause() {
  if (sendState === 'sending') {
    manualPause = true;
    ctx.suspend();
    sendState = 'paused';
    status('Paused. Press Resume to continue.');
  } else if (sendState === 'paused') {
    if (manualPause) {
      manualPause = false;
      ctx.resume();
    } else {
      holdScheduling = false; charsSincePause = 0; secondsSincePause = 0;
      if (S.clearAfterPause) displayStart = sentEnd;
      nextTime = Math.max(nextTime, ctx.currentTime + 0.05);
    }
    sendState = 'sending';
    status(sendingStatus());
    pump();
  }
  refreshText();
}

function abort(show = true) {
  for (const s of sources) { try { s.stop(); } catch { /* already stopped */ } }
  sources = [];
  if (manualPause && ctx) { manualPause = false; ctx.resume(); }
  sendState = 'idle';
  clearInterval(countdownTimer);
  if (countdown > 0) {   // nothing was sent yet: go back to the text
    countdown = 0;
    mode = 'edit';
    if (show) status('Cancelled before sending started.');
    refreshText();
    return;
  }
  if (sentEnd === sendStart) {   // stopped during the starting signal
    mode = 'edit';
    if (show) status('Stopped before any text was sent.');
    refreshText();
    return;
  }
  mode = show ? 'review' : 'edit';
  if (show) status('Stopped. The box shows only the text that was sent.');
  refreshText();
}

function finish() {
  sendState = 'idle';
  progress = 1;
  sentEnd = tokens[tokens.length - 1].end;
  mode = S.showText ? 'edit' : 'review';
  status(S.showText ? 'Finished sending.' : 'Finished sending. The box shows the text that was sent. Check your copy.');
  refreshText();
}

setInterval(() => {
  if (sendState === 'sending' && !manualPause && countdown <= 0) {
    secondsSincePause++;
    if (S.pauseAfterMins > 0 && secondsSincePause >= S.pauseAfterMins * 60) holdScheduling = true;
  }
}, 1000);

function toggleRecording() {
  if (!recording) {
    recording = [];
    status('Recording what is sent. Press Stop recording to save the WAV file.');
  } else {
    const chunks = recording;
    recording = null;
    const total = chunks.reduce((a, c) => a + c.length, 0);
    if (!total) { status('Nothing was sent while recording.'); refreshButtons(); return; }
    const all = new Float32Array(total);
    let o = 0;
    for (const c of chunks) { all.set(c, o); o += c.length; }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(M.wavBlob(all, ctx.sampleRate));
    a.download = 'Morse.wav';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 4000);
    status('Recording saved as Morse.wav.');
  }
  refreshButtons();
}

// Test tone / dits
let toneMode = 'off', toneSrc = null;
function startTone(m) {
  if (sendState !== 'idle') abort(false);
  if (teaching) stopTeach();
  stopTone();
  const c = audio();
  const k = keying();
  const samples = m === 'tone' ? M.steadyTone(k, c.sampleRate) : M.dits(k, c.sampleRate);
  const buf = c.createBuffer(1, samples.length, c.sampleRate);
  buf.copyToChannel(samples, 0);
  toneSrc = c.createBufferSource();
  toneSrc.buffer = buf;
  toneSrc.loop = true;
  toneSrc.connect(out);
  toneSrc.start();
  toneMode = m;
  refreshButtons();
}
function stopTone() {
  if (toneSrc) { try { toneSrc.stop(); } catch { /* stopped */ } toneSrc = null; }
  toneMode = 'off';
  refreshButtons();
}
const toggleTone = (m) => (toneMode === m ? stopTone() : startTone(m));

// ===================================================================== teaching

let teaching = false, teachGen = 0, teachSeq = [], inUseCount = 2, history = {}, teachErrors = {};
let current = null, lastPicked = null, awaiting = false, timeout = null, mastery = 0, showHist = false;
const active = () => teachSeq.slice(0, inUseCount);

function startTeach() {
  if (sendState !== 'idle') abort(false);
  stopTone();
  audio();
  teachSeq = M.sequence(teachSource());
  if (teachSeq.length < 2) { status('The teaching string needs at least 2 different characters.'); return; }
  inUseCount = Math.min(Math.max(S.teachStart[S.teachString], 2), teachSeq.length);
  history = {}; teachErrors = {}; lastPicked = null; current = null; mastery = 0;
  teaching = true; showHist = true;
  setAnswer('', 'muted');
  status('Type each character you hear, or wait. Press Stop to stop.');
  teachGen++;
  later(0.6, playNextTeach);
  refreshTeach();
}

function stopTeach() {
  if (!teaching) return;
  teaching = false;
  teachGen++;
  clearTimeout(timeout);
  awaiting = false;
  status(`Your mastery rating is ${mastery}. When it reaches 100, you have mastered all of the characters.`);
  refreshTeach();
}

function later(sec, fn) { const g = teachGen; setTimeout(() => { if (teaching && g === teachGen) fn(); }, sec * 1000); }

function mastered(c) {
  const h = (history[c] || []).slice(-5);
  return h.length >= 4 && h.filter(Boolean).length >= h.length - 1 && h[h.length - 1] === true;
}

function pickChar() {
  const a = active();
  const weights = a.map((c) => {
    const h = history[c] || [];
    let w = 1;
    if (!mastered(c)) w += 2 + 0.25 * a.length;
    w += 2 * h.slice(-5).filter((x) => !x).length;
    if (c === a[a.length - 1]) w += 1.5 + 0.1 * a.length;
    if (c === lastPicked && a.length > 1) w *= 0.15;
    return w;
  });
  let r = Math.random() * weights.reduce((x, y) => x + y, 0);
  for (let i = 0; i < a.length; i++) { if (r < weights[i]) return a[i]; r -= weights[i]; }
  return a[a.length - 1];
}

function playChar(c, after) {
  const k = keying();
  playBuffer(M.character(M.pattern(c), 0.05, k, audio().sampleRate), undefined, after);
}

function playNextTeach() {
  const c = pickChar();
  current = lastPicked = c;
  awaiting = true;
  setAnswer('?', 'muted');
  const g = teachGen, k = keying();
  playChar(c, () => {
    if (!teaching || g !== teachGen || !awaiting) return;
    timeout = setTimeout(() => teachTimeout(g), Math.max(2.5, 20 * k.dit) * 1000);
  });
}

function teachKey(typed) {
  if (!awaiting || !current) return;
  awaiting = false;
  clearTimeout(timeout);
  const c = current;
  if (typed.toUpperCase() === c) {
    record(c, true);
    setAnswer(`${c}  ✓`, 'good');
    later(Math.max(0.35, keying().charGap), playNextTeach);
  } else {
    record(c, false);
    setAnswer(`${c}   (you typed ${typed.toUpperCase()})`, 'bad');
    replay(c);
  }
}

function teachTimeout(g) {
  if (!teaching || g !== teachGen || !awaiting || !current) return;
  awaiting = false;
  record(current, false);
  setAnswer(`It was:  ${current}`, 'warn');
  replay(current);
}

function replay(c) { later(0.35, () => playChar(c, () => later(1, playNextTeach))); }

function record(c, ok) {
  history[c] = [...(history[c] || []), ok].slice(-8);
  if (!ok) teachErrors[c] = (teachErrors[c] || 0) + 1;
  if (ok && inUseCount < teachSeq.length && active().every(mastered)) {
    inUseCount++;
    S.teachStart[S.teachString] = inUseCount;
    setSetting('teachStart', S.teachStart);
    status(`Well done. New character added: ${teachSeq[inUseCount - 1]}`);
  }
  mastery = Math.round(100 * active().filter(mastered).length / teachSeq.length);
  if (mastery >= 100) status('Mastery 100: you have mastered all of the characters in this teaching string.');
  refreshTeach();
}

function setAnswer(text, tone) {
  const a = $('answer');
  a.textContent = text || 'Type what you hear';
  a.classList.toggle('live', teaching);
  a.style.color = { good: 'var(--green)', bad: 'var(--red)', warn: '#e8890c', muted: '' }[tone] ?? '';
}

// ===================================================================== pages

let page = 'practice';
function showPage(p) {
  if (page === 'listen' && p !== 'listen') { stopListening(); stopFile(); }
  if (page === 'cw' && p !== 'cw') leaveStudio();
  if (p !== 'practice') { if (sendState !== 'idle') abort(false); if (teaching) stopTeach(); stopTone(); }
  page = p;
  for (const b of $$('.pages button')) b.classList.toggle('on', b.dataset.pg === p);
  for (const id of ['practice', 'listen', 'cw']) $(`pg-${id}`).hidden = id !== p;
  if (p === 'cw') enterStudio();
  $('status').textContent = p === 'listen'
    ? 'Microphone or audio file · Morse tones from 300–3000 Hz · speech and other sounds are ignored.'
    : p === 'cw' ? 'Hold the Space bar to key. ← or Z is the dot paddle, → or X the dash paddle.' : statusText;
}
for (const b of $$('.pages button')) b.onclick = () => showPage(b.dataset.pg);

// ===================================================================== Listening Mode

let worker = null, micStream = null, micNode = null, micSrc = null, listening = false;
let fileState = null;        // { src, timer, name } while decoding a file
let lmor = '', ldec = '';
const meterBars = [];
for (let i = 0; i < 54; i++) { const b = document.createElement('i'); $('meter').appendChild(b); meterBars.push(b); }
$('lmor').dataset.empty = 'Dots and dashes will appear here as they are heard.';
$('ldec').dataset.empty = 'The decoded text will appear here.';
let meterState = { level: 0, key: false };

function newWorker(sampleRate) {
  worker?.terminate();
  worker = new Worker(new URL('./listen-worker.js', import.meta.url), { type: 'module' });
  worker.postMessage({ type: 'init', sampleRate, sens: +$('sens').value });
  worker.onmessage = (e) => onDecoded(e.data);
}

function onDecoded(m) {
  for (const ev of m.evs) {
    if (ev.space) { lmor += '/ '; ldec += ' '; } else { lmor += ev.pattern + ' '; ldec += ev.text; }
  }
  if (lmor.length > 20000) lmor = lmor.slice(-10000);
  if (m.evs.length) {
    $('lmor').textContent = lmor; $('ldec').textContent = ldec;
    $('lmor').scrollTop = 1e9; $('ldec').scrollTop = 1e9;
  }
  const s = m.state;
  const active = listening || fileState;
  $('lf').textContent = !active ? '—' : s.freq ? `${Math.round(s.freq)} Hz` : s.cand ? `~${Math.round(s.cand)} Hz` : 'Searching';
  $('lw').textContent = s.wpm > 0 && s.freq ? `${Math.round(s.wpm)} WPM` : '—';
  $('ls').textContent = !active ? '—' : s.key ? 'Tone' : 'Quiet';
  meterState = { level: Math.min(s.level / 40, 1), key: s.key };
  if (fileState && m.progress !== undefined) setFileProgress(m.progress);
  if (m.done && fileState) fileDone(true);
}

setInterval(() => {
  const active = listening || fileState;
  const v = active ? meterState.level : 0;
  if (!active && meterBars[meterBars.length - 1].style.height === '4px') return;
  for (let i = 0; i < meterBars.length - 1; i++) {
    meterBars[i].style.height = meterBars[i + 1].style.height;
    meterBars[i].style.opacity = meterBars[i + 1].style.opacity;
  }
  const last = meterBars[meterBars.length - 1];
  last.style.height = `${Math.max(4, v * 70)}px`;
  last.style.opacity = active && meterState.key ? 0.9 : 0.3;
}, 60);

const TAP = `class Tap extends AudioWorkletProcessor {
  constructor() { super(); this.buf = new Float32Array(2048); this.n = 0; }
  process(inputs) { const ch = inputs[0][0]; if (ch) for (let i = 0; i < ch.length; i++) { this.buf[this.n++] = ch[i];
    if (this.n === 2048) { this.port.postMessage(this.buf.slice()); this.n = 0; } } return true; } }
registerProcessor('tap', Tap);`;

async function startListening() {
  stopFile();
  const c = audio();
  try {
    micStream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch {
    lstatus('The microphone is not available. Allow microphone access for this page in your browser, then try again.');
    return;
  }
  if (!c.audioWorklet) { lstatus('This browser cannot read the microphone here.'); return; }
  await c.audioWorklet.addModule(URL.createObjectURL(new Blob([TAP], { type: 'text/javascript' })));
  newWorker(c.sampleRate);
  micSrc = c.createMediaStreamSource(micStream);
  micNode = new AudioWorkletNode(c, 'tap');
  const mute = c.createGain(); mute.gain.value = 0;
  micSrc.connect(micNode); micNode.connect(mute); mute.connect(c.destination);
  micNode.port.onmessage = (e) => worker.postMessage({ type: 'audio', samples: e.data }, [e.data.buffer]);
  listening = true;
  $('lsrc').textContent = 'Microphone';
  lstatus('Listening… Morse tones are decoded; speech and other sounds are ignored.');
  refreshListen();
}

function stopListening() {
  if (!listening) return;
  listening = false;
  micNode?.disconnect(); micSrc?.disconnect();
  micStream?.getTracks().forEach((t) => t.stop());
  micNode = micSrc = micStream = null;
  worker?.postMessage({ type: 'flush' });
  lstatus('Stopped listening.');
  refreshListen();
}

/** Mixes channels, or uses the louder one if they differ (a stereo microphone recording). */
function monoOf(buf) {
  if (buf.numberOfChannels === 1) return buf.getChannelData(0);
  const a = buf.getChannelData(0), b = buf.getChannelData(1);
  const n = Math.min(a.length, Math.floor(buf.sampleRate * 20));
  let ea = 0, eb = 0, cross = 0;
  for (let i = 0; i < n; i++) { ea += a[i] * a[i]; eb += b[i] * b[i]; cross += a[i] * b[i]; }
  if (cross / Math.max(Math.sqrt(ea * eb), 1e-12) <= 0.9) return ea >= eb ? a : b;
  const out = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) out[i] = (a[i] + b[i]) / 2;
  return out;
}

async function decodeFile(file) {
  stopListening();
  stopFile();
  const c = audio();
  let buf;
  try { buf = await c.decodeAudioData(await file.arrayBuffer()); } catch {
    lstatus(`Could not open ${file.name}: it is not an audio file this browser can read.`);
    return;
  }
  const samples = monoOf(buf);
  newWorker(buf.sampleRate);
  if (ldec) { ldec += '\n'; lmor += '\n'; }
  fileState = { name: file.name, src: null, timer: null };
  $('lsrc').textContent = file.name;
  $('fileRow').hidden = false;
  setFileProgress(0);
  const chunk = 4096;
  if ($('along').checked) {
    lstatus(`Playing ${file.name} and decoding…`);
    const src = c.createBufferSource();
    src.buffer = buf; src.connect(out);
    const t0 = c.currentTime + 0.05;
    src.start(t0);
    fileState.src = src;
    let sent = 0;
    fileState.timer = setInterval(() => {
      const upto = Math.min(samples.length, Math.floor((c.currentTime - t0) * buf.sampleRate));
      while (sent + chunk <= upto) {
        worker.postMessage({ type: 'audio', samples: samples.slice(sent, sent + chunk), progress: (sent + chunk) / samples.length });
        sent += chunk;
      }
      if (upto >= samples.length) {
        if (sent < samples.length) worker.postMessage({ type: 'audio', samples: samples.slice(sent), progress: 1 });
        clearInterval(fileState.timer);
        worker.postMessage({ type: 'flush' });
      }
    }, 50);
  } else {
    lstatus(`Decoding ${file.name}…`);
    for (let i = 0; i < samples.length; i += chunk) {
      worker.postMessage({ type: 'audio', samples: samples.slice(i, i + chunk), progress: Math.min(1, (i + chunk) / samples.length) });
    }
    worker.postMessage({ type: 'flush' });
  }
  refreshListen();
}

function setFileProgress(p) { $('ffill').style.width = `${Math.round(p * 100)}%`; $('fpct').textContent = `${Math.round(p * 100)}%`; }

function fileDone(finished) {
  const name = fileState.name;
  stopFile(false);
  lstatus(finished ? (ldec.trim() ? `Finished decoding ${name}.` : `Finished ${name}: no Morse code was found in it.`) : `Stopped decoding ${name}.`);
}

function stopFile(user = true) {
  if (!fileState) return;
  const name = fileState.name;
  clearInterval(fileState.timer);
  try { fileState.src?.stop(); } catch { /* stopped */ }
  fileState = null;
  $('fileRow').hidden = true;
  if (user) { worker?.terminate(); worker = null; lstatus(`Stopped decoding ${name}.`); }
  refreshListen();
}

function lstatus(s) { $('lstatus').textContent = s; }

function refreshListen() {
  const b = $('listenBtn');
  b.classList.toggle('primary', !listening);
  b.classList.toggle('danger', listening);
  b.querySelector('span').textContent = listening ? 'Stop listening' : 'Start listening';
  b.querySelector('use').setAttribute('href', listening ? '#i-stop' : '#i-mic');
  b.disabled = !!fileState;
  $('along').disabled = !!fileState;
  if (!fileState && !listening) $('lsrc').textContent = 'Microphone';
}

$('listenBtn').onclick = () => (listening ? stopListening() : startListening());
$('audioFileBtn').onclick = () => $('audioFile').click();
$('audioFile').onchange = (e) => { const f = e.target.files[0]; e.target.value = ''; if (f) decodeFile(f); };
$('fileStop').onclick = () => stopFile();
$('lclear').onclick = () => { lmor = ''; ldec = ''; $('lmor').textContent = ''; $('ldec').textContent = ''; };
$('lcopy').onclick = async () => {
  try { await navigator.clipboard.writeText(ldec); lstatus('Decoded text copied to the clipboard.'); }
  catch { const r = document.createRange(); r.selectNodeContents($('ldec')); getSelection().removeAllRanges(); getSelection().addRange(r); lstatus('Text selected: press Ctrl+C (⌘C) to copy.'); }
};
$('sens').oninput = (e) => {
  const v = +e.target.value;
  $('vSens').textContent = v < 0.34 ? 'Strict' : v < 0.67 ? 'Normal' : 'Sensitive';
  fillRange(e.target);
  worker?.postMessage({ type: 'sens', v });
};
$('pg-listen').addEventListener('dragover', (e) => e.preventDefault());
$('pg-listen').addEventListener('drop', (e) => { e.preventDefault(); const f = e.dataTransfer.files[0]; if (f) decodeFile(f); });

// ===================================================================== CW Studio

const keyer = new CWKeyer(S.keyerWPM);
const drill = new KeyingDrill();
let side = null, sideGain = null;
$('kmor').dataset.empty = 'Dots and dashes appear here as you key.';
$('kdec').dataset.empty = 'The decoded text appears here.';

keyer.onTone = (on) => {
  if (!sideGain) return;
  const t = ctx.currentTime;
  sideGain.gain.cancelScheduledValues(t);
  sideGain.gain.setValueAtTime(sideGain.gain.value, t);
  sideGain.gain.linearRampToValueAtTime(on ? 0.5 * S.volume : 0, t + 0.005);
};
keyer.onCharacter = (code, text) => drill.keyed(code, text);
keyer.onChange = () => refreshStudio();
drill.onChange = () => refreshStudio();

function enterStudio() {
  const c = audio();
  if (!side) {
    side = c.createOscillator();
    sideGain = c.createGain();
    sideGain.gain.value = 0;
    side.connect(sideGain); sideGain.connect(c.destination);
    side.start();
  }
  side.frequency.value = S.frequency;
  keyer.mode = S.keyerMode;
  keyer.wpm = S.keyerWPM;
  renderPads();
  refreshStudio();
}
function leaveStudio() { releaseKeys(); }
function releaseKeys() { keyer.straightKey(false); keyer.paddle(true, false); keyer.paddle(false, false); }

function renderPads() {
  const pads = $('pads');
  pads.innerHTML = keyer.mode === 0
    ? '<div class="pad wide" data-k="key"><b>Key</b><small>Hold the Space bar, or press here</small></div>'
    : '<div class="pad" data-k="dot"><b>· Dot</b><small>Space, ← or Z</small></div><div class="pad" data-k="dash"><b>Dash –</b><small>→ or X</small></div>';
  for (const p of $$('.pad', pads)) {
    const press = (down) => {
      audio();
      if (p.dataset.k === 'key') keyer.straightKey(down); else keyer.paddle(p.dataset.k === 'dot', down);
    };
    p.onpointerdown = (e) => { e.preventDefault(); p.setPointerCapture(e.pointerId); press(true); };
    p.onpointerup = p.onpointercancel = p.onlostpointercapture = () => press(false);
  }
}

const pretty = (p) => [...p].map((x) => (x === '.' ? '·' : '–')).join(' ');
function refreshStudio() {
  const straight = keyer.mode === 0;
  for (const p of $$('.pad')) p.classList.toggle('lit', p.dataset.k === 'key' ? keyer.keyDown : p.dataset.k === 'dot' ? keyer.ditHeld : keyer.dahHeld);
  $('keyLight').classList.toggle('on', keyer.keyDown);
  $('kpat').textContent = pretty(keyer.currentPattern);
  $('kspeed').textContent = straight ? `Your speed ${Math.round(keyer.speedWPM)} WPM` : `Keyer ${Math.round(keyer.speedWPM)} WPM`;
  $('kspeedTitle').textContent = straight ? 'Starting speed' : 'Keyer speed';
  $('khelp').textContent = straight
    ? 'Straight key: you time every dot and dash yourself. Keep dots short and dashes three times as long.'
    : keyer.mode === 1 ? 'Iambic A: hold a paddle to repeat dots or dashes; hold both to alternate.'
      : 'Iambic B: like A, but letting go of a squeeze adds one more, opposite element.';
  const km = $('kmor'), kd = $('kdec');
  if (km.textContent !== keyer.morseText) { km.textContent = keyer.morseText; km.scrollTop = 1e9; }
  if (kd.textContent !== keyer.decodedText) { kd.textContent = keyer.decodedText; kd.scrollTop = 1e9; }
  // Drill
  $('dkind').textContent = DRILL_KINDS[drill.kind];
  for (const b of $$('#dseg button')) b.classList.toggle('on', +b.dataset.v === drill.kind);
  $('dtarget').innerHTML = drill.active
    ? [...drill.target].map((c, i) => `<span class="${i < drill.position ? 'ok' : i === drill.position ? 'next' : 'todo'}">${c.replace('<', '&lt;')}</span>`).join('')
    : '<span class="idle">Press Start drill to be given something to key. Until then, key anything for free practice.</span>';
  $('dhint').textContent = drill.active && drill.showHint ? pretty(drill.nextPattern) : '';
  $('dshow').checked = drill.showHint;
  const ds = $('dstart');
  ds.classList.toggle('primary', !drill.active);
  ds.classList.toggle('danger', drill.active);
  ds.querySelector('span').textContent = drill.active ? 'Stop drill' : 'Start drill';
  ds.querySelector('use').setAttribute('href', drill.active ? '#i-stop' : '#i-play');
  $('dlisten').disabled = $('dskip').disabled = !drill.active;
  const f = $('dfeed');
  f.textContent = drill.active ? drill.feedback : '';
  f.className = `small ${drill.feedbackGood ? 'good' : 'bad'}`;
  $('ddone').textContent = drill.completed;
  $('dacc').textContent = drill.rightChars + drill.wrongChars ? `${drill.accuracy}%` : '—';
  $('drw').textContent = `${drill.rightChars} / ${drill.wrongChars}`;
}

$('dseg').innerHTML = DRILL_KINDS.map((n, i) => `<button data-v="${i}">${n}</button>`).join('');
for (const b of $$('#dseg button')) b.onclick = () => { drill.kind = +b.dataset.v; };
$('dstart').onclick = () => { drill.active = !drill.active; };
$('dskip').onclick = () => drill.next();
$('dreset').onclick = () => drill.resetScore();
$('dshow').onchange = (e) => { drill.showHint = e.target.checked; refreshStudio(); };
$('dlisten').onclick = () => playText(drill.target, S.keyerWPM);
$('kclear').onclick = () => keyer.clear();
$('tableBtn').onclick = () => {
  const rows = Object.entries(M.TABLE).map(([c, p]) => `<button type="button" data-c="${c.replace('"', '&quot;')}"><b>${c.replace('<', '&lt;')}</b>${pretty(p)}</button>`).join('');
  openDialog('ITU character table', `<p class="muted">Click a character to hear it.</p><div class="table">${rows}</div>`);
  for (const b of $$('#dlgBody .table button')) b.onclick = () => playText(b.dataset.c, S.keyerWPM);
};

/** Plays text as Morse at the given speed and the chosen pitch. */
function playText(text, wpm) {
  const c = audio();
  const k = new M.Keying({ charWPM: wpm, textWPM: wpm, frequency: S.frequency, riseMs: S.riseMs, harmonics: S.harmonics, square: S.squareWave });
  let at = c.currentTime + 0.05;
  for (const t of M.tokenize(text)) {
    const s = t.pattern ? M.character(t.pattern, k.charGap, k, c.sampleRate) : M.silence(k.wordGap - k.charGap, c.sampleRate);
    playBuffer(s, at);
    at += s.length / c.sampleRate;
  }
}

// Keyboard keying on the CW Studio page
const typing = () => ['INPUT', 'TEXTAREA'].includes(document.activeElement?.tagName) && document.activeElement.type !== 'range' && document.activeElement.type !== 'checkbox';
function cwKey(e, down) {
  if (page !== 'cw' || typing() || e.ctrlKey || e.metaKey || e.altKey || $('dlg').open) return false;
  const iambic = keyer.mode !== 0;
  const k = e.key.toLowerCase();
  if (e.code === 'Space') { if (down && e.repeat) return true; audio(); iambic ? keyer.paddle(true, down) : keyer.straightKey(down); return true; }
  if (k === 'arrowleft' || k === 'z') { if (!(down && e.repeat)) { audio(); keyer.paddle(true, down); } return true; }
  if (k === 'arrowright' || k === 'x') { if (!(down && e.repeat)) { audio(); keyer.paddle(false, down); } return true; }
  return false;
}
window.addEventListener('blur', releaseKeys);

// ===================================================================== settings controls

function fillRange(r) { r.style.setProperty('--p', `${((r.value - r.min) / (r.max - r.min)) * 100}%`); }

function bindRange(id, key, fmt) {
  const r = $(id);
  r.oninput = () => setSetting(key, +r.value);
  return () => {
    r.value = S[key];
    fillRange(r);
    $(`v${id[0].toUpperCase()}${id.slice(1)}`).textContent = fmt(S[key]);
  };
}
const rangeRefreshers = [
  bindRange('charWPM', 'charWPM', (v) => `${v} WPM`),
  bindRange('textWPM', 'textWPM', (v) => `${v} WPM`),
  bindRange('frequency', 'frequency', (v) => `${v} Hz`),
  bindRange('volume', 'volume', (v) => `${Math.round(v * 100)}%`),
  bindRange('keyerWPM', 'keyerWPM', (v) => `${v} WPM`),
];

// − value + steppers
for (const el of $$('.num')) {
  const key = el.dataset.num, step = +(el.dataset.step || 1);
  const inner = el.dataset.edit ? '<input inputmode="numeric" aria-label="value">' : '<output></output>';
  el.innerHTML = `<button type="button" aria-label="Less">−</button>${inner}<button type="button" aria-label="More">+</button>`;
  const [minus, , plus] = el.children;
  const get = () => (key === 'teachStart' ? S.teachStart[S.teachString] : S[key]);
  const max = () => (key === 'teachStart' ? Math.max(M.sequence(teachSource()).length, 2) : key === 'practiceNumber' ? PRACTICE.length : +el.dataset.max);
  const put = (v) => {
    v = Math.min(Math.max(v, +el.dataset.min), max());
    if (key === 'teachStart') { const a = [...S.teachStart]; a[S.teachString] = v; setSetting('teachStart', a); } else setSetting(key, v);
  };
  minus.onclick = () => put(get() - step);
  plus.onclick = () => put(get() + step);
  const field = el.children[1];
  if (field.tagName === 'INPUT') {
    field.onchange = () => put(parseInt(field.value, 10) || 1);
    field.onkeydown = (e) => { if (e.key === 'Enter') { put(parseInt(field.value, 10) || 1); loadPractice(); } };
  }
  el.refresh = () => {
    const v = get();
    const txt = el.dataset.off && v === 0 ? 'Off' : `${v}${el.dataset.suffix || ''}`;
    if (field.tagName === 'INPUT') { if (document.activeElement !== field) field.value = txt; } else field.textContent = txt;
    if (el.dataset.suffix) field.style.width = '56px';
    el.style.opacity = teaching && key === 'teachStart' ? 0.5 : (key === 'harmonics' && S.squareWave ? 0.5 : 1);
  };
}

// Toggles bound to settings
for (const cb of $$('input[data-set]')) cb.onchange = () => setSetting(cb.dataset.set, cb.checked);

$('randomChars').oninput = (e) => setSetting('randomChars', e.target.value);
$('customTeach').oninput = (e) => setSetting('customTeach', e.target.value);
for (const b of $$('#teachSeg button')) b.onclick = () => { if (!teaching) setSetting('teachString', +b.dataset.v); };
for (const b of $$('#kmode button')) b.onclick = () => { setSetting('keyerMode', +b.dataset.v); keyer.mode = S.keyerMode; renderPads(); refreshStudio(); };
for (const b of $$('#clockFmt button')) b.onclick = () => setSetting('clock12Hour', b.dataset.v === '1');
for (const b of $$('[data-preset]')) b.onclick = () => {
  const [c, t] = b.dataset.preset.split(',').map(Number);
  if (c > 20 && !S.fastMode) S.fastMode = true;
  S.charWPM = c; S.textWPM = t;
  setSetting('charWPM', c);
  status(`Speeds set to ${c} WPM characters, ${t} WPM text.`);
};
$('tipx').onclick = () => setSetting('showQuickscreen', false);
$('toneBtn').onclick = () => toggleTone('tone');
$('ditsBtn').onclick = () => toggleTone('dits');
$('sendBtn').onclick = send;
$('pauseBtn').onclick = togglePause;
$('stopBtn').onclick = () => abort(true);
$('recBtn').onclick = toggleRecording;
$('editBtn').onclick = () => { mode = 'edit'; status('Edit the text, then press Send text.'); refreshText(); };
$('teachStart').onclick = startTeach;
$('teachStop').onclick = stopTeach;
$('textFile').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  let s = await f.text();
  if (/\.html?$/i.test(f.name)) s = new DOMParser().parseFromString(s, 'text/html').body.innerText;
  setText(s);
  status(`${f.name} loaded. Press Send text to start.`);
};

// ===================================================================== menus, settings panel, dialogs

const ACTIONS = {
  loadPractice, openFile: () => $('textFile').click(),
  toggleUpper: () => { if (mode === 'edit') { const t = textEl.value; textEl.value = t === t.toUpperCase() ? t.toLowerCase() : t.toUpperCase(); } },
  fastMode: () => { setSetting('fastMode', true); status('Fast mode: 6–40 WPM.'); },
  slowMode: () => { setSetting('fastMode', false); status('Slow mode: 3–20 WPM.'); },
  generate: generateGroups,
  useTeachSet: () => {
    const seq = M.sequence(teachSource());
    const n = teaching ? inUseCount : S.teachStart[S.teachString];
    setSetting('randomChars', seq.slice(0, Math.max(n, 2)).join('').toLowerCase());
  },
  dits: () => toggleTone('dits'), tone: () => toggleTone('tone'),
  teachStrings: () => {
    openDialog('Teaching strings', `<p class="muted">Characters are introduced in this order during Teach.</p>
      ${[['Howard', M.HOWARD], ['Koch', M.KOCH], ['Alpha/Num', M.ALPHANUM]].map(([n, s]) => `<p><b>${n}</b><br><span class="mono">${s.toUpperCase()}</span></p>`).join('')}
      <p><b>Custom</b></p><input class="field" id="dlgCustom" style="width:100%" value="${S.customTeach.replace(/"/g, '&quot;')}">`);
    $('dlgCustom').oninput = (e) => setSetting('customTeach', e.target.value);
  },
  resetSettings: () => {
    store.del(STORE);
    S = { ...DEFAULTS, teachStart: [...DEFAULTS.teachStart] };
    refreshAll();
    status('Settings reset to the defaults.');
  },
  'pg-practice': () => showPage('practice'), 'pg-listen': () => showPage('listen'), 'pg-cw': () => showPage('cw'),
  notepad: () => {
    openDialog('Notepad', '<p class="muted">Write your notes about progress in here. They are kept in this browser.</p><textarea class="notes" id="notes"></textarea>');
    $('notes').value = store.get('morsementor.notes') || '';
    $('notes').oninput = (e) => store.set('morsementor.notes', e.target.value);
  },
  help: () => window.open('help/help.htm', '_blank', 'noopener'),
  helpSending: () => window.open('help/SENDING.HTM', '_blank', 'noopener'),
  helpHistory: () => window.open('help/history.html', '_blank', 'noopener'),
  about: () => openDialog('About MorseMentor', `<p><b>MorseMentor</b> – by Shuvan CoderHub</p>
    <p>Learn Morse code: send practice texts and random groups at your own speed, learn new characters with Teach,
    decode Morse from the microphone or an audio file with Listening Mode, and practise sending with a key in CW Studio.</p>
    <p class="muted">Also available for Mac, Windows and iPhone/iPad.</p>`),
};

function closeMenus() { for (const m of $$('.mi.open')) m.classList.remove('open'); }
for (const mi of $$('.mi')) {
  mi.querySelector('.mb').onclick = (e) => { e.stopPropagation(); const open = mi.classList.contains('open'); closeMenus(); closeSettings(); if (!open) mi.classList.add('open'); };
  mi.querySelector('.mb').onmouseenter = () => { if ($$('.mi.open').length && !mi.classList.contains('open')) { closeMenus(); mi.classList.add('open'); } };
}
for (const b of $$('[data-act]')) b.addEventListener('click', () => { closeMenus(); ACTIONS[b.dataset.act]?.(); });

function closeSettings() { $('settingsPop').hidden = true; $('settingsBtn').setAttribute('aria-expanded', 'false'); }
$('settingsBtn').onclick = (e) => {
  e.stopPropagation(); closeMenus();
  const open = $('settingsPop').hidden;
  $('settingsPop').hidden = !open;
  $('settingsBtn').setAttribute('aria-expanded', String(open));
};
$('settingsPop').onclick = (e) => e.stopPropagation();
document.addEventListener('click', () => { closeMenus(); closeSettings(); });

function openDialog(title, html) {
  $('dlgTitle').textContent = title;
  $('dlgBody').innerHTML = html;
  $('dlg').showModal();
}

// ===================================================================== keyboard

window.addEventListener('keydown', (e) => {
  if (cwKey(e, true)) { e.preventDefault(); return; }
  const k = e.key.toLowerCase(), mod = e.ctrlKey || e.metaKey;
  if (e.key === 'Escape') { closeMenus(); closeSettings(); if (teaching) stopTeach(); return; }
  if (e.key === 'F1') { e.preventDefault(); ACTIONS.help(); return; }
  if (mod && e.shiftKey && k === 'p') { e.preventDefault(); showPage('practice'); return; }
  if (mod && e.shiftKey && k === 'l') { e.preventDefault(); showPage('listen'); return; }
  if (mod && e.shiftKey && k === 'k') { e.preventDefault(); showPage('cw'); return; }
  if (mod && e.shiftKey && k === 'u') { e.preventDefault(); ACTIONS.toggleUpper(); return; }
  if (page !== 'practice') return;
  if (mod && k === 'l') { e.preventDefault(); loadPractice(); return; }
  if (mod && k === 'o') { e.preventDefault(); ACTIONS.openFile(); return; }
  if (mod && e.key === 'Enter') { e.preventDefault(); if (sendState === 'idle') send(); return; }
  if (mod && k === 'p') { e.preventDefault(); if (sendState !== 'idle') togglePause(); return; }
  if (mod && e.key === '.') { e.preventDefault(); if (sendState !== 'idle') abort(true); return; }
  // Teach mode reads characters typed anywhere on the page.
  if (teaching && !mod && !e.altKey && e.key.length === 1 && !/\s/.test(e.key) && !typing()) { e.preventDefault(); teachKey(e.key); }
});
window.addEventListener('keyup', (e) => { if (cwKey(e, false)) e.preventDefault(); });

// ===================================================================== refresh

function refreshText() {
  const editing = mode === 'edit';
  textEl.hidden = !editing;
  displayEl.hidden = editing;
  $('editBtn').hidden = mode !== 'review';
  $('edlabel').textContent = mode === 'edit' ? 'Text to be sent · type, paste, load or generate'
    : mode === 'review' ? 'Text that was sent' : sendState === 'paused' ? 'Paused' : countdown > 0 ? `Starting in ${countdown} s…` : 'Sending…';
  if (!editing) {
    const t = sendText, end = Math.min(sentEnd, t.length);
    const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
    if (mode === 'review') displayEl.innerHTML = esc(t.slice(Math.min(sendStart, end), end));
    else if (!S.showText && sendState !== 'paused') displayEl.innerHTML = '<span class="rest">Text hidden while sending. Copy what you hear.\nPress Pause or Stop to see what was sent.</span>';
    else {
      const start = Math.min(displayStart, end);
      displayEl.innerHTML = `<span class="sent">${esc(t.slice(start, end))}</span><span class="rest">${S.showText ? esc(t.slice(end)) : ''}</span>`;
      const sent = displayEl.querySelector('.sent');
      if (sent && sent.offsetTop + sent.offsetHeight > displayEl.scrollTop + displayEl.clientHeight - 40) displayEl.scrollTop = sent.offsetTop + sent.offsetHeight - displayEl.clientHeight / 2;
    }
  }
  refreshButtons();
}

function refreshButtons() {
  const idle = sendState === 'idle';
  $('sendBtn').disabled = !idle;
  $('pauseBtn').disabled = idle;
  $('pauseBtn').querySelector('span').textContent = sendState === 'paused' ? 'Resume' : 'Pause';
  $('pauseBtn').querySelector('use').setAttribute('href', sendState === 'paused' ? '#i-play' : '#i-pause');
  $('stopBtn').disabled = idle;
  $('stopBtn').classList.toggle('danger', !idle);
  $('toneBtn').textContent = toneMode === 'tone' ? 'Stop tone' : 'Test tone';
  $('ditsBtn').textContent = toneMode === 'dits' ? 'Stop dits' : 'Dits';
  $('toneBtn').classList.toggle('go', toneMode === 'tone');
  $('ditsBtn').classList.toggle('go', toneMode === 'dits');
  $('mTone').textContent = toneMode === 'tone' ? 'Stop tone' : 'Test tone';
  $('mDits').textContent = toneMode === 'dits' ? 'Stop dits' : 'Dits';
  $('recBtn').textContent = recording ? 'Stop recording' : 'Record to WAV…';
  $('recBtn').classList.toggle('rec', !!recording);
  $('pfill').style.width = `${Math.round((sendState === 'idle' && progress < 1 ? 0 : progress) * 100)}%`;
}

function refreshTeach() {
  const seq = M.sequence(teachSource());
  const start = Math.min(S.teachStart[S.teachString], seq.length);
  $('teachCount').textContent = `${teaching ? inUseCount : start} characters`;
  for (const b of $$('#teachSeg button')) { b.classList.toggle('on', +b.dataset.v === S.teachString); b.disabled = teaching; }
  $('customTeach').hidden = S.teachString !== 3;
  $('order').hidden = S.teachString === 3;
  const shown = teaching ? inUseCount : start;
  $('order').innerHTML = `<b>${seq.slice(0, shown).join('')}</b>${seq.slice(shown).join('')}`;
  $('teachStart').disabled = teaching;
  $('teachStop').disabled = !teaching;
  $('teachStop').classList.toggle('danger', teaching);
  if (!teaching) setAnswer('', 'muted');
  $('inUse').hidden = !showHist;
  $('inUse').textContent = `In use: ${active().join('')}`;
  $('mfill').style.width = `${mastery}%`;
  $('mval').textContent = mastery;
  const h = $('hist');
  h.hidden = !showHist || !active().length;
  if (showHist) {
    const max = Math.max(1, ...active().map((c) => teachErrors[c] || 0));
    h.innerHTML = active().map((c) => `<div title="${teachErrors[c] || 0} errors"><i style="height:${((teachErrors[c] || 0) / max) * 70}px"></i>${c}</div>`).join('');
  }
}

function refreshAll() {
  normalize();
  const [lo, hi2] = speedRange();
  $('charWPM').min = lo; $('charWPM').max = hi2;
  $('textWPM').min = lo; $('textWPM').max = Math.max(S.charWPM, lo + 1);
  for (const f of rangeRefreshers) f();
  $('modeHint').textContent = S.fastMode ? 'Fast mode' : 'Slow mode';
  $('practiceCount').textContent = `${PRACTICE.length} practice texts`;
  for (const el of $$('.num')) el.refresh();
  for (const cb of $$('input[data-set]')) cb.checked = !!S[cb.dataset.set];
  if (document.activeElement !== $('randomChars')) $('randomChars').value = S.randomChars;
  if (document.activeElement !== $('customTeach')) $('customTeach').value = S.customTeach;
  for (const b of $$('#kmode button')) b.classList.toggle('on', +b.dataset.v === S.keyerMode);
  for (const b of $$('#clockFmt button')) b.classList.toggle('on', (b.dataset.v === '1') === S.clock12Hour);
  $('tip').hidden = !S.showQuickscreen;
  $('prog').hidden = !S.showProgress;
  $('clock').hidden = !S.showClock;
  for (const el of [textEl, displayEl]) {
    el.style.fontSize = `${S.fontSize}px`;
    el.style.fontFamily = S.monospaced ? 'var(--mono)' : 'var(--sans)';
  }
  if (out) out.gain.value = S.volume;
  if (side) side.frequency.value = S.frequency;
  keyer.wpm = S.keyerWPM;
  tickClock();
  refreshTeach();
  refreshButtons();
}

function tickClock() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const h = d.getHours();
  $('clock').textContent = S.clock12Hour
    ? `${h % 12 || 12}:${p(d.getMinutes())}:${p(d.getSeconds())} ${h < 12 ? 'AM' : 'PM'}`
    : `${p(h)}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
setInterval(tickClock, 1000);
setInterval(tickSend, 33);

// ===================================================================== start

refreshAll();
loadPractice();
fillRange($('sens'));
refreshStudio();
const startPage = location.hash.slice(1);
if (['listen', 'cw'].includes(startPage)) showPage(startPage);
