// Точка входа: экраны, загрузка файла, декод, анализ в воркере (с кэшем),
// выбор сложности и калибровки, запуск игры, пауза, экран результатов.

import { AudioEngine } from './audio.js';
import { buildChart } from './chart.js';
import * as storage from './storage.js';
import {
  DIFFICULTIES, MAX_FILE_MB, MAX_TRACK_SEC, grade, MEDIA_TRACKS, LAST_TRACK_KEY,
} from './config.js';

const $ = (id) => document.getElementById(id);

const SCREENS = ['scr-upload', 'scr-progress', 'scr-diff', 'scr-game', 'scr-results'];
function show(id) {
  for (const s of SCREENS) $(s).classList.toggle('active', s === id);
  $('pause-overlay').classList.add('hidden');
}

const engine = new AudioEngine();

const state = {
  fileName: '',
  mediaFile: null, // если играем готовый трек из media/ — его имя (для «последнего трека»)
  onsets: [],
  duration: 0,
  diffId: 1,
  calMs: 0,        // калибровка: + смещает ноты «позже», − «раньше»
  chart: [],
  game: null,      // экземпляр игры (startGame)
  trackId: '',     // id текущего трека в IndexedDB (для рекордов)
};

// Библиотека на экране загрузки: свои треки из IndexedDB + рекорды всех треков
let customTracks = []; // { id, name, type, lastModified, blob, onsets, addedAt }
let records = {};      // trackId → { id, grade, score, date }

// ---------- загрузка файла ----------
const drop = $('drop');
const fileInput = $('file');

// сам picker открывает label[for=file] — вешать клик на #drop не надо
// (иначе один клик даёт два filechooser)
window.addEventListener('dragover', (e) => e.preventDefault()); // не даём открыть файл мимо зоны
window.addEventListener('drop', (e) => e.preventDefault());
fileInput.addEventListener('change', () => {
  // свой файл — mediaFile остаётся null (в очередь, см. handleFile)
  if (fileInput.files.length) handleFile(fileInput.files[0]);
});
drop.addEventListener('dragover', (e) => {
  e.preventDefault();
  drop.classList.add('over');
});
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  if (e.dataTransfer.files.length) handleFile(e.dataTransfer.files[0]); // свой файл
});

function setErr(msg) {
  $('err').textContent = msg || '';
}

function cacheKey(file) {
  return `ps:${file.name}|${file.size}|${file.lastModified}`;
}

// Очередация обработки файлов: автозагрузка медиатеки и ручной выбор могут
// переплестись (fetch+decode+анализ длятся секунды), и тогда onsets одного трека
// лягут на аудио другого. seq — номер последнего поданного файла: цепочка,
// успевшая устареть, сворачивается после каждого await.
let handleSeq = 0;
let handleQueue = Promise.resolve();

function handleFile(file, mediaFile = null) {
  const seq = ++handleSeq;
  handleQueue = handleQueue.then(() => runHandle(file, mediaFile, seq));
}

