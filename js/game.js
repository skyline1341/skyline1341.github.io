// Игровой цикл: часы трека → позиция нот, judgement (Превосходно/Хорошо/Мимо),
// счёт с комбо-множителем, тянущиеся ноты (удержание), пауза/резюм,
// экран результатов по окончании.

import { Scene } from './scene.js';
import { bindInput } from './input.js';
import {
  PERFECT_WIN, GOOD_WIN, MISS_AFTER,
  SCORE_PERFECT, SCORE_GOOD, SCORE_MISS, COMBO_CAP,
  LEAD_IN_SEC, START_FLASH_SEC,
} from './config.js';

let current = null; // предыдущий экземпляр — уничтожаем сцену при рестарте

// «mm:ss» для таймера обратного отсчёта
function fmtTime(sec) {
  const s = Math.max(0, Math.ceil(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function startGame({ engine, chart, duration, diff, getCalMs, onEnd }) {
  if (current) current.dispose();

  const notes = chart.map((n) => ({ t: n.t, lane: n.lane, holdSec: n.holdSec || 0, status: 'pending' }));
  let first = 0; // индекс первого неразобранного (notes отсортированы по t)
  let beatPtr = 0; // след. нота для визуального «бита» светомузыки
  let score = 0;
  let combo = 0;
  let holdScoreTotal = 0; // очки именно от удержаний (для e2e: не путать с мисс-штрафами)
  let maxCombo = 0;
  let perfect = 0;
  let good = 0;
  let miss = 0;
  let paused = false;
  let ended = false;
  let lastTapLane = -1; // для e2e: в какую дорожку реально попал тап/клавиша

  // Максимум очков: если каждая нота сыграна в Perfect с растущим комбо,
  // а хоулы дотянуты до конца (база удержания = та же награда за секунду)
  let maxScore = 0;
  for (let i = 0; i < notes.length; i++) {
    const mult = 1 + Math.min(i + 1, COMBO_CAP) / COMBO_CAP;
    maxScore += Math.round(SCORE_PERFECT * mult * (1 + (notes[i].holdSec || 0)));
  }

  // Активные удержания: lane → { n, base, lastT, acc }
  const holdActive = new Map();

  const stage = document.getElementById('stage');
  const hudScore = document.getElementById('hud-score');
  const hudCombo = document.getElementById('hud-combo');
  const hudTime = document.getElementById('hud-time');
  const judgeEl = document.getElementById('judge');
  const pauseOverlay = document.getElementById('pause-overlay');
  const cdEl = document.getElementById('countdown');

  // чистый судейский ярлык: без этого с прошлой партии мог свететься «Мимо»
  judgeEl.textContent = '';
  judgeEl.classList.remove('perfect', 'good', 'miss');

  const hudDelta = document.getElementById('hud-delta');
  hudDelta.textContent = '';
  hudDelta.classList.remove('show', 'fade', 'pos', 'neg');

  // Дельта очков рядом со счётом: «+303» лаймовым, «−150» красным.
  // Каждое изменение — новая вспышка «выныривания» (анимация delta-pop), а не
  // просто смена цифры. Серии одинакового знака в коротком окне (1.2 с) копятся
  // в одно число: промахнулся трижды подряд — видно «−450», а не вечное «−150».
  let deltaTimer = 0;
  let deltaVal = 0;      // накопленное показанное значение
  let deltaAt = 0;       // когда последний раз показали
  function showDelta(delta) {
    if (!delta) return;
    const now = performance.now();
    if (deltaVal !== 0 && Math.sign(deltaVal) === Math.sign(delta) && now - deltaAt < 1200) {
      deltaVal += delta; // та же серия — растим число
    } else {
      deltaVal = delta;  // новый знак/пауза — новая дельта
    }
    deltaAt = now;
    hudDelta.textContent = `${deltaVal > 0 ? '+' : '−'}${Math.abs(deltaVal)}`;
    hudDelta.classList.remove('pos', 'neg', 'fade', 'show');
    hudDelta.classList.add(deltaVal > 0 ? 'pos' : 'neg');
    void hudDelta.offsetWidth; // перезапуск CSS-анимации выныривания
    hudDelta.classList.add('show');
    clearTimeout(deltaTimer);
    deltaTimer = setTimeout(() => {
      hudDelta.classList.remove('show');
      hudDelta.classList.add('fade'); // плавное угасание
    }, 1000);
  }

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

  const scene = new Scene(stage, diff.lanes || 4); // «Псих» — 6 дорожек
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
    // Очки — с разрядами («12 345»). «Иксы» ниже: счётчик попаданий «Комбо ×N»
    // и фактический множитель — он растёт мягко (+0.01 за попадание, потолок ×2),
    // а не «×10/×20», как выглядело старое голое число комбо.
    hudScore.textContent = score.toLocaleString('ru-RU');
    hudCombo.textContent = combo > 1
      ? `Комбо ×${combo} · ×${multNow().toFixed(2).replace('.', ',')}`
      : '';
  }

  // таймер «осталось / всего» — обновляем только при смене секунды
  let lastTimeStr = '';
  function updateTime(st) {
    const s = `${fmtTime(duration - st)} / ${fmtTime(duration)}`;
    if (s === lastTimeStr) return;
    lastTimeStr = s;
    hudTime.textContent = s;
  }

  const multNow = () => 1 + Math.min(combo, COMBO_CAP) / COMBO_CAP;

  function pressLane(lane) {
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
      const beforeTap = score;
      score = Math.max(0, score - SCORE_MISS);
      combo = 0;
      miss++;
      popup('Мимо', 'miss');
      updateHud();
      showDelta(score - beforeTap); // отрицательная дельта (красная)
      return;
    }

    combo++;
    if (combo > maxCombo) maxCombo = combo;
    const mult = multNow();
    let base;
    if (bestDt <= PERFECT_WIN) {
      perfect++;
      base = SCORE_PERFECT;
      score += Math.round(base * mult);
      popup('Превосходно', 'perfect');
      scene.perfectBurst(lane); // кольцо + двойные частицы — заметнее, чем «Хорошо»
    } else {
      good++;
      base = SCORE_GOOD;
      score += Math.round(base * mult);
      popup('Хорошо', 'good');
      scene.burst(lane);
    }
    showDelta(Math.round(base * mult)); // положительная дельта (лаймовая)

    if (best.holdSec > 0) {
      // если на дорожке ещё тянется предыдущая нота — закрываем её с
      // начислением: иначе «висящий» holding заблокирует дорожку навсегда
      const prev = holdActive.get(lane);
      if (prev) {
        accrueSustain(prev, st);
        flushHoldDelta(prev);
        prev.n.status = 'hit';
      }
      // голова нажата — начинаем удержание: + base·множитель каждую секунду.
      // Множитель ФИКСИРУЕМ моментом головы: иначе комбо, набранное следующими
      // нотами во время удержания, поднимает выплату выше «maxScore» на итогах.
      // Ранний тап (до n.t) удержанием не оплачивается — считаем от головы.
      best.status = 'holding';
      holdActive.set(lane, {
        n: best, base, mult, lastT: Math.max(st, best.t), acc: 0,
        dAccrued: 0, dShownAt: 0, // накопленная, ещё не показанная дельта HUD
      });
    } else {
      best.status = 'hit';
    }
    updateHud();
  }

  function releaseLane(lane) {
    const h = holdActive.get(lane);
    if (!h) return;
    accrueSustain(h, songTime());
    flushHoldDelta(h);
    h.n.status = 'hit'; // раннее отпускание — что накручено, то накручено
    holdActive.delete(lane);
  }

  // дельту удержания показываем пачками, а не каждый кадр: при base·mult
  // 150–600 очк/с «капли» идут почти в каждом кадре, и pop-анимация
  // перезапускалась бы 60 раз в секунду (дёргается + reflow каждый кадр)
  function flushHoldDelta(h) {
    if (!h.dAccrued) return;
    showDelta(h.dAccrued);
    h.dAccrued = 0;
  }

  // начисление очков удержания до момента upto (не позже конца ноты)
  function accrueSustain(h, upto) {
    const endT = h.n.t + h.n.holdSec;
    const to = Math.min(upto, endT);
    if (to > h.lastT) {
      h.acc += h.base * h.mult * (to - h.lastT);
      const whole = Math.floor(h.acc);
      if (whole > 0) {
        score += whole;
        holdScoreTotal += whole;
        h.acc -= whole;
        updateHud();
        // накопленное удержанием копится в зелёную дельту пачками (см. flushHoldDelta)
        h.dAccrued += whole;
        const now = performance.now();
        if (now - h.dShownAt >= 150) { flushHoldDelta(h); h.dShownAt = now; }
      }
    }
    h.lastT = Math.max(h.lastT, upto);
  }

  const unbindInput = bindInput(stage, pressLane, releaseLane, diff.lanes || 4);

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
        const beforeMiss = score;
        score = Math.max(0, score - SCORE_MISS); // пропущенная нота — тот же штраф
        combo = 0;
        popup('Мимо', 'miss');
        updateHud();
        showDelta(score - beforeMiss); // красная дельта за пропуск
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
      maxScore,
      perfect,
      good,
      miss,
      maxCombo,
      difficulty: diff.name,
      difficultyId: diff.id,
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
    updateTime(st);
    // удержания: капают очки каждую секунду, полная тяга — маленький бёрст
    for (const [lane, h] of holdActive) {
      accrueSustain(h, st);
      if (st >= h.n.t + h.n.holdSec) {
        flushHoldDelta(h);
        h.n.status = 'hit';
        holdActive.delete(lane);
        scene.burst(lane, 10);
      }
    }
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
    stats: () => ({ score, perfect, good, miss, maxCombo, maxScore, remaining: notes.length - first }),
    songTime,
    notesTotal: notes.length,
    // для e2e: копия нот со статусами (t, lane, status, holdSec)
    getNotes: () => notes.map((n) => ({ t: n.t, lane: n.lane, status: n.status, holdSec: n.holdSec })),
    isPaused: () => paused,
    // для e2e: активны ли сейчас разряды молнии Perfect
    boltCount: () => scene.boltLife.reduce((acc, v) => acc + (v > 0 ? 1 : 0), 0),
    lastTap: () => lastTapLane, // для e2e: проверка тапа по перспективной дорожке
    holdCount: () => holdActive.size, // для e2e: сколько нот сейчас удерживается
    holdScore: () => holdScoreTotal, // для e2e: очки, начисленные именно удержанием
    // для e2e/отладки: что именно сейчас тянется и сколько уже накапало
    holdDump: () => [...holdActive.values()].map((h) => ({
      t: h.n.t, holdSec: h.n.holdSec, lastT: +h.lastT.toFixed(3),
      acc: +h.acc.toFixed(1), base: h.base, mult: +h.mult.toFixed(2),
    })),
    bolt: (lane) => scene.perfectBurst(lane), // для e2e: вызвать молнию без попадания
    dispose: () => {
      engine.stop(); // при выходе из паузы трек не должен остаться играть
      scene.app.ticker.stop();
      unbindInput();
      unbindGlobal();
      clearTimeout(deltaTimer); // HUD-таймер переживает выход из игры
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
