// Рендер на PixiJS: фон дорожек, хит-линия, ноты (перспективные плитки-Mesh,
// текстуры со свечением генерируются один раз), частицы (blend 'add', cap),
// вспышки дорожек, молния на Perfect, геометрические фигурки на фоне.
// Позиция ноты считается ТОЛЬКО от songTime: глубина p = (t − songTime)/approach.

import {
  LANE_COLORS, HIT_LINE_FRAC, NOTE_H_FRAC, NOTE_H_MUL, NOTE_P_LEN,
  PARTICLE_CAP, PERFECT_WIN, GOOD_WIN, PERSP_TOP, IND_LIGHT_SEC,
} from './config.js';

// PixiJS 7 не экспортирует lerpColor — смешиваем 0xRRGGBB сами
function lerpColor(a, b, k) {
  const r = (((a >> 16) & 255) + (((b >> 16) & 255) - ((a >> 16) & 255)) * k) & 255;
  const g = (((a >> 8) & 255) + (((b >> 8) & 255) - ((a >> 8) & 255)) * k) & 255;
  const bl = ((a & 255) + ((b & 255) - (a & 255)) * k) & 255;
  return (r << 16) | (g << 8) | bl;
}
const STAR_COUNT = 150;
const BEAM_COLORS = [0x22d3ee, 0xa3e635, 0xe879f9, 0xfbbf24, 0x7dd3fc];

// Мягкий луч «светомузыки»: вертикальная градиентная полоса, гаснущая к концу.
function makeBeamTexture() {
  const W = 128, H = 1024;
  const c = document.createElement('canvas');
  c.width = W; c.height = H;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, W, 0);
  g.addColorStop(0, 'rgba(255,255,255,0)');
  g.addColorStop(0.5, 'rgba(255,255,255,0.9)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  ctx.globalCompositeOperation = 'destination-in'; // луч затухает вдаль
  const v = ctx.createLinearGradient(0, 0, 0, H);
  v.addColorStop(0, 'rgba(0,0,0,1)');
  v.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = v;
  ctx.fillRect(0, 0, W, H);
  return PIXI.Texture.from(c);
}

