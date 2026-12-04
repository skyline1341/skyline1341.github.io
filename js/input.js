// Ввод: клавиши по e.code (не зависит от раскладки) + pointerdown по колонкам
// (мультитач: каждое касание — отдельное событие). Повтор клавиши игнорируется.
// Настроены и события отпускания (keyup/pointerup) — нужны для тянущихся нот.

import { LANE_KEYS, LANE_KEYS_6, HIT_LINE_FRAC, PERSP_TOP } from './config.js';

export function bindInput(stageEl, onLaneDown, onLaneUp, lanes = 4) {
  // таблица клавиш строится под режим: 4 дорожки — D F J K + стрелки,
  // 6 («Псих») — S D F J K L без стрелок
  const KEY_TO_LANE = new Map();
  (lanes >= 6 ? LANE_KEYS_6 : LANE_KEYS).forEach((codes, lane) => {
    for (const c of codes) KEY_TO_LANE.set(c, lane);
  });
  const onKeyDown = (e) => {
    const lane = KEY_TO_LANE.get(e.code);
    if (lane === undefined) return;
    e.preventDefault(); // стрелки не должны скроллить страницу
    if (e.repeat) return;
    onLaneDown(lane);
  };
  const onKeyUp = (e) => {
    const lane = KEY_TO_LANE.get(e.code);
    if (lane === undefined) return;
    if (onLaneUp) onLaneUp(lane);
  };
  // Дорожка берётся не по x/column — поле сужается к верху. Обратная перспектива:
  // сначала глубина p из y (y = hitY·(1−p)/(1+C·p)), потом «распрямление» x
  // обратно в плоскость хит-линии: xHit = w/2 + (x − w/2)/f.
  // pointerId → дорожка: отпускание пальца/мыши завершает удержание именно
  // той дорожки, с которой началось касание.
  const pointerLane = new Map();
  const onPointer = (e) => {
    if (!e.isPrimary && e.pointerType === 'mouse') return;
    const rect = stageEl.getBoundingClientRect();
    const w = rect.width;
    const hitY = rect.height * HIT_LINE_FRAC;
    const C = 1 / PERSP_TOP - 1;
    const x = e.clientX - rect.left;
    const y = Math.min(Math.max(e.clientY - rect.top, 0), rect.height);
    const D = Math.max(0.25, 1 + C * ((hitY - y) / (hitY + C * y))); // тот же clamp, что и в сцене
    const f = 1 / D;
    const xHit = w / 2 + (x - w / 2) / f;
    const lane = Math.min(lanes - 1, Math.max(0, Math.floor((xHit / w) * lanes)));
    pointerLane.set(e.pointerId, lane);
    onLaneDown(lane);
  };
  // pointerup ловим на window: палец/курсор мог уйти за сцену,
  // а pointercancel — прерванные жесты/скролл на мобильных
  const onPointerEnd = (e) => {
    const lane = pointerLane.get(e.pointerId);
    if (lane === undefined) return;
    pointerLane.delete(e.pointerId);
    if (onLaneUp) onLaneUp(lane);
  };

  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);
  stageEl.addEventListener('pointerdown', onPointer);
  window.addEventListener('pointerup', onPointerEnd);
  window.addEventListener('pointercancel', onPointerEnd);

  return () => {
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    stageEl.removeEventListener('pointerdown', onPointer);
    window.removeEventListener('pointerup', onPointerEnd);
    window.removeEventListener('pointercancel', onPointerEnd);
  };
}
