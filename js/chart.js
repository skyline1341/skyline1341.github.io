// Пост-обработка сырых onsets под конкретный уровень сложности.
// Правила: привязка атак к ритмической сетке (оценка BPM), группировка
// одновременных атак в аккорды (размер по уровню), минимальный интервал на
// одной дорожке, лимит плотности, без 3 одинаковых дорожек подряд.
// Возвращает [{t, lane}] по возрастанию t.

import { CHORD_WINDOW, NOTE_P_LEN, NOTE_H_MUL, HOLD_MIN_SEC, HOLD_MAX_SEC } from './config.js';

const SAME_LANE_MIN = 0.14; // соседние ноты ближе — визуально неразличимы на одной дорожке

// Минимальный интервал на дорожке с учётом геометрии: «хвост» плитки в глубину
// — NOTE_P_LEN·NOTE_H_MUL[lane] единиц p, то есть ·approach секунд. Иначе одна
// плитка наезжает на предыдущую (тот самый глич «нота на ноту»).
function laneGapFor(lane, diff) {
  return Math.max(diff.minIOI, SAME_LANE_MIN, NOTE_P_LEN * NOTE_H_MUL[lane] * diff.approach * 1.15);
}

// Полос анализа всегда 4, а дорожек у «Психа» 6: раскладываем полосы по
// крайним и околоцентральным дорожкам (бас слева, верх справа).
const BAND6 = [0, 2, 3, 5];

// Упорядоченные кандидаты дорожек для атаки: сначала «свои» дорожки полос
// (по энергии/подсказке анализа), затем оставшиеся дорожки (1 и 4 для 6-полосного
// поля). Без остатка в конце полосы 1 и 4 были бы недостижимы.
function laneCandidates(lanes, prefBands) {
  const out = [];
  for (const b of prefBands) {
    const l = lanes > 4 ? BAND6[b] : b;
    if (!out.includes(l)) out.push(l);
  }
  for (let l = 0; l < lanes; l++) if (!out.includes(l)) out.push(l);
  return out;
}

// полосы группы, отсортированные по энергии (сильная первая)
const byEnergy = (bands) =>
  bands.map((e, l) => [e, l]).sort((a, b) => b[0] - a[0]).map(([, l]) => l);

// Пред-шаг: привязка атак к ритмической сетке. Оцениваем период T по максимальной
// векторной согласованности |Σ e^{i2πt/T}|/N в музыкальном диапазоне 50–180 BPM,
// затем сдвигаем onsets к ближайшему полутакту (T/2), ТОЛЬКО если сдвиг мал.
// Явного пульса нет (R низкий) — времена не трогаем вообще.
function snapToGrid(onsets) {
  if (onsets.length < 8) return onsets;
  const strength = (T) => {
    let sx = 0, sy = 0;
    for (const o of onsets) {
      const a = (2 * Math.PI * o.t) / T;
      sx += Math.cos(a);
      sy += Math.sin(a);
    }
    return Math.hypot(sx, sy) / onsets.length;
  };
  let bestT = 0;
  let bestR = 0;
  for (let T = 60 / 180; T <= 60 / 50; T *= 1.02) {
    const R = strength(T);
    if (R > bestR) { bestR = R; bestT = T; }
  }
  // уточняем период вокруг пика мелким шагом (погрешность грубого скана ~1%)
  const lo = bestT / 1.02;
  const hi = bestT * 1.02; // границы фиксируем: bestT внутри цикла меняется
  for (let T = lo; T <= hi; T *= 1.002) {
    const R = strength(T);
    if (R > bestR) { bestR = R; bestT = T; }
  }
  if (bestR < 0.5) return onsets; // пульс не уверенный — оставляем как есть

  const half = bestT / 2;
  const maxShift = Math.min(0.09, 0.25 * bestT);
  const snapped = onsets.map((o) => {
    const t2 = Math.round(o.t / half) * half;
    return Math.abs(t2 - o.t) <= maxShift
      ? { ...o, t: Math.round(t2 * 10000) / 10000 }
      : o;
  });
  snapped.sort((a, b) => a.t - b.t);

  // схлопнувшиеся на один момент атаки объединяем (сильнейшая задаёт laneHint)
  const out = [];
  for (const o of snapped) {
    const last = out[out.length - 1];
    if (last && o.t - last.t < 0.012) {
      last.bands = last.bands.map((e, i) => Math.max(e, o.bands[i]));
      last.sustain = Math.max(last.sustain || 0, o.sustain || 0);
      if (o.strength > last.strength) {
        last.strength = o.strength;
        last.laneHint = o.laneHint;
      }
    } else {
      out.push(o);
    }
  }
  return out;
}