// Белые геометрические фигурки на фоне: ромб, сердечко, звезда, снежинка.
// Квадратный канвас 64×64; tint даёт цвет.
function makeShapeTexture(kind) {
  const S = 64;
  const c = document.createElement('canvas');
  c.width = S; c.height = S;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#ffffff';

  if (kind === 'diamond') {
    ctx.beginPath();
    ctx.moveTo(32, 4); ctx.lineTo(58, 32); ctx.lineTo(32, 60); ctx.lineTo(6, 32);
    ctx.closePath(); ctx.fill();
    return PIXI.Texture.from(c);
  }
  if (kind === 'heart') {
    ctx.beginPath();
    ctx.moveTo(32, 58);
    ctx.bezierCurveTo(4, 34, 16, 4, 32, 20);
    ctx.bezierCurveTo(48, 4, 60, 34, 32, 58);
    ctx.closePath(); ctx.fill();
    return PIXI.Texture.from(c);
  }
  if (kind === 'star') {
    ctx.beginPath();
    for (let i = 0; i < 10; i++) {
      const r = i % 2 === 0 ? 28 : 12;
      const a = -Math.PI / 2 + (i * Math.PI) / 5;
      const x = 32 + Math.cos(a) * r;
      const y = 32 + Math.sin(a) * r;
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.closePath(); ctx.fill();
    return PIXI.Texture.from(c);
  }

  // снежинка: три оси + короткие лучи-веточки
  ctx.lineCap = 'round';
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 4;
  for (let i = 0; i < 3; i++) {
    const a = (i * Math.PI) / 3 + Math.PI / 6;
    const ca = Math.cos(a), sa = Math.sin(a);
    ctx.beginPath();
    ctx.moveTo(32 - ca * 27, 32 - sa * 27);
    ctx.lineTo(32 + ca * 27, 32 + sa * 27);
    ctx.stroke();
    for (const s of [-1, 1]) {
      for (const r of [14, 21]) { // веточки на двух высотах каждой оси
        const bx = 32 + ca * r * s, by = 32 + sa * r * s;
        for (const d of [-1, 1]) {
          const ba = a + d * (Math.PI / 3);
          ctx.beginPath();
          ctx.moveTo(bx, by);
          ctx.lineTo(bx + Math.cos(ba) * 7 * s, by + Math.sin(ba) * 7 * s);
          ctx.stroke();
        }
      }
    }
  }
  return PIXI.Texture.from(c);
}

// Пре-генерация текстуры ноты: ВЕРТИКАЛЬНАЯ неоновая плитка (выше, чем шире) —
// ядро занимает почти весь канвас (свечение только по краям), Mesh растянет её
// по перспективе без пустых полей.
function makeNoteTexture(color) {
  const W = 192;
  const H = 256;
  const c = document.createElement('canvas');
  c.width = W;
  c.height = H;
  const ctx = c.getContext('2d');
  const hex = '#' + color.toString(16).padStart(6, '0');
  const r = 40;
  const x = 14, y = 14, w = W - 28, h = H - 28;

  ctx.shadowColor = hex;
  ctx.shadowBlur = 16;
  ctx.fillStyle = hex;
  roundRect(ctx, x, y, w, h, r);
  ctx.fill();
  ctx.fill(); // второй проход — плотнее ядро

  // светлая сердцевина — тонкая неоновая «начинка»
  ctx.shadowBlur = 0;
  ctx.globalAlpha = 0.5;
  ctx.fillStyle = '#ffffff';
  roundRect(ctx, x + 20, y + 16, w - 40, h - 32, r - 18);
  ctx.fill();

  const tex = PIXI.Texture.from(c);
  return tex;
}

// Индикатор момента нажатия на ноте: круглешок-кнопка — небольшой круг, чуть
// выступающий из плоскости плитки (светлое пятно вверху + тёмный ободок снизу
// дают объём). Белая текстура тонируется в цвет дорожки, но чуть ярче её краёв;
// за ~0.45 с до идеального момента кнопка ярко разгорается — «пора нажимать».
function makeKnobTexture() {
  const S = 128;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d');
  const cx = S / 2;
  const cy = S / 2;
  const r = 54;
  // Плоский «диск», лежащий на плитке ноты: без купола и бликов —
  // круг почти равномерной яркости, чуть светлее в центре, край мягкий.
  // Сплюснутый эллипс спрайту задаёт перспектива в renderNotes.
  const body = ctx.createRadialGradient(cx, cy, r * 0.15, cx, cy, r);
  body.addColorStop(0, 'rgba(255,255,255,1)');
  body.addColorStop(0.75, 'rgba(255,255,255,0.92)');
  body.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = body;
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.fill();
  return PIXI.Texture.from(c);
}

function roundRect(ctx, x, y, w, h, r) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

// Мягкий белый кружок — общая текстура частиц ( tint по дорожке )
function makeParticleTexture() {
  const S = 64;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const ctx = c.getContext('2d');
  const g = ctx.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  g.addColorStop(0, 'rgba(255,255,255,1)');
  g.addColorStop(0.4, 'rgba(255,255,255,0.5)');
  g.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, S, S);
  return PIXI.Texture.from(c);
}

