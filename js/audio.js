// Звук: AudioContext создаётся/возобновляется только из user gesture,
// декод с callback-обёрткой (старый Safari возвращает void, не Promise).
// Единственный источник времени — audioCtx.currentTime.

export class AudioEngine {
  constructor() {
    this.ctx = null;
    this.buffer = null;   // AudioBuffer всего трека
    this.src = null;
    this.playing = false;
    this.startCtxTime = 0;  // ctx.currentTime в момент start()
    this.startOffset = 0;   // позиция трека, с которой стартовали
    this.pausedAt = 0;      // позиция трека на паузе (в т.ч. отрицательная в отсчёте)
    this.resumeGen = 0;     // поколение resume(): отменяет resume, если за время
                            // await ctx.resume() снова нажали паузу
  }

  // Вызывать из обработчика клика/тапа — иначе браузер заблокирует контекст
  async ensure() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      this.ctx = new AC();
    }
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    return this.ctx;
  }

  // ArrayBuffer (MP3/WAV/...) → AudioBuffer + mono-микс для анализа
  async decode(arrayBuffer) {
    if (!this.ctx) throw new Error('AudioContext не создан (нужен user gesture)');
    const buf = await new Promise((resolve, reject) => {
      // обёртка: старый Safari не возвращает Promise из decodeAudioData
      const p = this.ctx.decodeAudioData(
        arrayBuffer,
        (b) => resolve(b),
        (e) => reject(e || new Error('Не удалось декодировать аудио'))
      );
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    });
    this.buffer = buf;

    const n = buf.length;
    const ch = buf.numberOfChannels;
    const mono = new Float32Array(n);
    for (let c = 0; c < ch; c++) {
      const data = buf.getChannelData(c);
      for (let i = 0; i < n; i++) mono[i] += data[i];
      if (ch === 1) break; // канал уже скопирован напрямую
    }
    if (ch > 1) for (let i = 0; i < n; i++) mono[i] /= ch;

    return { mono, sampleRate: buf.sampleRate, duration: buf.duration };
  }

  // Запуск воспроизведения с позиции трека off (сек) с отсрочкой delay (сек).
  // startCtxTime сдвигается на delay — getTime() во время отсрочки уходит в минус,
  // и часы Remain синхронны со звуком (ноты летят ровно по музыке).
  play(off = 0, delay = 0) {
    this.stopSource();
    this.src = this.ctx.createBufferSource();
    this.src.buffer = this.buffer;
    this.src.connect(this.ctx.destination);
    const when = this.ctx.currentTime + Math.max(0, delay);
    this.src.start(when, Math.max(0, off));
    this.startCtxTime = when;
    this.startOffset = off;
    this.playing = true;
  }

  pause() {
    this.resumeGen++; // отменяет незавершённый resume (гонка await ctx.resume)
    if (!this.playing) return;
    this.pausedAt = this.getTime();
    this.stopSource();
    this.playing = false;
  }

  async resume() {
    if (this.playing) return;
    const gen = ++this.resumeGen;
    // во время паузы браузер мог сам суспендить контекст (iOS Safari — всегда,
    // Chrome — для «тихого» контекста): без подъёма currentTime стоит навечно
    if (this.ctx && this.ctx.state === 'suspended') {
      try { await this.ctx.resume(); } catch (e) { /* политика autoplay */ }
    }
    if (gen !== this.resumeGen) return; // за время await снова нажали паузу
    // пауза внутри предстартового отсчёта (pausedAt < 0): остаток отсчёта
    // становится новой задержкой — аудио стартует из 0 ровно когда часы дойдут до 0,
    // часы продолжаются с pausedAt, синхрония звука и нот сохраняется
    this.play(Math.max(0, this.pausedAt), Math.max(0, -this.pausedAt));
  }

  stop() {
    this.stopSource();
    this.playing = false;
    this.pausedAt = 0;
  }

  stopSource() {
    if (this.src) {
      try { this.src.stop(); } catch (e) { /* уже остановлен */ }
      this.src.disconnect();
      this.src = null;
    }
  }

  // Позиция трека в секундах — только по часам контекста
  getTime() {
    if (this.playing) return this.startOffset + (this.ctx.currentTime - this.startCtxTime);
    return this.pausedAt;
  }

  get sampleRate() {
    return this.buffer ? this.buffer.sampleRate : this.ctx ? this.ctx.sampleRate : 0;
  }
}
