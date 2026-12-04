// DSP-ядро автогенерации чарта: STFT → спектральный поток → адаптивный порог → onsets.
// Сырые onsets НЕ зависят от сложности: [{t, strength, bands:[e0..e3]}], где bands —
// приросты энергии по 4 полосам в момент атаки (из них chart.js выбирает дорожку).
// Модуль чистый (без DOM) — работает и в Web Worker, и в Node (для selftest).

import { fft } from './fft.js';

export function analyzeOnsets(mono, sampleRate, cfg, onProgress) {
  const N = cfg.fftSize;
  const hop = cfg.hop;
  const half = N / 2;

  // Границы полос → номера бинов от ФАКТИЧЕСКОЙ частоты дискретизации (Safari = 48 кГц)
  const edges = cfg.bandEdgesHz.map((hz) =>
    Math.max(1, Math.min(half, Math.round((hz * N) / sampleRate)))
  );
  const binBand = new Uint8Array(half + 1);
  for (let k = 1; k <= half; k++) {
    let b = 0;
    while (b < edges.length && k >= edges[b]) b++;
    binBand[k] = b;
  }
  // Гул самых нижних бинов доминирует поток на балладах — слегка ослабляем их
  const weight = new Float32Array(half + 1).fill(1);
  for (let k = 1; k < cfg.lowBinCut; k++) weight[k] = 0.5;

  const frames = Math.max(0, Math.floor((mono.length - N) / hop) + 1);

  // half-Hann: синусоида на первой половине кадра, ноль на второй —
  // окно не «размазывает» атаку предыдущим кадром
  const win = new Float32Array(N);
  for (let i = 0; i < half; i++) win[i] = Math.sin((Math.PI * i) / half);

  const re = new Float32Array(N);
  const im = new Float32Array(N);
  const mag = new Float32Array(half + 1);
  const prevMag = new Float32Array(half + 1);      // log-амплитуды (для потока)
  const prevMagsRaw = new Float32Array(half + 1);  // линейные амплитуды (для полос)
  const flux = new Float32Array(frames);
  const bandInc = new Float32Array(frames * 4); // суммарные приросты по полосам
  const bandMax = new Float32Array(frames * 4); // максимальный прирост на один бин полосы
  const rms = new Float32Array(frames); // громкость кадра — для детекта сустейна (хоулов)

  for (let f = 0; f < frames; f++) {
    const off = f * hop;
    let e = 0;
    for (let i = 0; i < N; i++) {
      const s = mono[off + i];
      e += s * s;
      re[i] = s * win[i];
      im[i] = 0;
    }
    rms[f] = Math.sqrt(e / N);
    fft(re, im);
    let d = 0;
    const bInc = f * 4;
    for (let k = 1; k <= half; k++) {
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      // Поток считаем по log-сжатой амплитуде (≈дБ): иначе один громкий
      // фрагмент задирает глобальный пол и «съедает» тихие атаки.
      const c = Math.log2(1 + m);
      mag[k] = c;
      const diff = c - prevMag[k];
      if (diff > 0) {
        d += diff * weight[k];
        const rawInc = m - prevMagsRaw[k]; // полосы — в линейной амплитуде
        const b = binBand[k];
        bandInc[bInc + b] += rawInc;
        if (rawInc > bandMax[bInc + b]) bandMax[bInc + b] = rawInc;
      }
      prevMagsRaw[k] = m;
      prevMag[k] = c;
    }
    flux[f] = d;
    if (onProgress && (f & 2047) === 2047) onProgress(f + 1, frames);
  }
  if (onProgress) onProgress(frames, frames);

  // Никакого median-фильтра по времени: атака — это однокадровый пик,
  // фильтр его уничтожит. Шум отсекает адаптивный порог ниже.
  const d3 = flux;

  // Глобальный абсолютный пол: тихие проигрыши не должны рождать ноты из шума
  const sorted = Array.from(d3).sort((a, b) => a - b);
  const p90 = sorted.length ? sorted[Math.floor(sorted.length * 0.9)] || 0 : 0;

  const minIoiFrames = Math.max(1, Math.round((cfg.minRawIOI * sampleRate) / hop));
  const durationSec = mono.length / sampleRate;

  // До maxThresholdPasses проходов: если нот слишком мало — понижаем порог
  let delta = cfg.delta;
  let floorFactor = cfg.floorFactor;
  let peaks = [];
  for (let pass = 0; pass < cfg.maxThresholdPasses; pass++) {
    peaks = pickPeaks(d3, bandInc, bandMax, cfg.medianWindow, delta, floorFactor * p90, minIoiFrames);
    if (peaks.length / durationSec >= cfg.minOnsetsPerSec || pass === cfg.maxThresholdPasses - 1) break;
    delta *= 0.7;
    floorFactor *= 0.5;
  }

  const toSec = hop / sampleRate;

  // Сустейн (материал для хоулов): после атаки RMS держится не ниже доли от
  // пика атаки (и не ниже доли медианной громкости — в тишине «хвост» не
  // тянем). Короткие провалы (2 кадра) не обрывают хвост; обрыв цепляем по
  // следующей СИЛЬНОЙ атаке (слабые вставки пропускаем) — иначе тремоло из
  // коротких ударов стало бы одной гигантской нотой.
  const fps = sampleRate / hop;
  const look = Math.max(1, Math.round((cfg.sustainLookSec || 2.8) * fps));
  const medRms = median(rms);
  const sustainByFrame = new Map();
  const sustainOf = (f, selfStrength) => {
    if (sustainByFrame.has(f)) return sustainByFrame.get(f);
    let atk = 0;
    for (let k = f; k <= Math.min(f + 3, frames - 1); k++) atk = Math.max(atk, rms[k]);
    const floor = Math.max((cfg.sustainFrac || 0.5) * atk,
      (cfg.sustainFloorFrac || 0.35) * medRms);
    // Обрыв хвоста — следующая СИЛЬНАЯ атака (сопоставимый всплеск flux).
    // Слабые вставки (хэты, призвуки) не обрывают: на живой музыке атака
    // каждые 0.1–0.3 с, и прежний обрыв «по любой следующей атаке» не оставлял
    // хоулов вообще (0–3 на весь трек).
    let nextStrong = frames;
    for (const p of peaks) {
      if (p.frame <= f) continue;
      if (p.strength >= 0.6 * selfStrength) {
        nextStrong = p.frame;
        break;
      }
    }
    const hardEnd = Math.min(frames - 1, f + look, nextStrong - 1);
    let end = f;
    let dips = 0;
    for (let k = f + 4; k <= hardEnd; k++) {
      if (rms[k] >= floor) {
        end = k;
        dips = 0;
      } else if (++dips >= 3) {
        break; // три кадра тиже порога подряд — хвост закончился
      }
    }
    const sec = Math.round((end - f) * toSec * 10000) / 10000;
    sustainByFrame.set(f, sec);
    return sec;
  };

  return {
    onsets: peaks.map((p) => ({
      t: Math.round(p.frame * toSec * 10000) / 10000,
      strength: Math.round(p.strength * 10000) / 10000,
      laneHint: p.laneHint,
      bands: p.bands.map((e) => Math.round(e * 10000) / 10000),
      sustain: sustainOf(p.frame, p.strength),
    })),
    frames,
  };
}