export class Scene {
  // lanes — число дорожек уровня: 4 (D F J K) или 6 («Псих»: S D F J K L)
  constructor(mountEl, lanes = 4) {
    this.mount = mountEl;
    this.lanes = lanes | 0 || 4;
    this.app = new PIXI.Application({
      backgroundColor: 0x0b1020,
      antialias: false,
      resolution: Math.min(window.devicePixelRatio || 1, 2),
      autoStart: false, // тикером управляет game.js
      resizeTo: mountEl,
    });
    mountEl.appendChild(this.app.view);

    this.bg = new PIXI.Graphics();
    this.bgPetLayer = new PIXI.Container(); // крупные силуэты-персонажи на фоне
    this.starLayer = new PIXI.Container();   // звёздная пыль (за полем)
    this.beamLayer = new PIXI.Container();   // лучи «светомузыки»
    this.washLayer = new PIXI.Container();   // мягкие цветные пятна, пульс в такт
    this.laneLayer = new PIXI.Container();
    this.noteLayer = new PIXI.Container();
    this.noteLayer.sortableChildren = true; // порядок нот по глубине (zIndex)
    this.particleLayer = new PIXI.Container();
    this.fx = new PIXI.Graphics(); // вспышки дорожек
    this.app.stage.addChild(
      this.bg, this.bgPetLayer, this.starLayer, this.beamLayer, this.washLayer,
      this.laneLayer, this.fx, this.noteLayer, this.particleLayer);

    this.noteTex = LANE_COLORS.map(makeNoteTexture);
    // один MeshMaterial на дорожку — все Mesh-ноты делят материал и текстуру
    this.noteMat = this.noteTex.map((t) => new PIXI.MeshMaterial(t));
    this.particleTex = makeParticleTexture();
    // круглешок-индикатор на ноте + его свечение в цвет дорожки (пул спрайтов)
    this.indTex = makeKnobTexture();
    this.indPool = [];
    this.indActive = [];
    this.indGlowPool = [];
    this.indGlowActive = [];
    this.shapeTex = [
      makeShapeTexture('diamond'), makeShapeTexture('heart'),
      makeShapeTexture('star'), makeShapeTexture('snow'),
    ];

    // «светомузыка»: лучи из точки схода + звёздная пыль + пульс по хит-линии
    const beamTex = makeBeamTexture();
    this.beams = BEAM_COLORS.map((col, i) => {
      const s = new PIXI.Sprite(beamTex);
      s.anchor.set(0.5, 0);
      s.blendMode = PIXI.BLEND_MODES.ADD;
      s.tint = col;
      s.alpha = 0.08;
      this.beamLayer.addChild(s);
      return { s, phase: i * 1.7, speed: 0.22 + 0.09 * i };
    });
    const starTints = [0x9fb8ff, 0xffffff, 0x7dd3fc, 0xc4b5fd, 0x67e8f9];
    this.stars = Array.from({ length: STAR_COUNT }, () => {
      const s = new PIXI.Sprite(this.particleTex);
      s.blendMode = PIXI.BLEND_MODES.ADD;
      s.anchor.set(0.5);
      s.tint = starTints[(Math.random() * starTints.length) | 0];
      this.starLayer.addChild(s);
      return {
        s,
        nx: Math.random(), ny: Math.random(),
        v: 0.04 + Math.random() * 0.1,       // скорость снижения
        tw: 1 + Math.random() * 3,           // мерцание
        sc: 0.25 + Math.random() * 0.55,     // мелкие — иначе «пузыри» на весь экран
      };
    });
    this.glow = new PIXI.Sprite(this.particleTex);
    this.glow.anchor.set(0.5);
    this.glow.blendMode = PIXI.BLEND_MODES.ADD;
    this.glow.tint = 0x66e0ff;
    this.glow.alpha = 0;
    // под нотами, над вспышками дорожек
    this.app.stage.addChildAt(this.glow, this.app.stage.getChildIndex(this.noteLayer));
    this.time = 0;
    this.hitGlow = 0; // поджигается в burst(), гаснет в updateFx

    // «светомузыка в такт»: энергия по дорожкам, поджигается beat(lane) из game.js,
    // когда нота пересекает хит-линию (попал или нет — пульс идёт по музыке)
    this.beatE = new Float32Array(this.lanes);

    // мягкие цветные пятна-«помои»: дышат и вспыхивают на битах
    // по пятну на дорожку + одно общее: для 4 дорожек список ровно прежний
    this.washes = LANE_COLORS.slice(0, this.lanes).concat([0x7dd3fc]).map((col, i) => {
      const s = new PIXI.Sprite(this.particleTex);
      s.blendMode = PIXI.BLEND_MODES.ADD;
      s.anchor.set(0.5);
      s.tint = col;
      s.alpha = 0.05;
      this.washLayer.addChild(s);
      return { s, ph: i * 1.31, nx: 0.18 + 0.16 * i, ny: 0.14 + 0.13 * i };
    });

    // крупные полупрозрачные геометрические фигурки за полем
    this.bgPets = Array.from({ length: 7 }, (_, i) => {
      const s = new PIXI.Sprite(this.shapeTex[i % this.shapeTex.length]);
      s.anchor.set(0.5);
      s.tint = [0x8f7bff, 0xff9ad5, 0x7dd3fc, 0xa7f3d0, 0xfbbf24, 0xc4b5fd, 0x67e8f9][i];
      s.alpha = 0.08;
      this.bgPetLayer.addChild(s);
      return { s, k: 0.13 + Math.random() * 0.17, nx: Math.random(), ny: Math.random(),
        v: 0.02 + Math.random() * 0.028, ph: Math.random() * 6.28,
        spin: (Math.random() - 0.5) * 0.6 }; // фигурки медленно вращаются
    });

    // молния Perfect: свой Graphics с ADD поверх нот, мерцает ~0.35 с
    this.boltG = new PIXI.Graphics();
    this.boltG.blendMode = PIXI.BLEND_MODES.ADD;
    this.app.stage.addChildAt(this.boltG, this.app.stage.getChildIndex(this.particleLayer));
    this.boltLife = new Float32Array(this.lanes); // время жизни разряда по дорожке
    this.boltMax = 0.35;

    // пулы спрайтов по дорожкам
    this.pools = Array.from({ length: this.lanes }, () => []);
    this.active = Array.from({ length: this.lanes }, () => []);

    this.particles = [];
    for (let i = 0; i < PARTICLE_CAP; i++) {
      const s = new PIXI.Sprite(this.particleTex);
      // в этой сборке Pixi 7.4.3 GL-стейт принимает числовой enum (строка 'add' ломает рендер)
      s.blendMode = PIXI.BLEND_MODES.ADD;
      s.anchor.set(0.5);
      s.visible = false;
      this.particleLayer.addChild(s);
      this.particles.push({ s, life: 0, vx: 0, vy: 0 });
    }

    this.laneFlash = new Float32Array(this.lanes);
    this.particleCursor = 0;
    this.approach = 1.0; // seconds; задаётся из game.js под сложность

    this.app.renderer.on('resize', () => this.layout());
    this.layout();
  }

