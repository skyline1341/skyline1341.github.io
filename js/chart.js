// Пост-обработка сырых onsets под конкретный уровень сложности.
// Правила: привязка атак к ритмической сетке (оценка BPM), группировка
// одновременных атак в аккорды (размер по уровню), минимальный интервал на
// одной дорожке, лимит плотности, без 3 одинаковых дорожек подряд.
// Возвращает [{t, lane}] по возрастанию t.

import { CHORD_WINDOW } from './config.js';

const SAME_LANE_MIN = 0.14; // соседние ноты ближе — визуально неразличимы на одной дорожке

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
      const byEnergy = it.bands.map((e, l) => [e, l]).sort((a, b) => b[0] - a[0]).map(([, l]) => l);
      const preferred = it.laneHint !== undefined && it.laneHint !== null
        ? [it.laneHint, ...byEnergy]
        : byEnergy;
      const lane = preferred.find((l) => !g.ranked.some((r) => r.lane === l));
      if (lane !== undefined) {
        g.ranked.push({ lane, strength: it.strength, bands: it.bands.slice() });
      }
    }
    // 3) Размер аккорда по уровню сложности
    g.selected = g.ranked.slice(0, Math.max(1, diff.maxChord));
  }

  // 4) Линейизация; конфликт «одна дорожка слишком близко» → перенос на свободную полосу
  const notes = [];
  const lastInLane = [-1e9, -1e9, -1e9, -1e9];
  const laneGap = Math.max(diff.minIOI, SAME_LANE_MIN);
  for (const g of groups) {
    for (const cand of g.selected) {
      let lane = cand.lane;
      if (g.t - lastInLane[lane] < laneGap) {
        const free = cand.bands
          .map((e, l) => [e, l])
          .sort((a, b) => b[0] - a[0])
          .find(
            ([, l]) =>
              l !== lane &&
              !g.selected.some((s) => s.lane === l) &&
              g.t - lastInLane[l] >= laneGap
          );
        if (free) lane = free[1];
      }
      notes.push({ t: g.t, lane, strength: cand.strength, bands: cand.bands });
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

  // 6) Три одинаковые дорожки подряд → третью переносим на вторую по энергии полосу
  for (let i = 2; i < survivors.length; i++) {
    const a = survivors[i];
    if (a.lane === survivors[i - 1].lane && a.lane === survivors[i - 2].lane) {
      const alt = a.bands
        .map((e, l) => [e, l])
        .sort((x, y) => y[0] - x[0])
        .find(([, l]) => l !== a.lane);
      if (alt) a.lane = alt[1];
    }
  }

  // Чистим служебные поля
  return survivors
    .sort((a, b) => a.t - b.t)
    .map((n) => ({ t: n.t, lane: n.lane }));
}
