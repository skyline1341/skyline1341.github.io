// Все настраиваемые параметры игры в одном месте.

export const LANE_COLORS = [0x22d3ee, 0xa3e635, 0xe879f9, 0xfbbf24]; // cyan, lime, magenta, amber
export const LANE_NAMES = ['D', 'F', 'J', 'K'];

// Клавиши: основной ряд + дублирующие стрелки (сверяем по e.code — не зависит от раскладки)
export const LANE_KEYS = [
  ['KeyD', 'ArrowLeft'],
  ['KeyF', 'ArrowDown'],
  ['KeyJ', 'ArrowUp'],
  ['KeyK', 'ArrowRight'],
];

// Параметры анализа — НЕ зависят от сложности (сырые onsets одни на трек)
export const ANALYSIS = {
  fftSize: 1024,
  hop: 512,                 // 50% перекрытие, ~86 кадров/с
  bandEdgesHz: [150, 500, 2000], // 4 полосы: <150 | 150-500 | 500-2000 | >2000 Гц
  minRawIOI: 0.060,         // минимальный интервал между сырыми атаками, с
  medianWindow: 36,         // окно локального медианного порога, в кадрах (~0.42 с)
  delta: 0.7,               // множитель порога над медианой
  floorFactor: 0.15,        // абсолютный порог = floorFactor * P90(flux)
  minOnsetsPerSec: 0.8,     // меньше — перезапуск анализа с пониженным порогом
  maxThresholdPasses: 3,
  lowBinCut: 4,             // слегка ослабляем самые нижние бины (гул баса)
};

// Уровни сложности. Целевая аудитория:
// Лёгкий — дети: успеть тыкнуть одной кнопкой, ноты редкие и медленные;
// Средний — опытные дети и взрослые; Сложный/Эксперт — опытные взрослые
// (аккорды максимум 2: три клавиши одновременно — уже «жесть», а не игра).
export const DIFFICULTIES = [
  { id: 0, name: 'Лёгкий',  approach: 2.0, minIOI: 0.500, maxDensity: 1.4, maxChord: 1 },
  { id: 1, name: 'Средний', approach: 1.6, minIOI: 0.300, maxDensity: 2.6, maxChord: 1 },
  { id: 2, name: 'Сложный', approach: 1.2, minIOI: 0.200, maxDensity: 4.2, maxChord: 2 },
  { id: 3, name: 'Эксперт', approach: 0.95, minIOI: 0.150, maxDensity: 5.5, maxChord: 2 },
];

//judgement-окна
export const PERFECT_WIN = 0.060;
export const GOOD_WIN = 0.120;
export const MISS_AFTER = 0.150;    // нота пропущена, если прошла линию на столько
export const CHORD_WINDOW = 0.040;  // окно склейки одновременных атак в аккорд, с

export const SCORE_PERFECT = 300;
export const SCORE_GOOD = 150;
// штраф за пустой тап (мимо всех нот) — половина награды за Perfect:
// «один попал (+300) и два промахнулся (−150×2)» выходит в ноль,
// спам по всем клавишам становится убыточным
export const SCORE_MISS = SCORE_PERFECT / 2;
export const COMBO_CAP = 100;       // множитель счёта до x2

// Предстартовый отсчёт: трек и ноты стартуют через LEAD_IN_SEC после входа
// на экран игры (на экране — «3 · 2 · 1», затем вспышка «СТАРТ!» на START_FLASH_SEC).
// Без него первые ноты уже пролетают, пока игрок освоился.
export const LEAD_IN_SEC = 3;
export const START_FLASH_SEC = 0.6;

export const HIT_LINE_FRAC = 0.8;   // позиция линии удара (доля высоты)
export const NOTE_H_FRAC = 0.1;     // свечение у хит-линии (доля высоты)
// Нота — перспективная плитка: её «хвост» уходит вглубь поля на NOTE_P_LEN
// в единицах глубины p (0 = хит-линия, 1 = верх). У линии такая плитка заметно
// выше, чем широка; дальше по полю сжимается вместе с дорожкой.
export const NOTE_P_LEN = 0.12;
// «вытянутость» по дорожкам: бас — самые длинные плитки, верх чуть короче
export const NOTE_H_MUL = [1.45, 1.1, 0.95, 0.85];
export const PARTICLE_CAP = 240;

// Перспектива «как в титрах/Гитар Хиро»: доля ширины экрана, которую занимает
// поле у верхней кромки (у хит-линии — всегда 100%, за линией — больше 100%).
export const PERSP_TOP = 0.32;

// Готовые треки из media/ — предлагаются на экране загрузки без файла.
// Файлы лежат в проекте; порядок = порядок кнопок.
export const MEDIA_TRACKS = [
  { file: 'default.mp3', label: 'Demo' },
  { file: 'nochnoy-zaezd-166-9f4494.mp3', label: 'Ночной заезд' },
  { file: 'ogni-dalekoy-trassy-484-321725.mp3', label: 'Огни дальней трассы' },
  { file: 'stsena-na-glavnoy-stsene-202-e65fe4.mp3', label: 'Сцена на главной сцене' },
  { file: 'vibrant-funk-fusion_90078.mp3', label: 'Vibrant Funk Fusion' },
];
export const LAST_TRACK_KEY = 'ps:lastTrack'; // localStorage: какой трек играли последним

export const MAX_FILE_MB = 60;
// лимит по длительности: 60 МБ MP3 ≈ час+ аудио → PCM сожрёт память вкладки
export const MAX_TRACK_SEC = 15 * 60;

// Грейды по точности: accuracy = (perfect + 0.6*good) / total
export function grade(accuracy) {
  if (accuracy >= 0.98) return 'SS';
  if (accuracy >= 0.93) return 'S';
  if (accuracy >= 0.85) return 'A';
  if (accuracy >= 0.70) return 'B';
  if (accuracy >= 0.55) return 'C';
  if (accuracy >= 0.35) return 'D';
  return 'F';
}