  // зона попадания зависит от скорости скролла — перерисовываем геометрию
  setApproach(approach) {
    this.approach = approach;
    this.layout();
  }

  // Пересчёт геометрии при ресайзе.
  // Размеры берём У КОНТЕЙНЕРА: при resolution≠1 (retina, зум браузера) у канваса
  // выставляются инлайн-размеры в пикселях буфера — сцена вылезала за экран.
  // Поэтому канвас жёстко прижимаем к вкладу, а геометрию считаем от клиента.
  layout() {
    this.app.view.style.width = '100%';
    this.app.view.style.height = '100%';
    const w = this.mount.clientWidth || this.app.renderer.width / this.app.renderer.resolution;
    const h = this.mount.clientHeight || this.app.renderer.height / this.app.renderer.resolution;
    if (!w || !h) return; // контейнер ещё не развёрнут — geometry посчитается позже
    this.w = w;
    this.h = h;
    this.laneW = w / this.lanes;
    this.hitY = h * HIT_LINE_FRAC;
    this.noteH = h * NOTE_H_FRAC;

    // Перспектива «титры/Гитар Хиро»: у верха поля сходятся к центру
    // (ширина PERSP_TOP от ширины экрана), у хит-линии — полная ширина,
    // за линией — расходятся на наблюдателя (>100%).
    // p: 0 = хит-линия, 1 = верх экрана, <0 — за линией.
    this.perspC = 1 / PERSP_TOP - 1;

    // границы дорожек как ломаные по параметру p (x и y нелинейны)
    const K = 24;
    const pTop = 1;
    const pBot = (this.hitY - h) / (this.hitY + h * this.perspC); // точка y = низ экрана
    const bounds = [];
    for (let b = 0; b <= this.lanes; b++) {
      const pts = [];
      for (let k = 0; k <= K; k++) {
        const p = pTop + (pBot - pTop) * (k / K);
        const pr = this.persp(p);
        pts.push({ x: this.fieldX(b, pr.f), y: pr.y });
      }
      bounds.push(pts);
    }
    this.lanePoly = [];
    for (let l = 0; l < this.lanes; l++) {
      const poly = bounds[l].slice();
      const right = bounds[l + 1];
      for (let i = right.length - 1; i >= 0; i--) poly.push(right[i]);
      this.lanePoly.push(poly);
    }

    this.bg.clear();
    this.bg.beginFill(0x0b1020).drawRect(0, 0, w, h).endFill();
    for (let l = 0; l < this.lanes; l++) {
      this.bg.beginFill(l % 2 ? 0x101736 : 0x0d1430).drawPolygon(this.lanePoly[l]).endFill();
    }
    for (let b = 1; b < this.lanes; b++) {
      const pts = bounds[b];
      this.bg.lineStyle(1, 0x1e2a52, 1).moveTo(pts[0].x, pts[0].y);
      for (let i = 1; i < pts.length; i++) this.bg.lineTo(pts[i].x, pts[i].y);
    }

    // Зона попадания — трапеции вокруг хит-линии: края совпадают с реальными
    // окнами judgement (Good ±120 мс, Perfect ±60 мс) при текущей скорости.
    this.drawBand(GOOD_WIN / this.approach, 0.07);
    this.drawBand(PERFECT_WIN / this.approach, 0.16);

    // лучи из точки схода у верха, свечение по хит-линии
    for (const b of this.beams) {
      b.s.x = w / 2;
      b.s.y = 0;
      b.s.width = w * 0.28;
      b.s.height = h * 1.35;
    }
    this.glow.x = w / 2;
    this.glow.y = this.hitY;
    this.glow.width = w * 1.15;
    this.glow.height = this.noteH * 3;

    for (const ws of this.washes) { ws.s.width = w * 1.4; ws.s.height = h; }
    for (const bp of this.bgPets) { bp.s.width = h * bp.k; bp.s.height = h * bp.k; }

    this.hitLineG = this.hitLineG || (() => {
      const g = new PIXI.Graphics();
      this.app.stage.addChild(g);
      return g;
    })();
    this.hitLineG.clear();
    this.hitLineG.lineStyle(2, 0xffffff, 0.9)
      .moveTo(0, this.hitY)
      .lineTo(w, this.hitY);
  }