async function runHandle(file, mediaFile, seq) {
  if (seq !== handleSeq) return; // уже подан более свежий файл
  setErr('');
  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    setErr(`Файл больше ${MAX_FILE_MB} МБ`);
    return;
  }

  show('scr-progress');
  $('prog-bar').style.width = '0%';
  $('prog-text').textContent = 'Декодируем аудио…';

  // Контекст создаём сразу (синхронно), но НЕ ждём resume: drop-событие не является
  // activation trigger (Safari/iOS), а decodeAudioData работает и на suspended-контексте.
  // Контекст поднимет клик «Играть».
  engine.ensure().catch(() => {});

  const key = cacheKey(file);
  let cached = null;
  try {
    cached = sessionStorage.getItem(key);
  } catch (e) { /* приватный режим — без кэша */ }

  const ab = await file.arrayBuffer();
  if (seq !== handleSeq) return;
  let decoded;
  try {
    decoded = await engine.decode(ab);
  } catch (e) {
    if (seq !== handleSeq) return; // устаревшая цепочка — UI уже не наш
    setErr('Не удалось прочитать аудио — поддерживаются MP3, M4A, WAV, OGG');
    show('scr-upload');
    return;
  }
  if (seq !== handleSeq) return;
  state.duration = decoded.duration;
  state.fileName = file.name.replace(/\.[^.]+$/, '');

  if (decoded.duration > MAX_TRACK_SEC) {
    setErr(`Трек длиннее ${Math.round(MAX_TRACK_SEC / 60)} мин — возьми покороче`);
    show('scr-upload');
    return;
  }

  if (cached) {
    // запись кэша могла повредиться — не верим ей вслепую
    try {
      const p = JSON.parse(cached);
      if (Array.isArray(p && p.onsets)) state.onsets = p.onsets;
      else cached = null;
    } catch (e) {
      cached = null;
    }
  }
  if (cached) {
    $('prog-bar').style.width = '100%';
  } else {
    $('prog-text').textContent = 'Строим чарт…';
    try {
      state.onsets = await runAnalysis(decoded.mono, decoded.sampleRate);
    } catch (e) {
      if (seq !== handleSeq) return;
      setErr('Не удалось построить чарт — ошибка анализа');
      show('scr-upload');
      return;
    }
    try {
      sessionStorage.setItem(key, JSON.stringify({ onsets: state.onsets }));
    } catch (e) { /* переполнение/приватный режим — играем без кэша */ }
  }

  if (seq !== handleSeq) return; // пока ждали анализ, подали более свежий файл
  state.mediaFile = mediaFile; // «последний трек» запоминаем только для победившей цепочки
  state.trackId = mediaFile ? storage.mediaId(mediaFile) : storage.fileId(file);
  if (!mediaFile) persistCustomTrack(file, state.trackId);
  $('track-name').textContent = state.fileName;
  renderDiffList();
  show('scr-diff');
}

// Свой файл едет в IndexedDB (аудио + уже построенный чарт) — при следующем
// входе он будет в списке треков и пропустит повторный анализ
function persistCustomTrack(file, id) {
  const entry = {
    id, name: file.name, type: file.type,
    lastModified: file.lastModified, blob: file,
    onsets: state.onsets, addedAt: Date.now(),
  };
  storage.saveTrack(entry)
    .then(() => {
      const i = customTracks.findIndex((t) => t.id === id);
      if (i >= 0) customTracks[i] = entry;
      else customTracks.push(entry);
      renderTrackList();
    })
    .catch(() => { /* приватный режим/переполнение — играем без сохранения */ });
}

// Анализ в module-воркере; mono передаём transferable (без копии)
function runAnalysis(mono, sampleRate) {
  return new Promise((resolve, reject) => {
    const worker = new Worker('js/analyze.worker.js', { type: 'module' });
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.progress !== undefined) {
        $('prog-bar').style.width = `${Math.round(d.progress * 100)}%`;
        return;
      }
      if (d.done) {
        worker.terminate();
        resolve(d.onsets);
      }
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error((e && e.message) || 'Ошибка воркера анализа'));
    };
    worker.postMessage({ mono, sampleRate }, [mono.buffer]);
  });
}

// ---------- выбор сложности и калибровка ----------
function renderDiffList() {
  const list = $('diff-list');
  list.innerHTML = '';
  for (const d of DIFFICULTIES) {
    const card = document.createElement('button');
    card.className = 'diff-card' + (d.id === state.diffId ? ' selected' : '');
    card.dataset.id = String(d.id);
    card.setAttribute('aria-pressed', d.id === state.diffId ? 'true' : 'false');
    card.innerHTML =
      `<div class="d-name">${d.name}</div>` +
      `<div class="d-meta">скролл ${d.approach} с · нот ≤ ${d.maxDensity}/с · ` +
      `${d.maxChord === 1 ? 'без аккордов' : `до ${d.maxChord} клавиш`}</div>`;
    card.addEventListener('click', () => {
      state.diffId = d.id;
      for (const c of list.children) {
        const on = Number(c.dataset.id) === d.id;
        c.classList.toggle('selected', on);
        c.setAttribute('aria-pressed', on ? 'true' : 'false');
      }
    });
    list.appendChild(card);
  }
}

$('cal-slider').addEventListener('input', (e) => {
  state.calMs = Number(e.target.value);
  $('cal-val').textContent = `${state.calMs > 0 ? '+' : ''}${state.calMs} мс`;
});

