// Runs the Morse decoder off the main thread so the page stays smooth while listening.
import { MorseDecoder } from './decoder.js';

let dec = null;
const state = () => ({
  freq: dec.lockedFreq, cand: dec.candidateFreq, level: dec.levelDB, key: dec.keyDown, wpm: dec.wpm,
});

onmessage = (e) => {
  const m = e.data;
  switch (m.type) {
    case 'init':
      dec = new MorseDecoder(m.sampleRate);
      dec.sensitivity = m.sens;
      break;
    case 'sens':
      if (dec) dec.sensitivity = m.v;
      break;
    case 'audio':
      if (!dec) return;
      postMessage({ type: 'events', evs: dec.process(m.samples), state: state(), progress: m.progress });
      break;
    case 'flush':
      if (!dec) return;
      postMessage({ type: 'events', evs: dec.flush(), state: { ...state(), key: false }, done: true });
      break;
  }
};