  // Перспективная проекция: p=0 у хит-линии (f=1, y=hitY), p=1 у верха (f=PERSP_TOP),
  // p<0 за линией — расходятся на наблюдателя. Заметные у линии движутся быстрее.
  persp(p) {
    const D = Math.max(0.25, 1 + this.perspC * p);
    return { f: 1 / D, y: this.hitY * (1 - p) / D };
  }

  // x границы дорожки b (0..lanes) при коэффициенте ширины f
  fieldX(b, f) {
    return this.w / 2 + (b * this.laneW - this.w / 2) * f;
  }

  // горизонтальная полоса попадания p∈[−pWin, +pWin] с границами
  drawBand(pWin, alpha) {
    const a = this.persp(pWin);
    const b = this.persp(-pWin);
    this.bg.beginFill(0x22d3ee, alpha).drawPolygon([
      { x: this.fieldX(0, a.f), y: a.y },
      { x: this.fieldX(this.lanes, a.f), y: a.y },
      { x: this.fieldX(this.lanes, b.f), y: b.y },
      { x: this.fieldX(0, b.f), y: b.y },
    ]).endFill();
    this.bg.lineStyle(1, 0x22d3ee, 0.35);
    this.bg.moveTo(this.fieldX(0, a.f), a.y).lineTo(this.fieldX(this.lanes, a.f), a.y);
    this.bg.moveTo(this.fieldX(0, b.f), b.y).lineTo(this.fieldX(this.lanes, b.f), b.y);
  }

  laneX(l) {
    return l * this.laneW + this.laneW / 2;
  }

