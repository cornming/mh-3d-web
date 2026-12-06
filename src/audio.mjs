/* ==============================================================
   程式化音效合成器 (Web Audio API Procedural Sound Synthesizer)
   全部音效即時合成、不使用外部音檔。

   訊號路徑：
     音效 → sfxOut ─┬─────────────→ 壓縮器 → masterGain → 喇叭
                    └→ 林間殘響 ──┘
     魔物音效 → 立體聲聲像（依魔物方位）→ 距離衰減 → sfxOut
     配樂 → musicInput → 濾波（暫停／瀕死時變悶）→ 壓低 → 配樂壓縮器 → musicGain → masterGain
   ============================================================== */

const SFX_HEADROOM = 0.72;
const MUSIC_HEADROOM = 0.85;

export class ProceduralAudio {
  constructor({ onStatus } = {}) {
    this.ctx = null;
    this.unavailable = false;
    this.resumeNotified = false;
    this.outputNode = null;
    this.masterGain = null;
    this.musicInput = null;
    this.musicFilter = null;
    this.musicDuck = null;
    this.musicGain = null;
    this.monsterPan = null;
    this.monsterGain = null;
    this.masterVolume = 0.8;
    this.musicVolume = 0.7;
    this.sfxVolume = 0.9;
    this.ambientStarted = false;
    this.paused = false;
    this.suspendedByHidden = false;
    this.noiseCache = new Map();
    this.birdTimer = 0;
    this.spatial = { pan: 0, gain: 1 };
    this.onStatus = typeof onStatus === 'function' ? onStatus : () => {};
  }