export function buildChart(rawOnsets, diff, durationSec) {
  if (!rawOnsets.length) return [];
  const lanes = diff.lanes || 4; // «Псих» — 6 дорожек, остальные — 4
  const onsets = snapToGrid(rawOnsets);

  // 1) Группируем атаки, попавшие в окно CHORD_WINDOW, в аккорды
  const groups = [];
  for (const o of onsets) {
    const last = groups[groups.length - 1];
    if (last && o.t - last.endT <= CHORD_WINDOW) {
      last.items.push(o);
      last.endT = Math.max(last.endT, o.t);
    } else {
      groups.push({ t: o.t, endT: o.t, items: [o] });
    }
  }
  for (const g of groups) g.t = Math.round(((g.t + g.endT) / 2) * 10000) / 10000;

  // 2) Кандидаты дорожек для группы: ранжирование по энергии полос (сильнейшая атака — главная)
  for (const g of groups) {
    g.items.sort((a, b) => b.strength - a.strength);
    g.ranked = [];
    for (const it of g.items) {
      // laneHint из сырого анализа (сильная полоса атаки) приоритетнее простого argmax
      const energy = byEnergy(it.bands);
      const pref = it.laneHint !== undefined && it.laneHint !== null
        ? [it.laneHint, ...energy]
        : energy;
      const preferred = laneCandidates(lanes, pref);
      const lane = preferred.find((l) => !g.ranked.some((r) => r.lane === l));
      if (lane !== undefined) {
        g.ranked.push({ lane, strength: it.strength, bands: it.bands.slice(), sustain: it.sustain || 0 });
      }
    }
    // 3) Размер аккорда по уровню сложности
    g.selected = g.ranked.slice(0, Math.max(1, diff.maxChord));
  }

  // 4) Линейизация; конфликт «одна дорожка слишком близко» → перенос на свободную полосу.
  //    Зазор — по геометрии дорожки (см. laneGapFor): нота не должна налезать на предыдущую.
  const notes = [];
  const lastInLane = new Array(lanes).fill(-1e9);
  for (const g of groups) {
    for (const cand of g.selected) {
      let lane = cand.lane;
      if (g.t - lastInLane[lane] < laneGapFor(lane, diff)) {
        const free = laneCandidates(lanes, byEnergy(cand.bands)).find(
          (l) =>
            l !== lane &&
            !g.selected.some((s) => s.lane === l) &&
            g.t - lastInLane[l] >= laneGapFor(l, diff)
        );
        if (free !== undefined) lane = free;
      }
      notes.push({ t: g.t, lane, strength: cand.strength, bands: cand.bands, sustain: cand.sustain });
      lastInLane[lane] = g.t;
    }
  }

  // 5) Прореживание плотности: в скользящем окне 2 с не больше maxDensity*2 нот —
  //    weakest-in-window выпадает, чтобы чарт оставался играбельным
  const maxInWin = Math.max(2, Math.round(diff.maxDensity * 2));
  const survivors = [];
  for (const n of notes) {
    survivors.push(n);
    let lo = survivors.length - 1;
    while (lo > 0 && n.t - survivors[lo - 1].t <= 2) lo--;
    if (survivors.length - lo > maxInWin) {
      let wi = lo;
      for (let i = lo + 1; i < survivors.length; i++) {
        if (survivors[i].strength < survivors[wi].strength) wi = i;
      }
      survivors.splice(wi, 1);
    }
  }

  // 6) Три одинаковые дорожки подряд → третью переносим на вторую по энергии полосу,
  //    но только на ГЕОМЕТРИЧЕСКИ свободную: иначе перенос сам создаёт наложение
  //    в чужой дорожке (регресс требования «нота не налезает на ноту своей дорожки»).
  const maxLaneGap = Math.max(...Array.from({ length: lanes }, (_, l) => laneGapFor(l, diff)));
  const laneFreeAt = (i, lane) => {
    const gap = laneGapFor(lane, diff);
    for (let j = i - 1; j >= 0 && survivors[i].t - survivors[j].t <= maxLaneGap; j--) {
      if (survivors[j].lane === lane && survivors[i].t - survivors[j].t < gap) return false;
    }
    for (let j = i + 1; j < survivors.length && survivors[j].t - survivors[i].t <= maxLaneGap; j++) {
      if (survivors[j].lane === lane && survivors[j].t - survivors[i].t < gap) return false;
    }
    return true;
  };
  for (let i = 2; i < survivors.length; i++) {
    const a = survivors[i];
    if (a.lane === survivors[i - 1].lane && a.lane === survivors[i - 2].lane) {
      const alt = laneCandidates(lanes, byEnergy(a.bands))
        .find((l) => l !== a.lane && laneFreeAt(i, l));
      if (alt !== undefined) a.lane = alt; // свободной нет — оставляем: последовательность важнее
    }
  }

  // 7) Хоулы: нота с длинным сустейном становится тянущейся, но только если
  //    хвост успевает закончиться ДО следующей ноты этой же дорожки (с её
  //    геометрическим зазором) — иначе хвост наедет на следующую плитку.
  const lastIdxInLane = new Array(lanes).fill(-1); // следующий индекс той же дорожки (справа налево)
  const nextInLane = new Array(survivors.length).fill(-1);
  for (let i = survivors.length - 1; i >= 0; i--) {
    nextInLane[i] = lastIdxInLane[survivors[i].lane];
    lastIdxInLane[survivors[i].lane] = i;
  }
  // Порог «длинного звука» зависит от сложности (diff.holdGate): на высших
  // уровнях даже средние по длине звуки становятся хоулами — длинных нот больше.
  const gate = Math.max(HOLD_MIN_SEC, diff.holdGate || HOLD_MIN_SEC);
  for (let i = 0; i < survivors.length; i++) {
    const n = survivors[i];
    if (!n.sustain || n.sustain < gate) continue;
    let hold = Math.min(n.sustain, HOLD_MAX_SEC);
    const j = nextInLane[i];
    if (j >= 0) {
      // следующий старт обязан остаться заEnd-хвоста + зазор дорожки
      hold = Math.min(hold, survivors[j].t - n.t - laneGapFor(n.lane, diff) - 0.05);
    }
    if (hold >= HOLD_MIN_SEC) n.holdSec = Math.round(hold * 100) / 100;
  }

  // Чистим служебные поля
  return survivors
    .sort((a, b) => a.t - b.t)
    .map((n) => {
      const out = { t: n.t, lane: n.lane };
      if (n.holdSec) out.holdSec = n.holdSec;
      return out;
    });
}