  // Отрисовка кадра: notes — отсортированный массив {t, lane, status}.
  // Нота — трапеция (Mesh) по перспективе поля: оба края лежат на границах
  // дорожки своей глубины p, поэтому плитка «лежит» на дороге, а не висит
  // плоской карточкой. Хвост уходит вглубь на NOTE_P_LEN·NOTE_H_MUL[lane].
  renderNotes(notes, songTime, approach) {
    // вернуть все Mesh в пулы
    for (let l = 0; l < this.lanes; l++) {
      for (const s of this.active[l]) s.visible = false;
      this.pools[l].push(...this.active[l]);
      this.active[l].length = 0;
    }
    // индикаторы — тоже в пул
    for (const s of this.indActive) s.visible = false;
    this.indPool.push(...this.indActive);
    this.indActive.length = 0;
    for (const s of this.indGlowActive) s.visible = false;
    this.indGlowPool.push(...this.indGlowActive);
    this.indGlowActive.length = 0;

    // обходим дальние→ближние, zIndex дублирует порядок для sortableChildren
    for (let i = notes.length - 1; i >= 0; i--) {
      const n = notes[i];
      if (n.status !== 'pending' && n.status !== 'holding') continue;
      const dt = n.t - songTime;
      if (dt > approach) continue;

      // Голова: p=dt/approach (у holding прижата к хит-линии). Хвост хоула рисуется
      // СРАЗУ и у pending — игрок заранее видит «эту ноту придётся зажимать»;
      // при удержании он уползает вглубь, сгорая к хит-линии.
      const p = Math.max(0, dt / approach);
      const pTail = n.holdSec
        ? Math.max(p, (n.t + n.holdSec - songTime) / approach)
        : p;
      const near = this.persp(p);
      const far = this.persp(pTail + NOTE_P_LEN * NOTE_H_MUL[n.lane]);
      if (near.y < 0 && far.y < 0) continue; // вся плитка за верхней кромкой

      const pool = this.pools[n.lane];
      const m = pool.length ? pool.pop() : this._makeNoteMesh(n.lane);
      const buf = m.geometry.getBuffer('aVertexPosition');
      const v = buf.data;
      // отступы пропорциональны локальной ширине дорожки
      const gN = this.laneW * near.f * 0.09, gF = this.laneW * far.f * 0.09;
      // порядок вершин: дальний левый, дальний правый, ближний левый, ближний правый
      v[0] = this.fieldX(n.lane, far.f) + gF;     v[1] = far.y;
      v[2] = this.fieldX(n.lane + 1, far.f) - gF; v[3] = far.y;
      v[4] = this.fieldX(n.lane, near.f) + gN;    v[5] = near.y;
      v[6] = this.fieldX(n.lane + 1, near.f) - gN; v[7] = near.y;
      buf.update();
      m.zIndex = -p;
      m.visible = true;
      this.active[n.lane].push(m);

      if (n.status === 'holding') {
        // держим — дорожка подсвечена всё время удержания
        this.laneFlash[n.lane] = Math.max(this.laneFlash[n.lane], 0.3);
        continue; // диск-индикатор на удерживаемой ноте уже не нужен
      }

      // Индикатор нажатия: плоский диск строго по ЦЕНТРУ плитки головы
      // с учётом перспективы — экранная позиция и размеры считаются на средней
      // глубине плитки (persp/fieldX), поэтому диск «летит» вместе с нотой.
      const lenP = NOTE_P_LEN * NOTE_H_MUL[n.lane];   // глубина плитки головы
      const mid = this.persp(p + lenP / 2);
      const headFar = this.persp(p + lenP);
      const midL = this.fieldX(n.lane, mid.f);
      const midR = this.fieldX(n.lane + 1, mid.f);
      const cx = (midL + midR) / 2;
      const tileDepth = near.y - headFar.y;           // глубина плитки по экрану
      // Плоский диск ЛЕЖИТ на поверхности плитки: ширина — доля ширины
      // дорожки на средней глубине, высота — доля глубины плитки по экрану,
      // поэтому эллипс сплюснут перспективой так же, как сама нота.
      const w = (midR - midL) * 0.46;
      const h = Math.min(tileDepth * 0.55, w * 0.9);  // плоский: не выше, чем широкий
      const col = LANE_COLORS[n.lane];
      const lit = dt < 0 ? 1 : Math.max(0, 1 - dt / IND_LIGHT_SEC);

      const s = this.indPool.length ? this.indPool.pop() : this._makeInd();
      s.x = cx;
      s.y = mid.y;
      s.width = w;
      s.height = h;
      // тот же цвет, что у дорожки, но чуть ярче краёв плитки;
      // перед идеалом досвечивается почти добела — «пора нажимать»
      s.tint = lerpColor(lerpColor(col, 0xffffff, 0.35), 0xffffff, 0.45 * lit);
      s.alpha = 0.75 + 0.25 * lit;
      s.zIndex = -p + 0.01; // прямо над СВОЕЙ плиткой: ближние ноты её перекрывают
      s.visible = true;
      this.indActive.push(s);

      // ореол в цвет дорожки — разрастается вместе с подсветкой: «вот-вот жми»;
      // тоже плоский, повторяет пропорции диска
      const g = this.indGlowPool.length ? this.indGlowPool.pop() : this._makeIndGlow();
      g.x = cx;
      g.y = mid.y;
      const kf = 1.5 + 1.3 * lit;
      g.width = w * kf;
      g.height = h * kf;
      g.tint = col;
      g.alpha = 0.9 * lit;
      g.zIndex = -p + 0.02; // аддитивный ореол над своей кнопкой
      g.visible = lit > 0;
      // ВСЕГДА в актив: на следующий кадр он всё равно вернётся в пул,
      // а не пушнуть его сейчас — спрайт утекал бы из пула каждый кадр
      this.indGlowActive.push(g);
    }
  }

  _makeInd() {
    const s = new PIXI.Sprite(this.indTex);
    s.anchor.set(0.5, 0.5); // центр круглешка совмещён с центром плитки
    this.noteLayer.addChild(s);
    return s;
  }

  _makeIndGlow() {
    const s = new PIXI.Sprite(this.particleTex);
    s.blendMode = PIXI.BLEND_MODES.ADD;
    s.anchor.set(0.5);
    this.noteLayer.addChild(s);
    return s;
  }