$('btn-new').addEventListener('click', () => show('scr-upload'));
$('btn-new2').addEventListener('click', () => show('scr-upload'));

// ---------- старт игры ----------
$('btn-play').addEventListener('click', async () => {
  // AudioContext мог остаться suspended (например, файл подан скриптом без жеста) —
  // поднимаем его в этом же клике
  await engine.ensure();
  const diff = DIFFICULTIES.find((d) => d.id === state.diffId);
  state.chart = buildChart(state.onsets, diff, state.duration);
  if (!state.chart.length) {
    setErr('В треке не найдено атак — попробуйте другой файл');
    show('scr-diff');
    return;
  }
  show('scr-game');
  $('hud-score').textContent = '0';
  $('hud-combo').textContent = '';

  try {
    const { startGame } = await import('./game.js');
    state.game = startGame({
      engine,
      chart: state.chart,
      duration: state.duration,
      diff,
      getCalMs: () => state.calMs,
      onEnd: showResults,
    });
    // запомнить последний сыгранный трек из медиатеки (для автозагрузки после перезагрузки)
    if (state.mediaFile) {
      try { localStorage.setItem(LAST_TRACK_KEY, state.mediaFile); } catch (e) { /* приватный режим */ }
    }
  } catch (e) {
    setErr('Не удалось запустить игру');
    show('scr-diff');
  }
});

// ---------- пауза ----------
$('btn-pause').addEventListener('click', () => state.game && state.game.pause());
$('btn-resume').addEventListener('click', () => state.game && state.game.resume());

// выходы из паузы: убиваем игру (звук, сцена, ввод) без экрана результатов
function quitGame(target) {
  if (state.game) {
    state.game.dispose();
    state.game = null;
  }
  show(target); // show() сам прячет оверлей паузы
}
$('btn-pause-diff').addEventListener('click', () => quitGame('scr-diff'));
$('btn-pause-quit').addEventListener('click', () => quitGame('scr-upload'));
// авто-пауза при уходе со вкладки
document.addEventListener('visibilitychange', () => {
  if (document.hidden && state.game) state.game.pause();
});

// ---------- результаты ----------
function showResults(stats) {
  const g = grade(stats.accuracy);
  $('res-grade').textContent = g;
  $('res-stats').innerHTML =
    `<div>Счёт: <b>${stats.score}</b></div>` +
    `<div>Perfect: <b>${stats.perfect}</b> · Good: <b>${stats.good}</b> · Miss: <b>${stats.miss}</b></div>` +
    `<div>Макс. комбо: <b>${stats.maxCombo}</b> · Точность: <b>${(stats.accuracy * 100).toFixed(1)}%</b></div>`;
  show('scr-results');
  // лучший результат трека (по очкам) — в IndexedDB, и сразу в таблицу списка
  if (state.trackId) {
    storage.saveRecord(state.trackId, { grade: g, score: stats.score, date: Date.now() })
      .then((rec) => {
        records[state.trackId] = rec;
        renderTrackList();
      })
      .catch(() => { /* приватный режим — рекорд не сохраняем */ });
  }
}

$('btn-again').addEventListener('click', () => $('btn-play').click());

// ---------- хуки для e2e (глобальный Playwright) ----------
window.__test = {
  engineReady: () => !!engine.ctx && engine.ctx.state === 'running',
  onsetsCount: () => state.onsets.length,
  chartOf: (diffId) => buildChart(state.onsets, DIFFICULTIES[diffId], state.duration),
  diffId: () => state.diffId,
  setDiff: (id) => { state.diffId = id; },
  suspendCtx: () => engine.ctx && engine.ctx.suspend(),
  enginePlaying: () => engine.playing,
  // состояние планирования источника: lead>0 значит старт звука ещё отложен
  engineInfo: () => ({
    startOffset: engine.startOffset,
    lead: engine.ctx ? engine.startCtxTime - engine.ctx.currentTime : 0,
    clock: engine.getTime(),
  }),
  get game() { return state.game; },
};

show('scr-upload');

