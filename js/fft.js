// Итеративный FFT radix-2 (Кули—Тьюки) на Float32Array: re/im модифицируются на месте.
// Таблицы переворота бит и твидл-факторов кэшируются на размер.

const tablesCache = new Map();

function getTables(n) {
  let t = tablesCache.get(n);
  if (!t) {
    const bits = Math.log2(n) | 0;
    const rev = new Uint16Array(n);
    for (let i = 0; i < n; i++) {
      let r = 0;
      for (let b = 0; b < bits; b++) r = (r << 1) | ((i >> b) & 1);
      rev[i] = r;
    }
    // cosT[k] = cos(2πk/n), sinT[k] = sin(2πk/n) для k < n/2
    const cosT = new Float32Array(n >> 1);
    const sinT = new Float32Array(n >> 1);
    for (let k = 0; k < (n >> 1); k++) {
      const a = (2 * Math.PI * k) / n;
      cosT[k] = Math.cos(a);
      sinT[k] = Math.sin(a);
    }
    t = { rev, cosT, sinT };
    tablesCache.set(n, t);
  }
  return t;
}

export function fft(re, im) {
  const n = re.length;
  if (n !== im.length || n === 0 || (n & (n - 1)) !== 0) {
    throw new Error('FFT: длина массива должна быть степенью 2');
  }
  const { rev, cosT, sinT } = getTables(n);

  // Перестановка с переворотом бит
  for (let i = 0; i < n; i++) {
    const j = rev[i];
    if (j > i) {
      let tmp = re[i]; re[i] = re[j]; re[j] = tmp;
      tmp = im[i]; im[i] = im[j]; im[j] = tmp;
    }
  }

  // Бабочки
  for (let len = 2; len <= n; len <<= 1) {
    const half = len >> 1;
    const step = n / len; // шаг индексации твидл-факторов
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < half; k++) {
        const wIdx = k * step;
        const wr = cosT[wIdx];
        const wi = -sinT[wIdx];
        const a = i + k;
        const b = a + half;
        const tr = re[b] * wr - im[b] * wi;
        const ti = re[b] * wi + im[b] * wr;
        re[b] = re[a] - tr;
        im[b] = im[a] - ti;
        re[a] += tr;
        im[a] += ti;
      }
    }
  }
}