  _makeNoteMesh(lane) {
    const geo = new PIXI.Geometry()
      .addAttribute('aVertexPosition', new Float32Array(8), 2)
      .addAttribute('aTextureCoord', new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), 2)
      .addIndex([0, 1, 2, 2, 1, 3]);
    const m = new PIXI.Mesh(geo, this.noteMat[lane]);
    this.noteLayer.addChild(m);
    return m;
  }

  flashLane(lane) {
    this.laneFlash[lane] = 0.55;
  }

  // Взрыв частиц на линии удара
  burst(lane, count = 12) {
    const x = this.laneX(lane);
    const y = this.hitY;
    const color = LANE_COLORS[lane];
    this.hitGlow = Math.max(this.hitGlow, 0.5); // вспышка вдоль хит-линии
    for (let i = 0; i < count; i++) {
      const p = this.particles[this.particleCursor];
      this.particleCursor = (this.particleCursor + 1) % PARTICLE_CAP;
      const ang = Math.random() * Math.PI * 2;
      const sp = 120 + Math.random() * 260;
      p.s.visible = true;
      p.s.tint = color;
      p.s.x = x;
      p.s.y = y;
      p.s.alpha = 1;
      const sc = 0.25 + Math.random() * 0.35;
      p.s.scale.set(sc);
      p.vx = Math.cos(ang) * sp;
      p.vy = Math.sin(ang) * sp - 120;
      p.life = 0.5 + Math.random() * 0.35;
    }
  }

  // Идеальное попадание: молния, охватывающая ноту + двойные частицы
  // + мощная вспышка линии и дорожки
  perfectBurst(lane) {
    this.boltLife[lane] = this.boltMax;
    this.burst(lane, 22);
    this.hitGlow = 1.3;
    this.laneFlash[lane] = Math.max(this.laneFlash[lane], 0.8);
  }

  // Зигзаг между точками (x0,y0)→(x1,y1) с перпендикулярным «лабиринтом»
  _boltPath(g, x0, y0, x1, y1, amp, seed, segs) {
    g.moveTo(x0, y0);
    for (let i = 1; i < segs; i++) {
      const k = i / segs;
      const h = Math.sin(seed * 91.7 + i * 127.1) * 43758.5453;
      const j = (h - Math.floor(h)) * 2 - 1; // −1..1
      const px = -(y1 - y0);
      const py = x1 - x0;
      const len = Math.hypot(px, py) || 1;
      g.lineTo(
        x0 + (x1 - x0) * k + (px / len) * amp * j,
        y0 + (y1 - y0) * k + (py / len) * amp * j
      );
    }
    g.lineTo(x1, y1);
  }

  // Молния вокруг плитки ноты на хит-линии: два боковых разряда + поперечные дуги.
  // seed меняется каждый кадр → форма «бьёт» и мерцает.
  _drawBolt(lane, a, seed) {
    const g = this.boltG;
    const pN = this.persp(-0.02);
    const pF = this.persp(NOTE_P_LEN * NOTE_H_MUL[lane] * 1.05);
    const cL = this.fieldX(lane, 1) + this.laneW * 0.14; // центр плитки у линии
    const cR = this.fieldX(lane + 1, 1) - this.laneW * 0.14;
    const col = LANE_COLORS[lane];
    for (const side of [-1, 1]) {
      const xb = side < 0 ? cL : cR;
      const xf = this.w / 2 + (xb - this.w / 2) * pF.f;
      // сначала широкое «свечение», поверх — тонкое белое ядро
      g.lineStyle(7, col, 0.22 * a);
      this._boltPath(g, xb, pN.y, xf, pF.y, this.laneW * 0.24, seed + side * 3.7, 7);
      g.lineStyle(2.5, 0xffffff, 0.85 * a);
      this._boltPath(g, xb, pN.y, xf, pF.y, this.laneW * 0.24, seed + side * 3.7, 7);
    }
    // поперечные дуги через плитку — «охват»
    for (const k of [0.3, 0.7]) {
      const y = pN.y + (pF.y - pN.y) * k;
      const xL = cL + (this.w / 2 + (cL - this.w / 2) * pF.f - cL) * k;
      const xR = cR + (this.w / 2 + (cR - this.w / 2) * pF.f - cR) * k;
      g.lineStyle(2, 0xffffff, 0.5 * a);
      this._boltPath(g, xL, y, xR, y, this.laneW * 0.1, seed + k * 11.3, 5);
    }
  }

  // пульс в такт: game.js вызывает, когда нота пересекает хит-линию (попал/не попал)
  beat(lane) {
    this.beatE[lane] = 1;
  }

  // Шаговый апдейт эффектов (dt — сек)
  updateFx(dt) {
    this.time += dt;

    // светомузыка в такт: энергия битов гаснет, луча/пятна/дорожки пульсируют
    let beatMax = 0;
    for (let l = 0; l < this.lanes; l++) {
      this.beatE[l] = Math.max(0, this.beatE[l] - dt * 2.2);
      if (this.beatE[l] > beatMax) beatMax = this.beatE[l];
    }

    for (const b of this.beams) {
      b.s.rotation = Math.sin(this.time * b.speed + b.phase) * 0.42;
      b.s.alpha = (0.05 + 0.05 * (0.5 + 0.5 * Math.sin(this.time * 0.7 + b.phase * 2)))
        * (1 + 1.5 * beatMax);
    }
    for (let i = 0; i < this.washes.length; i++) {
      const ws = this.washes[i];
      const e = this.beatE[i % this.lanes];
      ws.s.x = ws.nx * this.w + Math.sin(this.time * 0.21 + ws.ph) * this.w * 0.14;
      ws.s.y = ws.ny * this.h + Math.cos(this.time * 0.17 + ws.ph) * this.h * 0.12;
      ws.s.alpha = 0.04 + 0.025 * Math.sin(this.time * 0.33 + ws.ph) + 0.09 * e;
    }
    for (let i = 0; i < this.bgPets.length; i++) {
      const bp = this.bgPets[i];
      bp.ny += bp.v * dt; // персонажи медленно плывут вниз
      if (bp.ny > 1.2) { bp.ny = -0.25; bp.nx = Math.random(); }
      bp.s.x = bp.nx * this.w;
      bp.s.y = bp.ny * this.h;
      bp.s.rotation = this.time * bp.spin + bp.ph; // фигурки лениво вращаются
      bp.s.alpha = 0.06 + 0.03 * Math.sin(this.time * 0.8 + bp.ph)
        + 0.04 * this.beatE[i % this.lanes];
    }
    for (const st of this.stars) {
      st.ny += st.v * dt; // пыль летит вниз, к игроку
      if (st.ny > 1) { st.ny -= 1; st.nx = Math.random(); }
      st.nx += (st.nx - 0.5) * dt * 0.08; // «разлёт» к краям, как у поля
      if (st.nx < -0.05 || st.nx > 1.05) st.nx = Math.random(); // за краем — заново
      st.s.x = st.nx * this.w;
      st.s.y = st.ny * this.h;
      st.s.scale.set(st.sc * (0.3 + 0.55 * st.ny)); // «ближе — крупнее»
      st.s.alpha = 0.18 + 0.3 * (0.5 + 0.5 * Math.sin(this.time * st.tw + st.nx * 9));
    }

    // свечение по хит-линии: вспышки от попаданий + «удары» баса
    this.hitGlow = Math.max(0, this.hitGlow - dt * 1.6);
    const bass = this.beatE[0];
    const glowA = Math.max(this.hitGlow * 0.5, 0.16 * bass);
    if (glowA > 0.01) {
      this.glow.alpha = glowA;
      this.glow.height = this.noteH * (2.5 + 2.5 * Math.max(this.hitGlow, bass * 0.5));
    } else {
      this.glow.alpha = 0;
    }

    // молнии Perfect: форма перерисовывается каждый кадр (мерцание), гаснет за boltMax
    this.boltG.clear();
    for (let l = 0; l < this.lanes; l++) {
      if (this.boltLife[l] <= 0) continue;
      this.boltLife[l] -= dt;
      if (this.boltLife[l] <= 0) continue;
      const k = this.boltLife[l] / this.boltMax;
      const flicker = 0.6 + 0.4 * Math.sin(this.time * 83 + l * 2.7);
      this._drawBolt(l, k * flicker, this.time * 13.7 + l * 17.3);
    }

    this.fx.clear();
    for (let l = 0; l < this.lanes; l++) {
      if (this.laneFlash[l] > 0.01) this.laneFlash[l] *= Math.pow(0.002, dt);
      const beatA = 0.09 * this.beatE[l]; // лёгкая подсветка дорожки в такт
      const a = Math.max(this.laneFlash[l], beatA);
      if (a <= 0.01) continue;
      this.fx.beginFill(LANE_COLORS[l], a)
        .drawPolygon(this.lanePoly[l])
        .endFill();
    }
    for (const p of this.particles) {
      if (p.life <= 0) continue;
      p.life -= dt;
      if (p.life <= 0) {
        p.s.visible = false;
        continue;
      }
      p.s.x += p.vx * dt;
      p.s.y += p.vy * dt;
      p.vy += 500 * dt; // лёгкая гравитация
      p.s.alpha = Math.min(1, p.life * 2.5);
    }
  }

  destroy() {
    // первый аргумент removeView=true — Pixi 7 сам снимает канвас с DOM
    this.app.destroy(true, { children: true, texture: true, baseTexture: true });
  }
}
