// Web Worker (module): анализ onsets вне главного потока.
// Вход: { mono: Float32Array, sampleRate: number }
// Выход: { done: true, onsets } либо { progress: 0..1 } по ходу.

import { analyzeOnsets } from './onset.js';
import { ANALYSIS } from './config.js';

self.onmessage = (e) => {
  const { mono, sampleRate } = e.data;
  let lastPost = 0;
  const { onsets } = analyzeOnsets(mono, sampleRate, ANALYSIS, (done, total) => {
    // прогресс не чаще ~30 раз в секунду по кадрам и не каждый кадр
    const now = Date.now();
    if (done < total && now - lastPost < 33) return;
    lastPost = now;
    self.postMessage({ progress: total ? done / total : 1 });
  });
  self.postMessage({ done: true, onsets });
};
