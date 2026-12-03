// Игровой цикл: часы трека → позиция нот, judgement (Perfect/Good/Miss),
// счёт с комбо-множителем, пауза/резюм, экран результатов по окончании.

import { Scene } from './scene.js';
import { bindInput } from './input.js';
import {
  PERFECT_WIN, GOOD_WIN, MISS_AFTER,
  SCORE_PERFECT, SCORE_GOOD, SCORE_MISS, COMBO_CAP,
  LEAD_IN_SEC, START_FLASH_SEC,
} from './config.js';

let current = null; // предыдущий экземпляр — уничтожаем сцену при рестарте

export function startGame({ engine, chart, duration, diff, getCalMs, onEnd }) {
  if (current) current.dispose();

  const notes = chart.map((n) => ({ t: n.t, lane: n.lane, status: 'pending' }));
  let first = 0; // индекс первого неразобранного (notes отсортированы по t)
  let beatPtr = 0; // след. нота для визуального «бита» светомузыки
  let score = 0;
  let combo = 0;
  let maxCombo = 0;
  let perfect = 0;
  let good = 0;
  let miss = 0;
  let paused = false;
  let ended = false;
  let lastTapLane = -1; // для e2e: в какую дорожку реально попал тап/клавиша

  const stage = document.getElementById('stage');
  const hudScore = document.getElementById('hud-score');
  const hudCombo = document.getElementById('hud-combo');
  const judgeEl = document.getElementById('judge');
  const pauseOverlay = document.getElementById('pause-overlay');
  const cdEl = document.getElementById('countdown');

  // предстартовый отсчёт по часам трека: songTime < 0 всё это время,
  // поэтому цифры меняются синхронно со звуком, а не по таймеру UI
  let cdText = '';
  function updateCountdown(st) {
    let text = '';
    // clamp: при отрицательной калибровке songTime чуть ниже -LEAD_IN_SEC,
    // иначе на мгновение мелькнуло бы «4»
    if (st < 0) text = String(Math.min(LEAD_IN_SEC, Math.ceil(-st))); // 3 · 2 · 1
    else if (st < START_FLASH_SEC) text = 'СТАРТ!';     // короткая вспышка на старте
    if (text === cdText) return; // не перезапускаем анимацию каждый кадр
    cdText = text;
    if (text) {
      cdEl.textContent = text;
      cdEl.classList.remove('hidden');
      cdEl.classList.remove('pop');
      void cdEl.offsetWidth; // перезапуск CSS-анимации появления
      cdEl.classList.add('pop');
    } else {
      cdEl.classList.add('hidden');
      cdEl.classList.remove('pop');
    }
  }

  const scene = new Scene(stage);
  scene.setApproach(diff.approach); // зона Perfect/Good под скорость этой сложности

  // калибровка: положительное значение «отодвигает» ноты позже (компенсация задержки звука)
  const songTime = () => engine.getTime() - getCalMs() / 1000;

  function popup(text, cls) {
    judgeEl.classList.remove('perfect', 'good', 'miss');
    void judgeEl.offsetWidth; // перезапуск CSS-анимации
    judgeEl.textContent = text;
    judgeEl.classList.add(cls);
  }

  function updateHud() {
    hudScore.textContent = String(score);
    hudCombo.textContent = combo > 1 ? `×${combo}` : '';
  }

  function hitLane(lane) {
    if (paused || ended) return;
    lastTapLane = lane;
    const st = songTime();
    if (st < 0) {
      // предстартовый отсчёт: нот ещё нет — тап только подсвечивает дорожку,
      // без Miss-штрафа (иначе случайные тапы под «3·2·1» портили бы статистику)
      scene.flashLane(lane);
      return;
    }
    let best = null;
    let bestDt = Infinity;
    for (let i = first; i < notes.length; i++) {
      const n = notes[i];
      if (n.t - st > GOOD_WIN) break; // дальше по времени — уже не долететь
      if (n.status !== 'pending' || n.lane !== lane) continue;
      const d = Math.abs(n.t - st);
      if (d < bestDt) {
        bestDt = d;
        best = n;
      }
    }
    scene.flashLane(lane);
    if (!best || bestDt > GOOD_WIN) {
      // Пустой тап (в окне нет ни одной ноты) — «промах»: минус половина
      // награды и сброс комбо, чтобы спам по всем клавишам был убыточным.
      score = Math.max(0, score - SCORE_MISS);
      combo = 0;
      miss++;
      popup('Miss', 'miss');
      updateHud();
      return;
    }

    best.status = 'hit';
    combo++;
    if (combo > maxCombo) maxCombo = combo;
    const mult = 1 + Math.min(combo, COMBO_CAP) / COMBO_CAP; // до ×2
    if (bestDt <= PERFECT_WIN) {
      perfect++;
      score += Math.round(SCORE_PERFECT * mult);
      popup('Perfect', 'perfect');
      scene.perfectBurst(lane); // кольцо + двойные частицы — заметнее, чем Good
    } else {
      good++;
      score += Math.round(SCORE_GOOD * mult);
      popup('Good', 'good');
      scene.burst(lane);
    }
    updateHud();
  }

  const unbindInput = bindInput(stage, hitLane);

  // Escape — пауза / продолжить (тот же переключатель, что и кнопки оверлея)
  const onKeyGlobal = (e) => {
    if (e.code !== 'Escape' || ended) return;
    e.preventDefault();
    if (paused) resume();
    else pause();
  };
  window.addEventListener('keydown', onKeyGlobal);
  const unbindGlobal = () => window.removeEventListener('keydown', onKeyGlobal);

  function autoMiss(st) {
    while (first < notes.length) {
      const n = notes[first];
      if (n.status !== 'pending') {
        first++;
        continue;
      }
      if (n.t < st - MISS_AFTER) {
        n.status = 'missed';
        miss++;
        score = Math.max(0, score - SCORE_MISS); // пропущенная нота — тот же штраф
        combo = 0;
        popup('Miss', 'miss');
        updateHud();
        first++;
      } else {
        break;
      }
    }
  }

  function finish() {
    if (ended) return;
    ended = true;
    engine.stop();
    scene.app.ticker.stop();
    unbindInput();
    unbindGlobal();
    const total = notes.length || 1;
    onEnd({
      score,
      perfect,
      good,
      miss,
      maxCombo,
      accuracy: (perfect + 0.6 * good) / total,
    });
  }

  const tick = () => {
    if (paused || ended) return;
    const dt = scene.app.ticker.deltaMS / 1000;
    const st = songTime();
    // светомузыка в такт: каждая нота, пересёкшая хит-линию, даёт импульс своей
    // дорожке (попал или промахнулся — пульс идёт по музыке, не по действиям игрока)
    while (beatPtr < notes.length && notes[beatPtr].t <= st) {
      scene.beat(notes[beatPtr].lane);
      beatPtr++;
    }
    autoMiss(st);
    updateCountdown(st);
    scene.renderNotes(notes, st, diff.approach);
    scene.updateFx(dt);
    scene.app.render();
    if (first >= notes.length && st >= duration - 0.05) finish();
  };
  // autoStart:false в конструкторе — тикер нужно запустить явно
  scene.app.ticker.add(tick);
  scene.app.ticker.start();

  function pause() {
    if (ended || paused) return;
    paused = true;
    engine.pause();
    pauseOverlay.classList.remove('hidden');
  }

  function resume() {
    if (!paused) return;
    paused = false;
    pauseOverlay.classList.add('hidden');
    engine.resume();
  }

  const api = {
    pause,
    resume,
    stats: () => ({ score, perfect, good, miss, maxCombo, remaining: notes.length - first }),
    songTime,
    notesTotal: notes.length,
    // для e2e: копия нот со статусами (t, lane, status)
    getNotes: () => notes.map((n) => ({ t: n.t, lane: n.lane, status: n.status })),
    isPaused: () => paused,
    // для e2e: активны ли сейчас разряды молнии Perfect
    boltCount: () => scene.boltLife.reduce((acc, v) => acc + (v > 0 ? 1 : 0), 0),
    lastTap: () => lastTapLane, // для e2e: проверка тапа по перспективной дорожке
    bolt: (lane) => scene.perfectBurst(lane), // для e2e: вызвать молнию без попадания
    dispose: () => {
      engine.stop(); // при выходе из паузы трек не должен остаться играть
      scene.app.ticker.stop();
      unbindInput();
      unbindGlobal();
      scene.destroy();
      if (current === api) current = null;
    },
  };
  current = api;

  // трек и часы стартуют вместе (из того же user gesture), но с предстартовой
  // паузой LEAD_IN_SEC: игрок видит «3 · 2 · 1 — СТАРТ!», ноты успевают долететь
  engine.play(0, LEAD_IN_SEC);
  return api;
}