// ---------- список треков: медиатека + сохранённые файлы, с рекордами ----------
// Табличка: название | лучший рекорд (грейд · очки) | дата рекорда.
// Готовые треки из media/ + свои треки из IndexedDB; строку своего трека можно удалить.
function renderTrackList() {
  const tbody = $('track-tbody');
  tbody.innerHTML = '';
  const rows = [
    ...MEDIA_TRACKS.map((tr) => ({
      id: storage.mediaId(tr.file), file: tr.file, name: tr.label, removable: false,
    })),
    ...customTracks.map((t) => ({
      id: t.id, file: null, name: t.name.replace(/\.[^.]+$/, ''), removable: true,
    })),
  ];
  for (const row of rows) {
    const tr = document.createElement('tr');
    tr.dataset.id = row.id;
    if (row.file) tr.dataset.file = row.file; // e2e сверяет медиатеку по data-file
    const rec = records[row.id];
    tr.innerHTML =
      '<td class="t-name"></td>' +
      `<td class="t-rec">${rec ? `<span class="t-grade">${rec.grade}</span>&nbsp;·&nbsp;${rec.score}` : '—'}</td>` +
      `<td class="t-date">${rec ? new Date(rec.date).toLocaleDateString('ru-RU') : ''}</td>` +
      `<td>${row.removable ? '<button class="t-del" type="button" title="Удалить трек">✕</button>' : ''}</td>`;
    tr.querySelector('.t-name').textContent = row.name;
    if (row.removable) {
      tr.querySelector('.t-del').addEventListener('click', (e) => {
        e.stopPropagation(); // не запускать загрузку трека
        deleteCustomTrack(row.id);
      });
    }
    tr.addEventListener('click', () => playRow(row.id));
    tbody.appendChild(tr);
  }
}

async function loadLibrary() {
  try {
    customTracks = await storage.getTracks();
    for (const r of await storage.getRecords()) records[r.id] = r;
  } catch (e) { /* IndexedDB недоступен (приватный режим) — только медиатека */ }
  renderTrackList();
}
loadLibrary();

function playRow(id) {
  if (id.startsWith('media:')) {
    const tr = MEDIA_TRACKS.find((t) => storage.mediaId(t.file) === id);
    if (tr) loadMediaTrack(tr);
    return;
  }
  const t = customTracks.find((x) => x.id === id);
  if (t) loadCustomTrack(t);
}

function loadCustomTrack(t) {
  try {
    // чарт уже лежит в IndexedDB — прогреваем им кэш sessionStorage,
    // и runHandle пропустит повторный анализ в воркере
    if (t.onsets && t.onsets.length) {
      try { sessionStorage.setItem(`ps:${t.id}`, JSON.stringify({ onsets: t.onsets })); } catch (e) { /* приватный режим */ }
    }
    const file = new File([t.blob], t.name, { type: t.type || '', lastModified: t.lastModified });
    handleFile(file, null);
  } catch (e) {
    setErr('Не удалось прочитать сохранённый трек');
  }
}

function deleteCustomTrack(id) {
  storage.deleteTrack(id).catch(() => {});
  customTracks = customTracks.filter((t) => t.id !== id);
  renderTrackList(); // рекорд оставляем: тот же файл вернётся со своим рекордом
}

async function loadMediaTrack(tr) {
  try {
    const resp = await fetch(`media/${tr.file}`);
    if (!resp.ok) { setErr('Не нашёл файл ' + tr.file); return; }
    const blob = await resp.blob();
    if (!blob.size) return;
    // lastModified:0 — стабильный ключ кэша sessionStorage между перезагрузками
    const file = new File([blob], tr.file, { type: 'audio/mpeg', lastModified: 0 });
    handleFile(file, tr.file); // mediaFile зафиксируется, только если цепочка победит
  } catch (e) { /* нет файла/сеть недоступна — обычный сценарий с загрузкой */ }
}

if (!new URLSearchParams(location.search).has('nodefault')) {
  let last = null;
  try { last = localStorage.getItem(LAST_TRACK_KEY); } catch (e) { /* приватный режим */ }
  const tr = MEDIA_TRACKS.find((t) => t.file === last)
    || MEDIA_TRACKS.find((t) => t.file === 'default.mp3');
  if (tr) loadMediaTrack(tr);
}