  init() {
    if (!this.ctx && !this.unavailable) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (!AudioContext) {
        this.unavailable = true;
        this.onStatus('目前瀏覽器不支援 Web Audio，遊戲仍可繼續。');
        return;
      }
      try {
        this.ctx = new AudioContext();
        this.buildGraph();
        this.startAmbient();
      } catch (error) {
        this.unavailable = true;
        this.ctx = null;
        this.onStatus('音效初始化失敗，但仍可繼續遊戲。');
        console.warn('Web Audio initialization failed', error);
        return;
      }
    }
    if (this.ctx && this.ctx.state === 'suspended' && !this.suspendedByHidden) {
      this.ctx.resume().catch(() => {
        if (!this.resumeNotified) {
          this.resumeNotified = true;
          this.onStatus('瀏覽器拒絕啟用音效，遊戲仍可繼續。');
        }
      });
    }
    this.startAmbient();
  }

  buildGraph() {
    const ctx = this.ctx;
    this.masterGain = ctx.createGain();
    this.masterGain.gain.value = this.masterVolume;
    this.masterGain.connect(ctx.destination);

    // --- 音效匯流排 ---
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.value = -18;
    compressor.knee.value = 18;
    compressor.ratio.value = 5;
    compressor.attack.value = 0.003;
    compressor.release.value = 0.18;
    compressor.connect(this.masterGain);
    this.outputNode = ctx.createGain();
    this.outputNode.gain.value = SFX_HEADROOM * this.sfxVolume;
    this.outputNode.connect(compressor);
    const forestReverb = ctx.createConvolver();
    forestReverb.buffer = this.createImpulseResponse(0.42, 2.6);
    const wetGain = ctx.createGain();
    wetGain.gain.value = 0.16;
    this.outputNode.connect(forestReverb);
    forestReverb.connect(wetGain);
    wetGain.connect(compressor);

    // --- 魔物的方位聲：左右聲像與距離衰減 ---
    this.monsterGain = ctx.createGain();
    this.monsterGain.gain.value = 1;
    this.monsterGain.connect(this.outputNode);
    if (typeof ctx.createStereoPanner === 'function') {
      this.monsterPan = ctx.createStereoPanner();
      this.monsterPan.connect(this.monsterGain);
    } else {
      this.monsterPan = this.monsterGain;
    }

    // --- 配樂匯流排 ---
    this.musicInput = ctx.createGain();
    this.musicFilter = ctx.createBiquadFilter();
    this.musicFilter.type = 'lowpass';
    this.musicFilter.frequency.value = 18000;
    this.musicFilter.Q.value = 0.5;
    this.musicDuck = ctx.createGain();
    const musicCompressor = ctx.createDynamicsCompressor();
    musicCompressor.threshold.value = -16;
    musicCompressor.knee.value = 12;
    musicCompressor.ratio.value = 3;
    musicCompressor.attack.value = 0.01;
    musicCompressor.release.value = 0.25;
    this.musicGain = ctx.createGain();
    this.musicGain.gain.value = MUSIC_HEADROOM * this.musicVolume;
    this.musicInput.connect(this.musicFilter);
    this.musicFilter.connect(this.musicDuck);
    this.musicDuck.connect(musicCompressor);
    const hall = ctx.createConvolver();
    hall.buffer = this.createImpulseResponse(2.4, 3.2);
    const hallWet = ctx.createGain();
    hallWet.gain.value = 0.3;
    this.musicDuck.connect(hall);
    hall.connect(hallWet);
    hallWet.connect(musicCompressor);
    musicCompressor.connect(this.musicGain);
    this.musicGain.connect(this.masterGain);
  }

  setPaused(paused) {
    this.paused = Boolean(paused);
  }

  /** 分頁切到背景時暫停整個音訊時鐘，回來時接續（配樂排程不會錯拍）。 */
  setHidden(hidden) {
    if (!this.ctx) return;
    if (hidden && this.ctx.state === 'running') {
      this.suspendedByHidden = true;
      this.ctx.suspend().catch(() => {});
    } else if (!hidden && this.suspendedByHidden) {
      this.suspendedByHidden = false;
      this.ctx.resume().catch(() => {});
    }
  }

  setMasterVolume(volume) {
    this.masterVolume = normalizeVolume(volume, 0.8);
    this.rampGain(this.masterGain, this.masterVolume);
  }

  setMusicVolume(volume) {
    this.musicVolume = normalizeVolume(volume, 0.7);
    this.rampGain(this.musicGain, MUSIC_HEADROOM * this.musicVolume);
  }

  setSfxVolume(volume) {
    this.sfxVolume = normalizeVolume(volume, 0.9);
    this.rampGain(this.outputNode, SFX_HEADROOM * this.sfxVolume);
  }

  rampGain(node, value) {
    if (node && this.ctx) node.gain.setTargetAtTime(value, this.ctx.currentTime, 0.03);
  }

  /**
   * 更新魔物聲音的方位：pan 為 -1（左）～ 1（右），gain 為距離衰減。
   * 每幀都會呼叫，數值變化不大時略過，避免堆積自動化事件。
   */
  setMonsterSpatial(pan, gain) {
    if (!this.ctx || !this.monsterGain) return;
    const clampedPan = Math.max(-1, Math.min(1, pan));
    const clampedGain = Math.max(0.12, Math.min(1, gain));
    if (Math.abs(clampedPan - this.spatial.pan) < 0.03 && Math.abs(clampedGain - this.spatial.gain) < 0.03) return;
    this.spatial.pan = clampedPan;
    this.spatial.gain = clampedGain;
    const now = this.ctx.currentTime;
    if (this.monsterPan && this.monsterPan.pan) this.monsterPan.pan.setTargetAtTime(clampedPan, now, 0.05);
    this.monsterGain.gain.setTargetAtTime(clampedGain, now, 0.05);
  }

  output() {
    return this.outputNode || this.ctx.destination;
  }

  monsterOutput() {
    return this.monsterPan || this.output();
  }

  createImpulseResponse(duration, decay) {
    const length = Math.max(1, Math.floor(this.ctx.sampleRate * duration));
    const impulse = this.ctx.createBuffer(2, length, this.ctx.sampleRate);
    for (let channel = 0; channel < impulse.numberOfChannels; channel++) {
      const data = impulse.getChannelData(channel);
      for (let index = 0; index < length; index++) {
        const envelope = Math.pow(1 - index / length, decay);
        data[index] = (Math.random() * 2 - 1) * envelope * (channel === 0 ? 0.8 : 0.68);
      }
    }
    return impulse;
  }

  noiseBuffer(duration) {
    const key = Math.round(duration * 1000);
    const cached = this.noiseCache.get(key);
    if (cached) return cached;
    const length = Math.max(1, Math.floor(this.ctx.sampleRate * duration));
    const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) {
      data[i] = (Math.random() * 2 - 1) * Math.exp(-i / (length * 0.22));
    }
    this.noiseCache.set(key, buffer);
    return buffer;
  }

  flatNoiseBuffer(duration) {
    const length = Math.max(1, Math.floor(this.ctx.sampleRate * duration));
    const buffer = this.ctx.createBuffer(1, length, this.ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < length; i++) data[i] = Math.random() * 2 - 1;
    return buffer;
  }

  /* ---------- 小工具：一次建立「振盪器 → 增益」或「雜訊 → 濾波 → 增益」 ---------- */

  /** 振盪器音：frequency 可滑到 glideTo；envelope 由 attack 升到 volume 再在 duration 內衰減。 */
  tone({ type = 'sine', frequency, glideTo = null, start = 0, duration = 0.2, volume = 0.1, attack = 0.005, dest = null }) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime + start;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(frequency, t);
    if (glideTo) osc.frequency.exponentialRampToValueAtTime(glideTo, t + duration);
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(volume, t + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    osc.connect(gain);
    gain.connect(dest || this.output());
    osc.start(t);
    osc.stop(t + duration + 0.03);
  }

  /** 濾波雜訊：sweepTo 會讓濾波頻率在 duration 內滑動。 */
  noise({ filter = 'bandpass', frequency = 1000, sweepTo = null, q = 0.8, start = 0, duration = 0.2, volume = 0.1, attack = 0.002, dest = null }) {
    if (!this.ctx) return;
    const t = this.ctx.currentTime + start;
    const source = this.ctx.createBufferSource();
    source.buffer = this.noiseBuffer(Math.max(0.05, duration));
    const node = this.ctx.createBiquadFilter();
    node.type = filter;
    node.frequency.setValueAtTime(frequency, t);
    if (sweepTo) node.frequency.exponentialRampToValueAtTime(sweepTo, t + duration);
    node.Q.value = q;
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, t);
    gain.gain.exponentialRampToValueAtTime(volume, t + attack);
    gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    source.connect(node);
    node.connect(gain);
    gain.connect(dest || this.output());
    source.start(t);
  }

  /* ---------- 環境音 ---------- */

  startAmbient() {
    if (!this.ctx || this.ambientStarted) return;
    this.ambientStarted = true;
    const now = this.ctx.currentTime;
    const ambientGain = this.ctx.createGain();
    ambientGain.gain.value = 0.022;
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.value = 420;
    ambientGain.connect(filter);
    filter.connect(this.output());

    // 低鳴調在 D（與配樂同調），不會和配樂的低音互相拍頻
    const drone = this.ctx.createOscillator();
    drone.type = 'sine';
    drone.frequency.value = 73.42;
    const droneGain = this.ctx.createGain();
    droneGain.gain.value = 0.6;
    drone.connect(droneGain);
    droneGain.connect(ambientGain);
    drone.start(now);

    const undertone = this.ctx.createOscillator();
    undertone.type = 'triangle';
    undertone.frequency.value = 110;
    const undertoneGain = this.ctx.createGain();
    undertoneGain.gain.value = 0.14;
    undertone.connect(undertoneGain);
    undertoneGain.connect(ambientGain);
    undertone.start(now);

    // 林間風聲：循環的帶通雜訊，音量與頻率由低頻振盪緩慢起伏。
    const windSource = this.ctx.createBufferSource();
    windSource.buffer = this.flatNoiseBuffer(3.2);
    windSource.loop = true;
    const windFilter = this.ctx.createBiquadFilter();
    windFilter.type = 'bandpass';
    windFilter.frequency.value = 520;
    windFilter.Q.value = 0.45;
    const windGain = this.ctx.createGain();
    windGain.gain.value = 0.02;
    const gust = this.ctx.createOscillator();
    gust.type = 'sine';
    gust.frequency.value = 0.09;
    const gustDepth = this.ctx.createGain();
    gustDepth.gain.value = 0.012;
    gust.connect(gustDepth);
    gustDepth.connect(windGain.gain);
    const sweep = this.ctx.createGain();
    sweep.gain.value = 190;
    gust.connect(sweep);
    sweep.connect(windFilter.frequency);
    windSource.connect(windFilter);
    windFilter.connect(windGain);
    windGain.connect(this.output());
    windSource.start(now);
    gust.start(now);

    this.ambientNodes = [drone, undertone, ambientGain, filter, windSource, windFilter, windGain, gust];
    this.scheduleBirdCall();
  }

  scheduleBirdCall() {
    if (!this.ctx) return;
    clearTimeout(this.birdTimer);
    const delay = 4200 + Math.random() * 7800;
    this.birdTimer = setTimeout(() => {
      if (this.ctx && this.ctx.state === 'running' && !this.paused && !document.hidden) {
        this.playBirdCall();
      }
      this.scheduleBirdCall();
    }, delay);
  }

  playBirdCall() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const notes = 2 + Math.floor(Math.random() * 3);
    const base = 2100 + Math.random() * 1500;
    for (let i = 0; i < notes; i++) {
      const start = now + i * (0.11 + Math.random() * 0.05);
      const osc = this.ctx.createOscillator();
      const gain = this.ctx.createGain();
      osc.type = 'sine';
      osc.frequency.setValueAtTime(base * (1 + i * 0.06), start);
      osc.frequency.exponentialRampToValueAtTime(base * (1.22 + Math.random() * 0.2), start + 0.07);
      gain.gain.setValueAtTime(0.0001, start);
      gain.gain.exponentialRampToValueAtTime(0.014, start + 0.015);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + 0.09);
      osc.connect(gain);
      gain.connect(this.output());
      osc.start(start);
      osc.stop(start + 0.1);
    }
  }

  /* ---------- 介面 ---------- */

  /** 介面與任務演出共用的短音：依序播放 [頻率, 起始秒, 長度, 音量, 波形, 滑音目標]。 */
  playTones(tones) {
    if (!this.ctx) return;
    tones.forEach(([frequency, offset = 0, duration = 0.12, volume = 0.1, type = 'triangle', glideTo = null]) => {
      this.tone({ type, frequency, glideTo, start: offset, duration, volume, attack: 0.012 });
    });
  }
  playUiMove() {
    this.playTones([[620, 0, 0.05, 0.035, 'triangle']]);
  }
  playUiConfirm() {
    this.playTones([[587, 0, 0.07, 0.07, 'triangle'], [880, 0.055, 0.13, 0.07, 'triangle']]);
  }
  playUiBack() {
    this.playTones([[440, 0, 0.07, 0.055, 'triangle'], [294, 0.05, 0.12, 0.055, 'triangle']]);
  }
  playUiDeny() {
    this.playTones([[150, 0, 0.09, 0.09, 'square'], [118, 0.07, 0.12, 0.08, 'square']]);
  }
  /** 重新擲骰：骰子在木桌上滾動幾下後停住。 */
  playDice() {
    if (!this.ctx) return;
    let offset = 0;
    for (let index = 0; index < 6; index++) {
      offset += 0.045 + Math.random() * 0.05 + index * 0.012;
      this.noise({ filter: 'bandpass', frequency: 1800 + Math.random() * 1400, q: 3, start: offset, duration: 0.04, volume: 0.06 - index * 0.006 });
      this.tone({ type: 'triangle', frequency: 520 + Math.random() * 300, start: offset, duration: 0.035, volume: 0.025 });
    }
    this.playTones([[587, offset + 0.08, 0.1, 0.05], [880, offset + 0.14, 0.2, 0.05, 'sine']]);
  }
  /** 選擇護石：清亮的鈴聲和弦。 */
  playCharmSelect() {
    this.playTones([[1175, 0, 0.5, 0.035, 'sine'], [1480, 0.04, 0.5, 0.03, 'sine'], [1760, 0.08, 0.6, 0.03, 'sine']]);
  }
  playChargeTick(level = 1) {
    const frequency = [0, 587, 740, 880][Math.max(1, Math.min(3, level))];
    this.playTones([[frequency, 0, 0.1, 0.08, 'sine'], [frequency * 1.5, 0.02, 0.14, 0.05, 'sine']]);
  }
  playLockOn(active) {
    this.playTones(active
      ? [[880, 0, 0.06, 0.05, 'triangle'], [1320, 0.05, 0.09, 0.05, 'triangle']]
      : [[740, 0, 0.06, 0.04, 'triangle'], [494, 0.05, 0.09, 0.04, 'triangle']]);
  }
  playWeaponSwap() {
    if (!this.ctx) return;
    this.noise({ filter: 'bandpass', frequency: 2600, sweepTo: 6200, q: 2.5, duration: 0.22, volume: 0.08 });
    this.tone({ type: 'triangle', frequency: 1250, glideTo: 2500, duration: 0.25, volume: 0.04 });
    this.tone({ type: 'triangle', frequency: 190, glideTo: 120, start: 0.05, duration: 0.12, volume: 0.08 });
  }
  /** 秘傳奧義的輸入進度：每輸入對一個動作，音高往上爬一階（D 小調五聲音階）。 */
  playComboStep(step) {
    const scale = [587, 698, 784, 880, 1047];
    const frequency = scale[Math.max(0, Math.min(scale.length - 1, step - 1))];
    this.playTones([[frequency, 0, 0.12, 0.05, 'sine'], [frequency * 2, 0.01, 0.1, 0.018, 'sine']]);
  }
  /** 秘傳奧義冷卻完畢。 */
  playSecretReady() {
    this.playTones([[1175, 0, 0.3, 0.035, 'sine'], [1760, 0.08, 0.45, 0.03, 'sine']]);
  }
  playQuestStart() {
    this.playTones([
      [147, 0, 0.5, 0.1, 'triangle'],
      [220, 0.02, 0.5, 0.07, 'triangle'],
      [294, 0.3, 0.75, 0.09, 'triangle'],
      [440, 0.34, 0.8, 0.06, 'sine']
    ]);
  }
  /** 剩餘時間提示：最後一分鐘每 10 秒一聲，最後 10 秒每秒一聲。 */
  playTimerWarning(urgent = false) {
    this.playTones(urgent
      ? [[1568, 0, 0.18, 0.05, 'sine'], [2349, 0.01, 0.12, 0.02, 'sine']]
      : [[1175, 0, 0.35, 0.045, 'sine'], [1760, 0.01, 0.25, 0.018, 'sine']]);
  }
  /** 瀕死心跳：低沉的「咚、咚」。 */
  playHeartbeat() {
    if (!this.ctx) return;
    this.tone({ type: 'sine', frequency: 68, glideTo: 44, duration: 0.16, volume: 0.32 });
    this.tone({ type: 'sine', frequency: 60, glideTo: 40, start: 0.2, duration: 0.18, volume: 0.24 });
  }

  /* ---------- 獵人 ---------- */

  playFootstep(heavy = false) {
    if (!this.ctx) return;
    this.noise({ filter: 'lowpass', frequency: heavy ? 180 : 240, duration: 0.07, volume: heavy ? 0.08 : 0.045, attack: 0.001 });
  }
  playSlash(heavy = false) {
    if (!this.ctx) return;
    const length = heavy ? 0.28 : 0.16;
    this.tone({ type: 'sine', frequency: heavy ? 280 : 420, glideTo: 60, duration: length, volume: 0.3, attack: 0.002 });
    const airLength = heavy ? 0.22 : 0.12;
    this.noise({ filter: 'bandpass', frequency: heavy ? 900 : 1400, sweepTo: 260, q: 0.7, duration: airLength, volume: heavy ? 0.22 : 0.12, attack: 0.002 });
  }
  /** 跳躍：衣擺破風聲；二段跳更高、更亮。 */
  playJump(double = false) {
    if (!this.ctx) return;
    this.noise({
      filter: 'bandpass', frequency: double ? 900 : 600, sweepTo: double ? 2800 : 1700, q: 0.9,
      duration: double ? 0.26 : 0.16, volume: double ? 0.13 : 0.08, attack: 0.01
    });
    this.tone({ type: 'sine', frequency: double ? 520 : 330, glideTo: double ? 1180 : 640, duration: 0.15, volume: double ? 0.06 : 0.04 });
  }
  playLand(heavy = false) {
    if (!this.ctx) return;
    this.noise({ filter: 'lowpass', frequency: heavy ? 260 : 360, duration: heavy ? 0.16 : 0.08, volume: heavy ? 0.16 : 0.07, attack: 0.001 });
  }
  /** 下落斬：從空中急墜的破風聲。 */
  playPlunge() {
    if (!this.ctx) return;
    this.noise({ filter: 'bandpass', frequency: 2400, sweepTo: 480, q: 0.8, duration: 0.32, volume: 0.15, attack: 0.01 });
    this.tone({ type: 'triangle', frequency: 900, glideTo: 220, duration: 0.3, volume: 0.05 });
  }
  /** 下落斬著地：地面震波＋刀身撞擊的金屬聲。 */
  playPlungeImpact() {
    if (!this.ctx) return;
    this.tone({ type: 'sine', frequency: 120, glideTo: 30, duration: 0.55, volume: 0.5, attack: 0.002 });
    this.noise({ filter: 'lowpass', frequency: 760, sweepTo: 140, duration: 0.45, volume: 0.42, attack: 0.002 });
    this.noise({ filter: 'highpass', frequency: 1800, duration: 0.1, volume: 0.14, attack: 0.001 });
    this.tone({ type: 'triangle', frequency: 1400, glideTo: 300, duration: 0.2, volume: 0.07, attack: 0.001 });
  }
  /** 連擊數每 10 下：依段位升高音高的短琶音。 */
  playChainMilestone(tier = 1) {
    const base = [587, 659, 784, 880][Math.max(0, Math.min(3, tier))];
    this.playTones([
      [base, 0, 0.12, 0.06, 'triangle'],
      [base * 1.26, 0.06, 0.12, 0.06, 'triangle'],
      [base * 1.5, 0.12, 0.3, 0.07, 'triangle'],
      [base * 2, 0.13, 0.34, 0.03, 'sine']
    ]);
  }
  playHit(heavy = false) {
    if (!this.ctx) return;
    // 打擊衝擊雜音＋低頻重音＋金屬回響
    this.noise({ filter: 'lowpass', frequency: heavy ? 600 : 1200, duration: heavy ? 0.2 : 0.1, volume: heavy ? 0.8 : 0.45, attack: 0.001 });
    this.tone({ type: 'triangle', frequency: heavy ? 120 : 180, glideTo: 30, duration: 0.15, volume: heavy ? 0.6 : 0.3, attack: 0.001 });
    this.tone({ type: 'triangle', frequency: heavy ? 820 : 1160, glideTo: 240, duration: 0.11, volume: heavy ? 0.18 : 0.1, attack: 0.001 });
  }
  /** 弱點命中：在一般命中聲上疊一個清脆的高音。 */
  playWeakpoint() {
    this.playTones([[1568, 0, 0.12, 0.05, 'sine'], [2093, 0.03, 0.16, 0.035, 'sine']]);
  }
  playRoll() {
    if (!this.ctx) return;
    this.tone({ type: 'sine', frequency: 120, glideTo: 40, duration: 0.2, volume: 0.2, attack: 0.002 });
    this.noise({ filter: 'bandpass', frequency: 500, sweepTo: 1400, q: 0.6, duration: 0.24, volume: 0.06 });
  }
  /** 精準迴避：疾風聲＋清亮的鐘聲，配合慢動作。 */
  playPerfectDodge() {
    if (!this.ctx) return;
    this.noise({ filter: 'bandpass', frequency: 380, sweepTo: 2800, q: 1.2, duration: 0.42, volume: 0.12, attack: 0.05 });
    this.playTones([
      [1319, 0, 0.9, 0.06, 'sine'],
      [1976, 0.02, 0.8, 0.035, 'sine'],
      [2637, 0.05, 0.6, 0.02, 'sine']
    ]);
  }
  /** 喝藥：三聲吞嚥，最後一聲回復的閃光音。 */
  playHeal() {
    if (!this.ctx) return;
    [0.18, 0.46, 0.74].forEach((offset) => {
      this.tone({ type: 'sine', frequency: 280, glideTo: 170, start: offset, duration: 0.12, volume: 0.12 });
    });
    this.playTones([[523, 1.0, 0.25, 0.05, 'triangle'], [784, 1.06, 0.3, 0.045, 'triangle'], [1047, 1.12, 0.45, 0.04, 'sine']]);
  }
  playSharpen() {
    if (!this.ctx) return;
    this.tone({ type: 'sine', frequency: 1400, glideTo: 2600, duration: 0.25, volume: 0.22, attack: 0.002 });
    this.noise({ filter: 'highpass', frequency: 3500, duration: 0.2, volume: 0.05 });
  }
  playSharpenDone() {
    this.playTones([[1760, 0, 0.5, 0.05, 'sine'], [2637, 0.03, 0.6, 0.03, 'sine']]);
  }

  /** 連技與秘傳奧義的出招聲。 */
  playTechnique(kind) {
    if (!this.ctx) return;
    switch (kind) {
      case 'whirl':
        this.noise({ filter: 'bandpass', frequency: 300, sweepTo: 2200, q: 1, duration: 0.3, volume: 0.2, attack: 0.03 });
        this.noise({ filter: 'bandpass', frequency: 2200, sweepTo: 400, q: 1, start: 0.28, duration: 0.3, volume: 0.16 });
        this.tone({ type: 'sine', frequency: 160, glideTo: 70, duration: 0.5, volume: 0.18 });
        break;
      case 'thrust':
        this.noise({ filter: 'bandpass', frequency: 700, sweepTo: 3200, q: 1.4, duration: 0.18, volume: 0.2, attack: 0.01 });
        this.tone({ type: 'triangle', frequency: 520, glideTo: 1400, duration: 0.12, volume: 0.06 });
        break;
      case 'flurry':
        for (let index = 0; index < 4; index++) {
          this.noise({ filter: 'bandpass', frequency: 1500 + index * 200, sweepTo: 420, q: 0.8, start: index * 0.09, duration: 0.1, volume: 0.1 });
        }
        break;
      case 'power':
        this.playTones([[294, 0, 0.35, 0.09, 'sawtooth', 440], [587, 0.02, 0.3, 0.05, 'triangle']]);
        break;
      case 'counter':
        this.playTones([[880, 0, 0.12, 0.06, 'sine'], [1319, 0.06, 0.4, 0.05, 'sine']]);
        this.noise({ filter: 'bandpass', frequency: 600, sweepTo: 2400, q: 1, duration: 0.3, volume: 0.1 });
        break;
      case 'secret':
      default:
        // 秘傳奧義：低沉的轟鳴、上升的光芒與 D 大和弦
        this.tone({ type: 'sine', frequency: 110, glideTo: 36, duration: 0.9, volume: 0.42, attack: 0.004 });
        this.noise({ filter: 'bandpass', frequency: 300, sweepTo: 4200, q: 0.9, duration: 0.6, volume: 0.16, attack: 0.08 });
        [294, 440, 587, 740].forEach((frequency, index) => {
          this.tone({ type: 'sawtooth', frequency, start: index * 0.03, duration: 1.1, volume: 0.025, attack: 0.12 });
        });
        this.playTones([[1175, 0.1, 0.8, 0.04, 'sine'], [1760, 0.16, 0.9, 0.03, 'sine']]);
        break;
    }
  }
  /** 天雷斬的落雷：爆裂聲與滾雷。 */
  playThunder() {
    if (!this.ctx) return;
    this.noise({ filter: 'highpass', frequency: 1800, duration: 0.18, volume: 0.35, attack: 0.001 });
    this.noise({ filter: 'lowpass', frequency: 420, sweepTo: 90, q: 0.7, start: 0.04, duration: 1.4, volume: 0.4, attack: 0.02 });
    this.tone({ type: 'sine', frequency: 70, glideTo: 28, start: 0.02, duration: 1.1, volume: 0.35 });
  }
  playPartBreak() {
    if (!this.ctx) return;
    this.tone({ type: 'triangle', frequency: 1180, glideTo: 180, duration: 0.36, volume: 0.22, attack: 0.001 });
    this.noise({ filter: 'highpass', frequency: 850, sweepTo: 260, duration: 0.18, volume: 0.16, attack: 0.001 });
  }

  /* ---------- 魔物（經過方位聲像） ---------- */

  playRoar() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const dest = this.monsterOutput();
    // 龍吼：失真調頻鋸齒波
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(140, now);
    osc.frequency.linearRampToValueAtTime(260, now + 0.35);
    osc.frequency.exponentialRampToValueAtTime(80, now + 1.2);
    gain.gain.setValueAtTime(0.5, now);
    gain.gain.linearRampToValueAtTime(0.7, now + 0.4);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 1.3);
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.setValueAtTime(450, now);
    filter.Q.value = 2.0;
    osc.connect(filter);
    filter.connect(gain);
    gain.connect(dest);
    osc.start(now);
    osc.stop(now + 1.3);
    this.tone({ type: 'triangle', frequency: 54, glideTo: 28, duration: 1.4, volume: 0.42, attack: 0.002, dest });
    this.noise({ filter: 'lowpass', frequency: 620, sweepTo: 180, duration: 1.25, volume: 0.16, attack: 0.002, dest });
  }
  playWingWhoosh(enraged = false) {
    if (!this.ctx) return;
    this.noise({
      filter: 'bandpass', frequency: enraged ? 420 : 300, sweepTo: enraged ? 1200 : 850, q: 0.55,
      duration: enraged ? 0.3 : 0.22, volume: enraged ? 0.24 : 0.14, attack: 0.06, dest: this.monsterOutput()
    });
  }
  playEnragePulse() {
    this.tone({ type: 'sine', frequency: 96, glideTo: 260, duration: 0.42, volume: 0.24, attack: 0.05 });
  }
  playTelegraph(kind = 'charge', enraged = false) {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const dest = this.monsterOutput();
    const pitches = {
      charge: [92, 180, 0.5, 'sine'],
      spin: [180, 520, 0.34, 'triangle'],
      leap: [70, 240, 0.6, 'sawtooth'],
      volley: [400, 900, 0.5, 'square'],
      bite: [150, 420, 0.35, 'sawtooth'],
      takeoff: [120, 260, 0.5, 'triangle'],
      dive: [320, 1400, 0.7, 'sawtooth'],
      gust: [120, 300, 0.6, 'triangle'],
      orb: [500, 1200, 0.5, 'sine'],
      drill: [220, 1500, 0.6, 'square'],
      roll: [90, 200, 0.6, 'sawtooth'],
      rocks: [60, 150, 0.55, 'sawtooth'],
      burrow: [70, 110, 0.6, 'sawtooth'],
      erupt: [50, 130, 0.8, 'sawtooth']
    };
    const [from, to, length, type] = pitches[kind] || pitches.charge;
    const osc = this.ctx.createOscillator();
    const gain = this.ctx.createGain();
    const filter = this.ctx.createBiquadFilter();
    osc.type = type;
    osc.frequency.setValueAtTime(from, now);
    osc.frequency.exponentialRampToValueAtTime(to, now + length * 0.85);
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(enraged ? 980 : 720, now);
    filter.frequency.linearRampToValueAtTime(enraged ? 1500 : 1100, now + 0.4);
    gain.gain.setValueAtTime(0.001, now);
    gain.gain.exponentialRampToValueAtTime((enraged ? 0.2 : 0.13) * (type === 'square' ? 0.4 : 1), now + 0.08);
    gain.gain.exponentialRampToValueAtTime(0.001, now + length);
    osc.connect(filter);
    filter.connect(gain);
    gain.connect(dest);
    osc.start(now);
    osc.stop(now + length + 0.02);
    if (kind === 'volley') {
      // 背棘豎起的喀啦聲
      for (let index = 0; index < 5; index++) {
        this.noise({ filter: 'bandpass', frequency: 2400 + index * 300, q: 4, start: 0.08 + index * 0.07, duration: 0.03, volume: 0.05, dest });
      }
    }
  }
  /** 魔物的腳步：低沉的地鳴。 */
  playMonsterStep(heavy = false) {
    if (!this.ctx) return;
    const dest = this.monsterOutput();
    this.tone({ type: 'sine', frequency: heavy ? 64 : 76, glideTo: 36, duration: 0.28, volume: heavy ? 0.2 : 0.14, attack: 0.003, dest });
    this.noise({ filter: 'lowpass', frequency: 240, duration: 0.14, volume: heavy ? 0.1 : 0.06, attack: 0.002, dest });
  }
  /** 魔物受創（倒地、部位破壞）：帶顫音的低吼。 */
  playMonsterHurt() {
    if (!this.ctx) return;
    const now = this.ctx.currentTime;
    const dest = this.monsterOutput();
    const osc = this.ctx.createOscillator();
    osc.type = 'sawtooth';
    osc.frequency.setValueAtTime(150, now);
    osc.frequency.exponentialRampToValueAtTime(70, now + 0.6);
    const filter = this.ctx.createBiquadFilter();
    filter.type = 'bandpass';
    filter.frequency.value = 520;
    filter.Q.value = 1.6;
    const gain = this.ctx.createGain();
    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.32, now + 0.05);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.65);
    const tremolo = this.ctx.createOscillator();
    tremolo.frequency.value = 17;
    const depth = this.ctx.createGain();
    depth.gain.value = 0.12;
    tremolo.connect(depth);
    depth.connect(gain.gain);
    osc.connect(filter);
    filter.connect(gain);
    gain.connect(dest);
    osc.start(now);
    tremolo.start(now);
    osc.stop(now + 0.7);
    tremolo.stop(now + 0.7);
  }
  playLeapLaunch() {
    if (!this.ctx) return;
    const dest = this.monsterOutput();
    this.noise({ filter: 'bandpass', frequency: 220, sweepTo: 1100, q: 0.8, duration: 0.4, volume: 0.2, attack: 0.05, dest });
    this.tone({ type: 'sine', frequency: 90, glideTo: 50, duration: 0.25, volume: 0.25, dest });
  }
  playLeapImpact() {
    if (!this.ctx) return;
    const dest = this.monsterOutput();
    this.tone({ type: 'sine', frequency: 95, glideTo: 28, duration: 0.9, volume: 0.55, attack: 0.002, dest });
    this.noise({ filter: 'lowpass', frequency: 520, sweepTo: 120, duration: 0.7, volume: 0.4, attack: 0.002, dest });
    this.noise({ filter: 'highpass', frequency: 1400, duration: 0.12, volume: 0.14, attack: 0.001, dest });
  }
  playSpikeVolley(count = 3) {
    if (!this.ctx) return;
    const dest = this.monsterOutput();
    for (let index = 0; index < count; index++) {
      const start = index * 0.05;
      this.noise({ filter: 'bandpass', frequency: 1400, sweepTo: 3200, q: 2, start, duration: 0.08, volume: 0.08, dest });
      this.tone({ type: 'sine', frequency: 2000 - index * 90, glideTo: 700, start, duration: 0.32, volume: 0.03, dest });
    }
  }
  /* ---------- 嵐翼龍 ---------- */

  /** 振翅：低沉的鼓風聲。 */
  playWingFlap(strong = false) {
    if (!this.ctx) return;
    const dest = this.monsterOutput();
    this.noise({ filter: 'bandpass', frequency: 170, sweepTo: 560, q: 0.6, duration: 0.28, volume: strong ? 0.2 : 0.1, attack: 0.06, dest });
    this.tone({ type: 'sine', frequency: 72, glideTo: 44, duration: 0.22, volume: strong ? 0.12 : 0.06, dest });
  }
  /** 俯衝：尖銳的嘯聲加上破風。 */
  playDiveScreech() {
    if (!this.ctx) return;
    const dest = this.monsterOutput();
    this.tone({ type: 'sawtooth', frequency: 880, glideTo: 1700, duration: 0.25, volume: 0.06, attack: 0.02, dest });
    this.tone({ type: 'sawtooth', frequency: 1700, glideTo: 520, start: 0.22, duration: 0.45, volume: 0.05, dest });
    this.noise({ filter: 'bandpass', frequency: 600, sweepTo: 2600, q: 0.7, duration: 0.6, volume: 0.22, attack: 0.08, dest });
  }
  /** 風壓：一陣貼地橫掃的強風。 */
  playGust() {
    if (!this.ctx) return;
    const dest = this.monsterOutput();
    this.noise({ filter: 'bandpass', frequency: 380, sweepTo: 1500, q: 0.5, duration: 0.75, volume: 0.32, attack: 0.05, dest });
    this.noise({ filter: 'lowpass', frequency: 320, duration: 0.55, volume: 0.2, attack: 0.02, dest });
  }
  /** 吐出風彈。 */
  playWindOrb() {
    if (!this.ctx) return;
    const dest = this.monsterOutput();
    this.tone({ type: 'sine', frequency: 260, glideTo: 760, duration: 0.24, volume: 0.09, dest });
    this.noise({ filter: 'bandpass', frequency: 1200, sweepTo: 2600, q: 3, duration: 0.2, volume: 0.06, dest });
  }
  playOrbImpact() {
    if (!this.ctx) return;
    this.noise({ filter: 'bandpass', frequency: 700, q: 0.8, duration: 0.26, volume: 0.15, attack: 0.002 });
    this.tone({ type: 'sine', frequency: 210, glideTo: 80, duration: 0.2, volume: 0.09 });
  }

  /* ---------- 岩鑽甲龍 ---------- */

  /** 在地底鑽行的低頻地鳴。 */
  playBurrowRumble(strong = false) {
    if (!this.ctx) return;
    const dest = this.monsterOutput();
    this.tone({ type: 'sine', frequency: 50, glideTo: 36, duration: 0.7, volume: strong ? 0.3 : 0.18, attack: 0.08, dest });
    this.noise({ filter: 'lowpass', frequency: 190, duration: 0.7, volume: strong ? 0.22 : 0.13, attack: 0.1, dest });
  }
  /** 破土而出：爆裂與碎石。 */
  playErupt() {
    if (!this.ctx) return;
    const dest = this.monsterOutput();
    this.tone({ type: 'sine', frequency: 84, glideTo: 26, duration: 1.0, volume: 0.55, attack: 0.002, dest });
    this.noise({ filter: 'lowpass', frequency: 900, sweepTo: 150, duration: 0.8, volume: 0.45, attack: 0.002, dest });
    for (let index = 0; index < 6; index++) {
      this.noise({ filter: 'highpass', frequency: 1600 + index * 200, start: 0.05 + index * 0.06, duration: 0.04, volume: 0.07, dest });
    }
  }
  /** 地面竄出岩刺。 */
  playRockSpike() {
    if (!this.ctx) return;
    const dest = this.monsterOutput();
    this.noise({ filter: 'bandpass', frequency: 520, q: 1.2, duration: 0.14, volume: 0.13, attack: 0.002, dest });
    this.tone({ type: 'triangle', frequency: 170, glideTo: 70, duration: 0.12, volume: 0.1, dest });
  }
  playSpikeImpact() {
    this.noise({ filter: 'bandpass', frequency: 900, q: 1.4, duration: 0.09, volume: 0.12, attack: 0.001 });
    this.tone({ type: 'triangle', frequency: 320, glideTo: 120, duration: 0.1, volume: 0.08 });
  }
}

function normalizeVolume(volume, fallback) {
  return Math.min(1, Math.max(0, Number.isFinite(volume) ? volume : fallback));
}