// Пик-пикинг: локальный максимум flux выше локальной медианы*(1+delta)+пол,
// с минимальным интервалом между пиками (при коллизии остаётся более сильный).
// Если в момент атаки несколько полос получили сильный прирост (бас+тарелки),
// добавляются отдельные onsets с laneHint — это «материал» для аккордов.
function pickPeaks(d, bandInc, bandMax, medWin, delta, floor, minIoiFrames) {
  const n = d.length;
  const peakFrames = [];
  for (let t = 1; t < n - 1; t++) {
    const v = d[t];
    if (!(v >= d[t - 1] && v > d[t + 1])) continue; // локальный максимум

    const lo = Math.max(0, t - medWin);
    const hi = Math.min(n - 1, t + medWin);
    const med = median(d.slice(lo, hi + 1));
    if (v < med * (1 + delta) + floor) continue;

    const last = peakFrames[peakFrames.length - 1];
    if (last && t - last.frame < minIoiFrames) {
      // более сильная атака «замещает» слабую
      if (v > last.strength) peakFrames.pop();
      else continue;
    }
    peakFrames.push({ frame: t, strength: v });
  }

  const out = [];
  for (const p of peakFrames) {
    const bands = [0, 0, 0, 0];
    const bmax = [0, 0, 0, 0];
    copyBands(bandInc, p.frame, bands);
    copyBands(bandMax, p.frame, bmax);
    // laneHint — полоса, содержащая самый сильный бин атаки (bmax):
    // узкий пик не «размазывается» суммарной юбкой широкой полосы и наоборот
    let main = 0;
    let best = -1;
    for (let b = 0; b < 4; b++) {
      if (bmax[b] > best) {
        best = bmax[b];
        main = b;
      }
    }
    out.push({ frame: p.frame, strength: p.strength, laneHint: main, bands });
    // Одновременные атаки других полос: если пиковый бин полосы сопоставим
    // с сильнейшим бином всего спектра (бас+тарелки) — материал для аккордов
    const peakMax = Math.max(...bmax);
    if (peakMax > 0) {
      for (let b = 0; b < 4; b++) {
        if (b !== main && bmax[b] >= 0.5 * peakMax) {
          out.push({
            frame: p.frame,
            strength: p.strength * (bmax[b] / peakMax) * 0.9,
            laneHint: b,
            bands,
          });
        }
      }
    }
  }
  return out;
}

function copyBands(bandInc, frame, dst) {
  const o = frame * 4;
  dst[0] = bandInc[o];
  dst[1] = bandInc[o + 1];
  dst[2] = bandInc[o + 2];
  dst[3] = bandInc[o + 3];
}

function median(arr) {
  const s = Array.from(arr).sort((a, b) => a - b);
  return s.length ? s[s.length >> 1] : 0;
}
