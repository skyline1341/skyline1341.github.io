// Точка входа: экраны, загрузка файла, декод, анализ в воркере (с кэшем),
// выбор сложности и калибровки, запуск игры, пауза, экран результатов.

import { AudioEngine } from './audio.js';
import { buildChart } from './chart.js';
import * as storage from './storage.js';
import {
  DIFFICULTIES, MAX_FILE_MB, MAX_BATCH, MAX_TRACK_SEC, MEDIA_TRACKS,
  GRADE_TIERS, gradeTier, CACHE_PREFIX,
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
const deletedIds = new Set(); // «могилы»: не воскрешать строку, если трек удалили
                              // пока шёл его же saveTrack (большой blob пишется секунды)

// ---------- загрузка файла ----------
// Кнопка-лейбл справа вверху: сам picker открывает label[for=file] — вешать
// клик на неё не надо (иначе один клик даёт два filechooser).
const fileInput = $('file');

// drop теперь окном целиком (зоны-дропстопы больше нет) — файл можно бросить
// куда угодно на экран выбора трека
fileInput.addEventListener('change', () => {
  // свои файлы (можно несколько сразу) — mediaFile остаётся null (очередь, см. handleBatch)
  if (fileInput.files.length) handleBatch(fileInput.files);
  fileInput.value = ''; // один и тот же файл можно выбрать повторно
});
window.addEventListener('dragover', (e) => e.preventDefault()); // не даём браузеру открыть файл
window.addEventListener('drop', (e) => {
  e.preventDefault();
  if (e.dataTransfer && e.dataTransfer.files.length) {
    handleBatch(e.dataTransfer.files); // свои файлы (несколько — тоже)
  }
});

function setErr(msg) {
  $('err').textContent = msg || '';
}

function cacheKey(file) {
  // префикс из config: смена формата onsets (sustain/хоулы) инвалидирует старый кэш
  return `${CACHE_PREFIX}${file.name}|${file.size}|${file.lastModified}`;
}

// ---------- экран загрузки: имя трека, процент, стадия ----------
function setProgress(pct, stage) {
  $('prog-bar').style.width = `${pct}%`;
  $('prog-track').setAttribute('aria-valuenow', String(pct)); // озвучивается скринридером
  $('prog-pct').textContent = `${pct}%`;
  if (stage !== undefined) $('prog-text').textContent = stage;
}

// в лоадере показываем то же имя, что в списке (метка медиатеки, без расширения);
// полное имя файла — в title (усечение визуальное, иначе строка недоступна)
function displayTrackName(file, mediaFile) {
  if (mediaFile) {
    const m = MEDIA_TRACKS.find((t) => t.file === mediaFile);
    return m ? m.label : mediaFile;
  }
  return file.name.replace(/\.[^.]+$/, '');
}

function showLoader(name, title, stage) {
  $('prog-name').textContent = name;
  $('prog-name').title = title || name;
  setProgress(0, stage);
  show('scr-progress');
}

// Очередация обработки файлов: автозагрузка медиатеки и ручной выбор могут
// переплестись (fetch+decode+анализ длятся секунды), и тогда onsets одного трека
// лягут на аудио другого. seq — номер последнего поданного файла: цепочка,
// успевшая устареть, сворачивается после каждого await.
let handleSeq = 0;
let handleQueue = Promise.resolve();

function handleFile(file, mediaFile = null) {
  // лимит по размеру проверяем ДО ++handleSeq: отказ по размеру не должен
  // отменять уже идущую цепочку (например, автозагрузку трека из медиатеки)
  if (file.size > MAX_FILE_MB * 1024 * 1024) {
    setErr(`Файл больше ${MAX_FILE_MB} МБ`);
    return;
  }
  const seq = ++handleSeq;
  // выбран новый файл → докачка старого трека из media/ больше не нужна:
  // иначе она доедет позже и вытеснит выбор пользователя из очереди
  if (mediaCtrl) mediaCtrl.abort();
  // лоадер показываем СРАЗУ: fetch/чтение файла — самая долгая часть, ждать её
  // «непонятно что происходит» пользователь не должен
  showLoader(displayTrackName(file, mediaFile), file.name, 'Готовим файл…');
  // .catch обязателен: любой отказ в цепочке (например arrayBuffer у «протухшего»
  // drag-drop файла) иначе отравит очередь и больше ни один файл не загрузится
  handleQueue = handleQueue.then(() => runHandle(file, mediaFile, seq)).catch(() => {});
}

async function runHandle(file, mediaFile, seq) {
  if (seq !== handleSeq) return; // уже подан более свежий файл
  setErr('');
  const ok = await analyzeAndSave(file, mediaFile, seq);
  if (!ok) {
    if (seq === handleSeq) show('scr-upload');
    return;
  }
  state.mediaFile = mediaFile; // «последний трек» запоминаем только для победившей цепочки
  state.trackId = mediaFile ? storage.mediaId(mediaFile) : storage.fileId(file);
  if (!mediaFile) persistCustomTrack(file, state.trackId, seq);
  $('track-name').textContent = state.fileName;
  renderDiffList();
  show('scr-diff');
}

// Полный разбор одного файла: чтение → декод → кэш/анализ → заполнение state.
// Экран НЕ переключает — решает вызывающий (один файл → выбор сложности,
// батч → таблица треков). false — ошибка, её текст уже в #err.
async function analyzeAndSave(file, mediaFile, seq, stage = 'Читаем файл…') {
  showLoader(displayTrackName(file, mediaFile), file.name, stage);

  // Контекст создаём сразу (синхронно), но НЕ ждём resume: drop-событие не является
  // activation trigger (Safari/iOS), а decodeAudioData работает и на suspended-контексте.
  // Контекст поднимет клик «Играть».
  engine.ensure().catch(() => {});

  const key = cacheKey(file);
  let cached = null;
  try {
    cached = sessionStorage.getItem(key);
  } catch (e) { /* приватный режим — без кэша */ }

  let ab;
  try {
    ab = await file.arrayBuffer();
  } catch (e) {
    if (seq !== handleSeq) return false;
    setErr('Не удалось прочитать файл — возможно, он переместился или изменился');
    return false;
  }
  if (seq !== handleSeq) return false;
  $('prog-text').textContent = 'Декодируем аудио…';
  let decoded;
  try {
    decoded = await engine.decode(ab);
  } catch (e) {
    if (seq !== handleSeq) return false; // устаревшая цепочка — UI уже не наш
    setErr('Не удалось прочитать аудио — поддерживаются MP3, M4A, WAV, OGG');
    return false;
  }
  if (seq !== handleSeq) return false;
  state.duration = decoded.duration;
  state.fileName = file.name.replace(/\.[^.]+$/, '');

  if (decoded.duration > MAX_TRACK_SEC) {
    setErr(`Трек длиннее ${Math.round(MAX_TRACK_SEC / 60)} мин — возьми покороче`);
    return false;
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
    setProgress(100, 'Чарт уже готов'); // анализ не запускался — стадия не должна врать
    // короткая пауза: иначе 100% мелькнут на долю секунды
    await new Promise((r) => setTimeout(r, 250));
    if (seq !== handleSeq) return false;
  } else {
    $('prog-text').textContent = 'Строим чарт…';
    try {
      state.onsets = await runAnalysis(decoded.mono, decoded.sampleRate, seq);
    } catch (e) {
      if (seq !== handleSeq) return false;
      setErr('Не удалось построить чарт — ошибка анализа');
      return false;
    }
    try {
      sessionStorage.setItem(key, JSON.stringify({ onsets: state.onsets }));
    } catch (e) { /* переполнение/приватный режим — играем без кэша */ }
  }

  if (seq !== handleSeq) return false; // пока ждали анализ, подали более свежий файл
  // свой файл сразу едет в IndexedDB: строка появится в таблице, не дожидаясь игры
  if (!mediaFile) persistCustomTrack(file, storage.fileId(file), seq);
  return true;
}

// Батч: несколько файлов за раз (input multiple / drop папки файлов).
// Один seq на всю цепочку: файлы разбираются последовательно, каждый со своим
// прогрессом; в конце — возврат к таблице, где уже видны новые строки.
function handleBatch(fileList, mediaFile = null) {
  const files = Array.from(fileList); // FileList «протухает» — снимаем копию сразу
  if (!files.length) return;
  if (files.length === 1) { handleFile(files[0], mediaFile); return; }
  if (files.length > MAX_BATCH) {
    setErr(`Слишком много файлов за раз — максимум ${MAX_BATCH}`);
    return;
  }
  const seq = ++handleSeq;
  if (mediaCtrl) mediaCtrl.abort();
  handleQueue = handleQueue.then(async () => {
    let failed = 0;
    for (let i = 0; i < files.length; i++) {
      if (seq !== handleSeq) return; // подан более свежий выбор — батч сворачивается
      const f = files[i];
      if (f.size > MAX_FILE_MB * 1024 * 1024) {
        failed++;
        setErr(`Файл «${f.name}» больше ${MAX_FILE_MB} МБ — пропущен`);
        continue;
      }
      const ok = await analyzeAndSave(f, null, seq, `Трек ${i + 1} из ${files.length}…`);
      if (!ok) failed++;
      if (seq !== handleSeq) return;
    }
    if (failed === 0) setErr('');
    show('scr-upload');
  }).catch(() => {});
}

// Свой файл едет в IndexedDB (аудио + уже построенный чарт) — при следующем
// входе он будет в списке треков и пропустит повторный анализ
function persistCustomTrack(file, id, seq) {
  const entry = {
    id, name: file.name, type: file.type,
    lastModified: file.lastModified, blob: file,
    onsets: state.onsets, addedAt: Date.now(),
  };
  storage.saveTrack(entry)
    .then(() => {
      // цепочка устарела или трек успели удалить (✕) во время записи — в UI не лезем
      if (seq !== handleSeq || deletedIds.has(id)) return;
      const i = customTracks.findIndex((t) => t.id === id);
      if (i >= 0) customTracks[i] = entry;
      else customTracks.push(entry);
      renderTrackList();
    })
    .catch(() => { /* приватный режим/переполнение — играем без сохранения */ });
}

// Анализ в module-воркере; mono передаём transferable (без копии)
function runAnalysis(mono, sampleRate, seq) {
  return new Promise((resolve, reject) => {
    const worker = new Worker('js/analyze.worker.js', { type: 'module' });
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.progress !== undefined) {
        if (seq !== handleSeq) return; // цепочка устарела — не пишем в чужой лоадер
        setProgress(Math.round(d.progress * 100));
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
  // только названия, окрашенные по нарастанию сложности (светло → тяжело);
  // технические секунды/плотности игроку ни к чему
  for (const d of DIFFICULTIES) {
    const card = document.createElement('button');
    card.className = `diff-card diff-c${d.id}` + (d.id === state.diffId ? ' selected' : '');
    card.dataset.id = String(d.id);
    card.setAttribute('aria-pressed', d.id === state.diffId ? 'true' : 'false');
    card.innerHTML = `<div class="d-name">${d.name}</div>`;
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
// «Загрузить ещё» — сразу открывает выбор файлов, текущий трек и сложность не теряются
$('btn-more').addEventListener('click', () => fileInput.click());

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

// большие числа — коротко: 45300 → «45.3 К» (мелкие оставляем как есть)
function shortNum(n) {
  if (n >= 10000) {
    const k = n / 1000;
    return `${k >= 100 ? Math.round(k) : k.toFixed(1)} К`;
  }
  return String(n);
}

// аплодисменты: один и тот же файл, но громче — за лучшую игру
let applauseAudio = null;
function playApplause(tier) {
  try {
    if (!applauseAudio) applauseAudio = new Audio('internal-sound/applause.mp3');
    applauseAudio.volume = 0.3 + 0.175 * tier;
    applauseAudio.currentTime = 0;
    applauseAudio.play().catch(() => { /* автоплей мог быть заблокирован */ });
  } catch (e) { /* нет файла — просто тише едем */ }
}

// конфетти пропорциональны результату: за «Ужасно» — ни одного клочка
const CONFETTI_COLORS = ['#22d3ee', '#a3e635', '#e879f9', '#fbbf24', '#7dd3fc', '#f87171'];
function spawnConfetti(tier) {
  const box = $('confetti');
  box.innerHTML = '';
  const count = [0, 6, 24, 60, 120][tier] || 0;
  for (let i = 0; i < count; i++) {
    const p = document.createElement('span');
    p.className = 'confetti-piece';
    p.style.left = `${Math.random() * 100}%`;
    p.style.background = CONFETTI_COLORS[i % CONFETTI_COLORS.length];
    p.style.animationDuration = `${2.2 + Math.random() * 2.2}s`;
    p.style.animationDelay = `${Math.random() * 1.2}s`;
    p.style.opacity = String(0.6 + Math.random() * 0.4);
    box.appendChild(p);
  }
}

function showResults(stats) {
  const tier = gradeTier(stats.accuracy);
  const word = GRADE_TIERS[tier].word;

  $('res-diff').textContent = stats.difficulty || '';
  const gradeEl = $('res-grade');
  gradeEl.textContent = word;
  gradeEl.className = `grade-${tier}`; // «Ужасно» — приглушённое, «Восхитительно» — со свечением
  $('res-score').innerHTML =
    `Очки: <b>${shortNum(stats.score)}</b> <span class="res-max">из ${shortNum(stats.maxScore || 0)}</span>`;
  $('res-stats').innerHTML =
    `<div>Превосходно: <b>${stats.perfect}</b> · Хорошо: <b>${stats.good}</b> · Мимо: <b>${stats.miss}</b></div>` +
    `<div>Макс. комбо: <b>${stats.maxCombo}</b> · Точность: <b>${(stats.accuracy * 100).toFixed(1)}%</b></div>`;

  playApplause(tier);
  spawnConfetti(tier);

  // переход: плавно высветляем кадр → под вспышкой меняем экран → гасим
  const fade = $('fade-overlay');
  fade.classList.remove('hidden');
  requestAnimationFrame(() => fade.classList.add('on'));
  setTimeout(() => {
    show('scr-results');
    fade.classList.remove('on');
    setTimeout(() => fade.classList.add('hidden'), 600);
  }, 550);

  // лучший результат ПО СЛОЖНОСТИ этого заезда — в IndexedDB, и сразу в таблицу
  if (state.trackId) {
    storage.saveRecord(state.trackId, stats.difficultyId, { grade: word, score: stats.score, date: Date.now() })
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
// Табличка: название | колонка под каждым словом оценки; рекорд — в своей
// колонке (очки и дата стопкой). Свои треки сверху (новые выше), медиатека снизу.
// Готовые треки из media/ + свои треки из IndexedDB; строку своего трека можно удалить.
// ячейка рекорда: оценка словом (цвет по силе оценки), очки и дата стопкой
function fillRecCell(td, r) {
  td.className = 't-rec';
  const tierIdx = GRADE_TIERS.findIndex((t) => t.word === r.grade);
  const word = document.createElement('span');
  word.className = tierIdx >= 0 ? `t-rec-word t-g${tierIdx}` : 't-rec-word';
  word.textContent = r.grade;
  const score = document.createElement('span');
  score.className = 't-rec-score';
  score.textContent = shortNum(r.score);
  const date = document.createElement('span');
  date.className = 't-rec-date';
  date.textContent = Number.isFinite(r.date) ? new Date(r.date).toLocaleDateString('ru-RU') : '';
  td.append(word, score, date);
}

function renderTrackList() {
  const tbody = $('track-tbody');
  tbody.innerHTML = '';
  const fresh = customTracks
    .slice()
    .sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)) // новее добавленные — выше
    .map((t) => ({
      id: t.id, file: null, name: t.name.replace(/\.[^.]+$/, ''), removable: true,
    }));
  const rows = [
    ...fresh,
    ...MEDIA_TRACKS.map((tr) => ({
      id: storage.mediaId(tr.file), file: tr.file, name: tr.label, removable: false,
    })),
  ];
  for (const row of rows) {
    const tr = document.createElement('tr');
    tr.dataset.id = row.id;
    if (row.file) tr.dataset.file = row.file; // e2e сверяет медиатеку по data-file
    const nameTd = document.createElement('td');
    nameTd.className = 't-name';
    nameTd.textContent = row.name;
    tr.appendChild(nameTd);
    // рекорды сгруппированы по сложностям: своя колонка на каждый уровень,
    // в ячейке — оценка словом, очки и дата (стопкой)
    const rec = records[row.id];
    const diffs = (rec && rec.diffs) || {};
    for (let d = 0; d < DIFFICULTIES.length; d++) {
      const td = document.createElement('td');
      const r = diffs[String(d)];
      if (r) fillRecCell(td, r);
      else if (d === 0 && !Object.keys(diffs).length) td.textContent = '—';
      tr.appendChild(td);
    }
    // старый рекорд без сложности (до разделения по уровням) — в колонку «?»
    const oldTd = document.createElement('td');
    if (diffs['?']) fillRecCell(oldTd, diffs['?']);
    tr.appendChild(oldTd);
    if (row.removable) {
      const delTd = document.createElement('td');
      const btn = document.createElement('button');
      btn.className = 't-del';
      btn.type = 'button';
      btn.title = 'Удалить трек';
      btn.setAttribute('aria-label', `Удалить трек ${row.name}`);
      btn.textContent = '✕';
      btn.addEventListener('click', (e) => {
        e.stopPropagation(); // не запускать загрузку трека
        deleteCustomTrack(row.id);
      });
      delTd.appendChild(btn);
      tr.appendChild(delTd);
    }
    // строка — кнопка: клик + Enter/Space с клавиатуры
    const play = () => {
      if (row.file) {
        const media = MEDIA_TRACKS.find((t) => t.file === row.file);
        if (media) loadMediaTrack(media);
      } else {
        const t = customTracks.find((x) => x.id === row.id);
        if (t) loadCustomTrack(t);
      }
    };
    tr.tabIndex = 0;
    tr.addEventListener('click', play);
    tr.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        play();
      }
    });
    tbody.appendChild(tr);
  }
}

async function loadLibrary() {
  try {
    customTracks = await storage.getTracks();
    for (const r of await storage.getRecords()) {
      // формат v1 (один результат без сложности) — в колонку «?»
      records[r.id] = r.diffs ? r : { id: r.id, diffs: { '?': { grade: r.grade, score: r.score, date: r.date } } };
    }
  } catch (e) { /* IndexedDB недоступен (приватный режим) — только медиатека */ }
  renderTrackList();
}
loadLibrary();

function loadCustomTrack(t) {
  showLoader(t.name.replace(/\.[^.]+$/, ''), t.name, 'Достаём из памяти…');
  try {
    // чарт уже лежит в IndexedDB — прогреваем им кэш sessionStorage,
    // и runHandle пропустит повторный анализ в воркере
    if (t.onsets && t.onsets.length) {
      try { sessionStorage.setItem(`${CACHE_PREFIX}${t.id}`, JSON.stringify({ onsets: t.onsets })); } catch (e) { /* приватный режим */ }
    }
    const file = new File([t.blob], t.name, { type: t.type || '', lastModified: t.lastModified });
    handleFile(file, null);
  } catch (e) {
    setErr('Не удалось прочитать сохранённый трек');
    show('scr-upload'); // иначе останемся на лоадере без объяснений
  }
}

function deleteCustomTrack(id) {
  deletedIds.add(id); // не даём in-flight saveTrack вернуть строку в UI
  storage.deleteTrack(id).catch(() => {});
  customTracks = customTracks.filter((t) => t.id !== id);
  renderTrackList(); // рекорд оставляем: тот же файл вернётся со своим рекордом
}

// активная докачка трека из media/: новый выбор отменяет прошлую (fetch до 5 МБ)
let mediaCtrl = null;

async function loadMediaTrack(tr) {
  showLoader(tr.label, tr.file, 'Скачиваем файл…');
  if (mediaCtrl) mediaCtrl.abort();
  const ctrl = new AbortController();
  mediaCtrl = ctrl;
  try {
    const resp = await fetch(`media/${tr.file}`, { signal: ctrl.signal });
    if (!resp.ok) {
      setErr('Не нашёл файл ' + tr.file);
      show('scr-upload');
      return;
    }
    const blob = await resp.blob();
    if (ctrl !== mediaCtrl) return; // пока качали, выбрали другой трек
    if (!blob.size) {
      setErr('Пустой файл ' + tr.file);
      show('scr-upload');
      return;
    }
    // lastModified:0 — стабильный ключ кэша sessionStorage между перезагрузками
    const file = new File([blob], tr.file, { type: 'audio/mpeg', lastModified: 0 });
    handleFile(file, tr.file); // mediaFile зафиксируется, только если цепочка победит
  } catch (e) {
    // нет файла/сеть/отмена (abort) — цепочка просто сворачивается;
    // если это была не отмена, остаёмся на предыдущем экране с подсказкой
    if (ctrl === mediaCtrl && !(e && e.name === 'AbortError')) {
      setErr('Не удалось скачать ' + tr.file);
      show('scr-upload');
    }
  }
}

// Никакой автозагрузки трека на старте: чарт строится только по клику
// пользователя по строке списка или кнопке «Загрузить трек».
