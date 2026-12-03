// Ввод: клавиши по e.code (не зависит от раскладки) + pointerdown по колонкам
// (мультитач: каждое касание — отдельное событие). Повтор клавиши игнорируется.

import { LANE_KEYS, HIT_LINE_FRAC, PERSP_TOP } from './config.js';

const KEY_TO_LANE = new Map();
LANE_KEYS.forEach((codes, lane) => {
  for (const c of codes) KEY_TO_LANE.set(c, lane);
});

export function bindInput(stageEl, onLaneDown) {
  const onKeyDown = (e) => {
    const lane = KEY_TO_LANE.get(e.code);
    if (lane === undefined) return;
    e.preventDefault(); // стрелки не должны скроллить страницу
    if (e.repeat) return;
    onLaneDown(lane);
  };
  // Дорожка берётся не по x/column — поле сужается к верху. Обратная перспектива:
  // сначала глубина p из y (y = hitY·(1−p)/(1+C·p)), потом «распрямление» x
  // обратно в плоскость хит-линии: xHit = w/2 + (x − w/2)/f.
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
    const lane = Math.min(3, Math.max(0, Math.floor((xHit / w) * 4)));
    onLaneDown(lane);
  };

  window.addEventListener('keydown', onKeyDown);
  stageEl.addEventListener('pointerdown', onPointer);

  return () => {
    window.removeEventListener('keydown', onKeyDown);
    stageEl.removeEventListener('pointerdown', onPointer);
  };
}
