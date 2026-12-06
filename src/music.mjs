/* ==============================================================
   程序化配樂：以 Web Audio API 即時合成的原創樂曲，不使用外部音檔。
   - MusicSynth：合成樂器（弦樂鋪底、豎琴、長笛、銅管、太鼓、定音鼓…）
   - THEMES：每首曲子的和弦、旋律與編曲（依小節排程）
   - MusicDirector：前瞻排程器，處理換曲淡入淡出、戰鬥強度與暫停壓低音量
   ============================================================== */

const NOTE_OFFSETS = Object.freeze({ C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 });

/** 'A4'、'C#5'、'Bb2' → MIDI 音高。 */
export function noteToMidi(name) {
  const match = /^([A-G])(#|b)?(-?\d)$/.exec(name);
  if (!match) throw new RangeError(`invalid note name: ${name}`);
  const [, letter, accidental, octave] = match;
  const shift = accidental === '#' ? 1 : (accidental === 'b' ? -1 : 0);
  return 12 * (Number(octave) + 1) + NOTE_OFFSETS[letter] + shift;
}

export const midiToFrequency = (midi) => 440 * 2 ** ((midi - 69) / 12);
export const noteFrequency = (name) => midiToFrequency(noteToMidi(name));

/* ---------------------------------------------------------------
   合成樂器
   --------------------------------------------------------------- */
export class MusicSynth {
  constructor(ctx) {
    this.ctx = ctx;
    const length = Math.floor(ctx.sampleRate * 1.5);
    this.noise = ctx.createBuffer(1, length, ctx.sampleRate);
    const data = this.noise.getChannelData(0);
    for (let index = 0; index < length; index++) data[index] = Math.random() * 2 - 1;
  }

  osc(type, frequency, t, stop, out, detune = 0) {
    const node = this.ctx.createOscillator();
    node.type = type;
    node.frequency.setValueAtTime(frequency, t);
    if (detune) node.detune.setValueAtTime(detune, t);
    node.connect(out);
    node.start(t);
    node.stop(stop);
    return node;
  }

  gain(value, out) {
    const node = this.ctx.createGain();
    node.gain.value = value;
    node.connect(out);
    return node;
  }

  filter(type, frequency, q, out) {
    const node = this.ctx.createBiquadFilter();
    node.type = type;
    node.frequency.value = frequency;
    node.Q.value = q;
    node.connect(out);
    return node;
  }

  noiseSource(t, duration, out) {
    const source = this.ctx.createBufferSource();
    source.buffer = this.noise;
    // 銅鈸等長音會超過雜訊緩衝的長度，改用循環播放
    source.loop = duration > 0.9;
    source.connect(out);
    source.start(t, Math.random() * 0.5, duration + 0.05);
    return source;
  }

  /** 弦樂鋪底：每個音兩支微走音的鋸齒波，經低通濾波，慢起慢收。 */
  pad(notes, t, duration, { gain = 0.04, cutoff = 1400, attack = 0.5, release = 1.4, out }) {
    const amp = this.gain(0, out);
    const tone = this.filter('lowpass', cutoff * 0.55, 0.5, amp);
    tone.frequency.setValueAtTime(cutoff * 0.55, t);
    tone.frequency.linearRampToValueAtTime(cutoff, t + Math.min(duration, attack * 2.2));
    amp.gain.setValueAtTime(0.0001, t);
    amp.gain.linearRampToValueAtTime(gain, t + attack);
    amp.gain.setValueAtTime(gain, t + duration);
    amp.gain.setTargetAtTime(0.0001, t + duration, release / 4);
    const stop = t + duration + release + 0.1;
    notes.forEach((note) => {
      const frequency = typeof note === 'number' ? note : noteFrequency(note);
      this.osc('sawtooth', frequency, t, stop, tone, -7);
      this.osc('sawtooth', frequency, t, stop, tone, 7);
    });
  }

  /** 豎琴：三角波＋八度泛音，濾波器由亮轉暗。 */
  harp(frequency, t, { gain = 0.05, decay = 1.6, out }) {
    const amp = this.gain(0, out);
    const tone = this.filter('lowpass', 3600, 0.8, amp);
    tone.frequency.setValueAtTime(Math.min(6000, frequency * 6), t);
    tone.frequency.exponentialRampToValueAtTime(Math.max(300, frequency * 1.4), t + decay * 0.6);
    amp.gain.setValueAtTime(0.0001, t);
    amp.gain.exponentialRampToValueAtTime(gain, t + 0.006);
    amp.gain.exponentialRampToValueAtTime(0.0001, t + decay);
    this.osc('triangle', frequency, t, t + decay + 0.05, tone);
    const overtone = this.gain(0.28, tone);
    this.osc('sine', frequency * 2, t, t + decay + 0.05, overtone);
  }

  /** 長笛：正弦波為主、延遲顫音與些許氣音。 */
  flute(frequency, t, duration, { gain = 0.07, out }) {
    const end = t + duration;
    const amp = this.gain(0, out);
    amp.gain.setValueAtTime(0.0001, t);
    amp.gain.linearRampToValueAtTime(gain, t + 0.07);
    amp.gain.setValueAtTime(gain * 0.88, Math.max(t + 0.08, end - 0.1));
    amp.gain.linearRampToValueAtTime(0.0001, end + 0.06);
    const main = this.osc('sine', frequency, t, end + 0.1, amp);
    const body = this.gain(0.16, amp);
    const second = this.osc('triangle', frequency, t, end + 0.1, body);
    if (duration > 0.35) {
      const vibrato = this.ctx.createOscillator();
      vibrato.frequency.value = 5.3;
      const depth = this.ctx.createGain();
      depth.gain.setValueAtTime(0, t);
      depth.gain.linearRampToValueAtTime(frequency * 0.006, t + Math.min(0.45, duration * 0.6));
      vibrato.connect(depth);
      depth.connect(main.frequency);
      depth.connect(second.frequency);
      vibrato.start(t);
      vibrato.stop(end + 0.1);
    }
    const breathAmp = this.gain(0, out);
    const breath = this.filter('bandpass', frequency * 2, 1.4, breathAmp);
    breathAmp.gain.setValueAtTime(0.0001, t);
    breathAmp.gain.linearRampToValueAtTime(gain * 0.22, t + 0.03);
    breathAmp.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
    this.noiseSource(t, 0.2, breath);
  }

  /** 銅管：鋸齒波經過開合的濾波器，起音略帶滑音。 */
  brass(frequency, t, duration, { gain = 0.07, out }) {
    const end = t + duration;
    const amp = this.gain(0, out);
    const tone = this.filter('lowpass', frequency * 2, 1.1, amp);
    tone.frequency.setValueAtTime(frequency * 1.3, t);
    tone.frequency.linearRampToValueAtTime(Math.min(7000, frequency * 6), t + 0.07);
    tone.frequency.setTargetAtTime(Math.min(5000, frequency * 3.4), t + 0.08, 0.12);
    amp.gain.setValueAtTime(0.0001, t);
    amp.gain.linearRampToValueAtTime(gain, t + 0.035);
    amp.gain.setTargetAtTime(gain * 0.72, t + 0.05, 0.15);
    amp.gain.setValueAtTime(gain * 0.72, Math.max(t + 0.06, end - 0.06));
    amp.gain.linearRampToValueAtTime(0.0001, end + 0.08);
    [-6, 6].forEach((detune) => {
      const node = this.osc('sawtooth', frequency * 0.985, t, end + 0.12, tone, detune);
      node.frequency.linearRampToValueAtTime(frequency, t + 0.04);
    });
  }

  /** 弦樂：staccato 為短促的跳弓，否則為連奏長音。 */
  strings(frequency, t, duration, { gain = 0.03, staccato = true, out }) {
    const end = t + duration;
    const amp = this.gain(0, out);
    const tone = this.filter('lowpass', Math.min(5200, frequency * 4.5), 0.6, amp);
    amp.gain.setValueAtTime(0.0001, t);
    if (staccato) {
      amp.gain.exponentialRampToValueAtTime(gain, t + 0.008);
      amp.gain.exponentialRampToValueAtTime(0.0001, end);
    } else {
      amp.gain.linearRampToValueAtTime(gain, t + 0.14);
      amp.gain.setValueAtTime(gain, end - 0.05);
      amp.gain.linearRampToValueAtTime(0.0001, end + 0.25);
    }
    const stop = end + (staccato ? 0.02 : 0.3);
    this.osc('sawtooth', frequency, t, stop, tone, -9);
    this.osc('sawtooth', frequency, t, stop, tone, 9);
  }

  /** 低音：三角波＋正弦波，低通後有顆粒感的撥奏。 */
  bass(frequency, t, duration, { gain = 0.09, out }) {
    const amp = this.gain(0, out);
    const tone = this.filter('lowpass', 650, 0.9, amp);
    amp.gain.setValueAtTime(0.0001, t);
    amp.gain.exponentialRampToValueAtTime(gain, t + 0.006);
    amp.gain.exponentialRampToValueAtTime(gain * 0.45, t + Math.min(duration, 0.2));
    amp.gain.setValueAtTime(gain * 0.45, t + duration);
    amp.gain.exponentialRampToValueAtTime(0.0001, t + duration + 0.12);
    this.osc('triangle', frequency, t, t + duration + 0.15, tone);
    this.osc('sine', frequency, t, t + duration + 0.15, tone);
  }

  /** 太鼓：音高快速下滑的正弦波，加上一點擊皮的雜音。 */
  taiko(t, { gain = 0.4, pitch = 1, out }) {
    const amp = this.gain(0, out);
    amp.gain.setValueAtTime(0.0001, t);
    amp.gain.exponentialRampToValueAtTime(gain, t + 0.003);
    amp.gain.exponentialRampToValueAtTime(0.0001, t + 0.75);
    const body = this.osc('sine', 150 * pitch, t, t + 0.8, amp);
    body.frequency.exponentialRampToValueAtTime(46 * pitch, t + 0.2);
    const skinAmp = this.gain(0, out);
    skinAmp.gain.setValueAtTime(gain * 0.5, t);
    skinAmp.gain.exponentialRampToValueAtTime(0.0001, t + 0.07);
    const skin = this.filter('lowpass', 1300, 0.7, skinAmp);
    this.noiseSource(t, 0.08, skin);
  }

  /** 定音鼓：帶有固定音高的長餘韻。 */
  timpani(frequency, t, { gain = 0.22, out }) {
    const amp = this.gain(0, out);
    amp.gain.setValueAtTime(0.0001, t);
    amp.gain.exponentialRampToValueAtTime(gain, t + 0.004);
    amp.gain.exponentialRampToValueAtTime(0.0001, t + 1.4);
    const body = this.osc('sine', frequency * 1.03, t, t + 1.45, amp);
    body.frequency.exponentialRampToValueAtTime(frequency, t + 0.06);
    const overtone = this.gain(0.25, amp);
    this.osc('sine', frequency * 1.5, t, t + 0.5, overtone);
    const thumpAmp = this.gain(0, out);
    thumpAmp.gain.setValueAtTime(gain * 0.4, t);
    thumpAmp.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    this.noiseSource(t, 0.06, this.filter('lowpass', 500, 0.7, thumpAmp));
  }

  /** 小鼓（締太鼓／鼓緣）：短促明亮的打點。 */
  rim(t, { gain = 0.05, out }) {
    const amp = this.gain(0, out);
    amp.gain.setValueAtTime(gain, t);
    amp.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    this.noiseSource(t, 0.06, this.filter('bandpass', 3100, 1.6, amp));
    const ping = this.gain(0, out);
    ping.gain.setValueAtTime(gain * 0.45, t);
    ping.gain.exponentialRampToValueAtTime(0.0001, t + 0.035);
    this.osc('triangle', 820, t, t + 0.05, ping);
  }

  shaker(t, { gain = 0.02, out }) {
    const amp = this.gain(0, out);
    amp.gain.setValueAtTime(0.0001, t);
    amp.gain.exponentialRampToValueAtTime(gain, t + 0.01);
    amp.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
    this.noiseSource(t, 0.06, this.filter('highpass', 7000, 0.7, amp));
  }

  /** 銅鈸：swell 為由弱漸強（換段前的蓄勢）。 */
  cymbal(t, { gain = 0.06, duration = 2.2, swell = false, out }) {
    const amp = this.gain(0, out);
    if (swell) {
      amp.gain.setValueAtTime(0.0001, t);
      amp.gain.exponentialRampToValueAtTime(gain, t + duration);
      amp.gain.exponentialRampToValueAtTime(0.0001, t + duration + 0.08);
    } else {
      amp.gain.setValueAtTime(gain, t);
      amp.gain.exponentialRampToValueAtTime(0.0001, t + duration);
    }
    this.noiseSource(t, duration + 0.1, this.filter('highpass', 4200, 0.5, amp));
  }

  /** 鐘琴：正弦波加上不諧和泛音，清亮的點綴。 */
  bell(frequency, t, { gain = 0.03, out }) {
    [[1, 1, 1.8], [2.76, 0.32, 0.6], [5.4, 0.1, 0.25]].forEach(([ratio, level, decay]) => {
      const amp = this.gain(0, out);
      amp.gain.setValueAtTime(0.0001, t);
      amp.gain.exponentialRampToValueAtTime(gain * level, t + 0.004);
      amp.gain.exponentialRampToValueAtTime(0.0001, t + decay);
      this.osc('sine', frequency * ratio, t, t + decay + 0.05, amp);
    });
  }
}

/* ---------------------------------------------------------------
   樂曲資料：旋律以 [音名或 null（休止）, 拍數] 表示，每小節 4 拍
   --------------------------------------------------------------- */
const chord = (pad, bass, fifth = null) => Object.freeze({ pad: Object.freeze(pad), bass, fifth });
const bars = (list) => Object.freeze(list.map((bar) => Object.freeze(bar.map((note) => Object.freeze(note)))));

export const COMPOSITIONS = Object.freeze({
  // 標題「蒼林序曲」：D 小調，豎琴分解和弦與長笛
  title: Object.freeze({
    bpm: 74,
    chords: Object.freeze([
      chord(['D3', 'A3', 'C4', 'F4'], 'D2'),
      chord(['Bb2', 'F3', 'A3', 'D4'], 'Bb1'),
      chord(['A2', 'F3', 'A3', 'C4'], 'F2'),
      chord(['G2', 'E3', 'G3', 'C4'], 'C2'),
      chord(['D3', 'F3', 'A3', 'C4'], 'D2'),
      chord(['D3', 'F3', 'Bb3', 'D4'], 'Bb1'),
      chord(['D3', 'G3', 'Bb3', 'D4'], 'G1'),
      chord(['C#3', 'E3', 'A3', 'E4'], 'A1')
    ]),
    melody: bars([
      [['D5', 1.5], ['E5', 0.5], ['F5', 1], ['A5', 1]],
      [['G5', 2], ['F5', 1], ['D5', 1]],
      [['C5', 1.5], ['D5', 0.5], ['F5', 1], ['E5', 1]],
      [['E5', 3], [null, 1]],
      [['D5', 1.5], ['E5', 0.5], ['F5', 1], ['A5', 1]],
      [['Bb5', 2], ['A5', 1], ['G5', 1]],
      [['G5', 1], ['F5', 1], ['E5', 1], ['D5', 1]],
      [['C#5', 2], ['E5', 1.5], [null, 0.5]]
    ])
  }),
  // 狩獵「棘冠之戰」：D 小調，太鼓節奏、低音頑固音型與銅管主題
  hunt: Object.freeze({
    bpm: Object.freeze({ 1: 118, 2: 132, 3: 144 }),
    chords: Object.freeze([
      chord(['D3', 'A3', 'D4', 'F4'], 'D2', 'A2'),
      chord(['D3', 'A3', 'D4', 'F4'], 'D2', 'A2'),
      chord(['D3', 'F3', 'Bb3', 'D4'], 'Bb1', 'F2'),
      chord(['E3', 'G3', 'C4', 'E4'], 'C2', 'G2'),
      chord(['D3', 'A3', 'D4', 'F4'], 'D2', 'A2'),
      chord(['F3', 'A3', 'D4', 'F4'], 'D2', 'A2'),
      chord(['D3', 'F3', 'Bb3', 'D4'], 'Bb1', 'F2'),
      chord(['E3', 'A3', 'C#4', 'E4'], 'A1', 'E2')
    ]),
    melody: bars([
      [['D4', 1.5], ['D4', 0.5], ['A4', 2]],
      [['G4', 1], ['F4', 1], ['E4', 1], ['F4', 1]],
      [['D4', 1.5], ['D4', 0.5], ['Bb4', 2]],
      [['A4', 1], ['G4', 1], ['E4', 2]],
      [['D4', 1.5], ['D4', 0.5], ['A4', 2]],
      [['C5', 1], ['Bb4', 1], ['A4', 1], ['F4', 1]],
      [['G4', 1], ['Bb4', 1], ['D5', 2]],
      [['C#5', 2], ['A4', 2]]
    ]),
    counter: bars([
      [['A4', 4]],
      [['F4', 2], ['E4', 2]],
      [['F4', 4]],
      [['G4', 2], ['E4', 2]],
      [['A4', 4]],
      [['D5', 2], ['C5', 2]],
      [['Bb4', 4]],
      [['A4', 2], ['C#5', 2]]
    ])
  }),
  // 討伐成功的號角：D 大調
  victory: Object.freeze({
    bpm: 100,
    chords: Object.freeze([
      chord(['D3', 'A3', 'D4', 'F#4'], 'D2'),
      chord(['D3', 'G3', 'B3', 'D4'], 'G1'),
      chord(['C#3', 'E3', 'A3', 'E4'], 'A1'),
      chord(['D3', 'F#3', 'A3', 'D4'], 'D2')
    ]),
    melody: bars([
      [['D4', 1 / 3], ['F#4', 1 / 3], ['A4', 1 / 3], ['D5', 3]],
      [['B4', 1], ['A4', 1], ['G4', 1], ['F#4', 1]],
      [['E4', 1], ['F#4', 1], ['G4', 1], ['A4', 1]],
      [['D5', 4]]
    ])
  }),
  // 結算畫面「凱旋」：D 大調，序曲主題的明亮版本
  triumph: Object.freeze({
    bpm: 80,
    chords: Object.freeze([
      chord(['D3', 'A3', 'D4', 'F#4'], 'D2'),
      chord(['D3', 'G3', 'B3', 'D4'], 'G1'),
      chord(['D3', 'F#3', 'B3', 'D4'], 'B1'),
      chord(['C#3', 'E3', 'A3', 'E4'], 'A1'),
      chord(['D3', 'A3', 'D4', 'F#4'], 'D2'),
      chord(['D3', 'G3', 'B3', 'D4'], 'G1'),
      chord(['E3', 'G3', 'B3', 'E4'], 'E2'),
      chord(['C#3', 'E3', 'A3', 'E4'], 'A1')
    ]),
    melody: bars([
      [['A4', 1.5], ['B4', 0.5], ['D5', 1], ['F#5', 1]],
      [['E5', 2], ['D5', 1], ['B4', 1]],
      [['D5', 1.5], ['C#5', 0.5], ['B4', 1], ['F#4', 1]],
      [['A4', 3], [null, 1]],
      [['A4', 1.5], ['B4', 0.5], ['D5', 1], ['F#5', 1]],
      [['G5', 2], ['F#5', 1], ['E5', 1]],
      [['E5', 1], ['D5', 1], ['B4', 1], ['G4', 1]],
      [['A4', 2], ['C#5', 1], ['E5', 1]]
    ])
  }),
  // 任務失敗「殘照」：緩慢的 D 小調
  defeat: Object.freeze({
    bpm: 60,
    chords: Object.freeze([
      chord(['D3', 'F3', 'A3', 'D4'], 'D2'),
      chord(['D3', 'F3', 'Bb3', 'D4'], 'Bb1'),
      chord(['D3', 'G3', 'Bb3', 'D4'], 'G1'),
      chord(['C#3', 'E3', 'A3', 'E4'], 'A1')
    ]),
    melody: bars([
      [['A3', 2], ['F3', 2]],
      [['D3', 3], [null, 1]],
      [['Bb3', 2], ['G3', 2]],
      [['A3', 2], ['C#4', 1], [null, 1]]
    ])
  })
});

/* ---------------------------------------------------------------
   編曲：每首曲子一個 render 函式，排程一整個小節
   --------------------------------------------------------------- */
const ARPEGGIO_PATTERNS = Object.freeze([
  Object.freeze([0, 1, 2, 3, 4, 5, 6, 7]),
  Object.freeze([0, 1, 2, 3, 4, 3, 2, 1]),
  Object.freeze([0, 2, 1, 3, 2, 4, 3, 5]),
  Object.freeze([0, 1, 2, 1, 3, 2, 4, 3]),
  Object.freeze([7, 6, 5, 4, 3, 2, 1, 0])
]);

/** 和弦音往上排成 8 個音（兩個八度），給分解和弦使用。 */
function arpeggioTones(padNotes, octaveShift = 12) {
  const base = padNotes.map(noteToMidi).sort((a, b) => a - b).map((midi) => midi + octaveShift);
  return [...base, ...base.map((midi) => midi + 12)];
}

const pickFrom = (list, random) => list[Math.floor(random() * list.length)];

/** 依旋律資料排程一個小節的音符；play(frequency, start, duration) 由各樂器決定。 */
function playLine(line, t, beat, play, transpose = 0) {
  let offset = 0;
  line.forEach(([note, beats]) => {
    if (note) play(midiToFrequency(noteToMidi(note) + transpose), t + offset * beat, beats * beat);
    offset += beats;
  });
}

function renderTitle({ synth, out, bar, t, beat, random }) {
  const song = COMPOSITIONS.title;
  const index = bar % 8;
  const phrase = Math.floor(bar / 8) % 4;
  const harmony = song.chords[index];
  const barLength = beat * 4;
  synth.pad(harmony.pad, t, barLength, { gain: 0.032, cutoff: 1500, attack: 0.8, release: 1.6, out });
  synth.pad([harmony.bass, noteFrequency(harmony.bass) * 2], t, barLength, { gain: 0.03, cutoff: 500, attack: 0.4, release: 1.4, out });
  const tones = arpeggioTones(harmony.pad);
  const pattern = pickFrom(ARPEGGIO_PATTERNS, random);
  pattern.forEach((step, eighth) => {
    const accent = eighth % 4 === 0 ? 1 : 0.7;
    synth.harp(midiToFrequency(tones[step]), t + eighth * beat * 0.5, { gain: 0.04 * accent, decay: 1.8, out });
  });
  if (phrase === 0 || phrase === 2) {
    // 鐘琴隨機點綴和弦音
    for (let count = 0; count < 2; count++) {
      const slot = 1 + Math.floor(random() * 7);
      synth.bell(midiToFrequency(tones[4 + Math.floor(random() * 4)] + 12), t + slot * beat * 0.5, { gain: 0.022, out });
    }
  }
  if (phrase >= 1) {
    const transpose = phrase === 2 ? -12 : 0;
    playLine(song.melody[index], t, beat, (frequency, start, duration) => {
      synth.flute(frequency, start, duration * 0.96, { gain: phrase === 2 ? 0.075 : 0.062, out });
    }, transpose);
  }
  if (phrase === 3) {
    synth.taiko(t, { gain: 0.12, pitch: 0.8, out });
    synth.taiko(t + beat * 2, { gain: 0.07, pitch: 0.8, out });
  }
}

const BASS_OSTINATO = Object.freeze([
  Object.freeze([0, 0, 12, 0, 0, 12, 0, 7]),
  Object.freeze([0, 12, 0, 12, 0, 12, 7, 12]),
  Object.freeze([0, 0, 7, 0, 12, 0, 7, 0])
]);
const STRING_OSTINATO = Object.freeze([
  Object.freeze([0, 1, 2, 1, 0, 1, 2, 3]),
  Object.freeze([0, 2, 1, 2, 0, 2, 1, 3]),
  Object.freeze([2, 1, 0, 1, 2, 3, 2, 1])
]);

function renderHunt({ synth, out, bar, t, beat, intensity, random, firstBar }) {
  const song = COMPOSITIONS.hunt;
  const index = bar % 8;
  const phrase = Math.floor(bar / 8);
  const harmony = song.chords[index];
  const barLength = beat * 4;
  const root = noteToMidi(harmony.bass);
  const fifth = noteToMidi(harmony.fifth);
  const padTones = harmony.pad.map(noteToMidi).sort((a, b) => a - b);

  if (firstBar) {
    synth.cymbal(t, { gain: 0.07, duration: 2.4, out });
    synth.timpani(noteFrequency('D2'), t, { gain: 0.26, out });
  }

  synth.pad(harmony.pad, t, barLength, { gain: intensity >= 2 ? 0.026 : 0.03, cutoff: intensity >= 3 ? 1700 : 1150, attack: 0.25, release: 0.8, out });

  // 太鼓：低強度只在小節首拍，戰鬥中是完整節奏型，第 8 小節加花
  synth.taiko(t, { gain: intensity >= 2 ? 0.36 : 0.28, pitch: 1, out });
  if (intensity === 1) {
    synth.taiko(t + beat * 2, { gain: 0.14, pitch: 1.1, out });
  } else {
    const sixteenth = beat / 4;
    const pattern = index === 7
      ? [[3, 0.16], [8, 0.38], [10, 0.2], [12, 0.24], [13, 0.27], [14, 0.31], [15, 0.36]]
      : [[3, 0.16], [8, 0.36], [11, 0.15], [14, 0.2]];
    pattern.forEach(([step, gain]) => synth.taiko(t + step * sixteenth, { gain, pitch: step % 4 === 0 ? 1 : 1.18, out }));
    synth.rim(t + beat, { gain: 0.05, out });
    synth.rim(t + beat * 3, { gain: 0.05, out });
    if (intensity >= 3) {
      for (let step = 0; step < 16; step++) {
        synth.rim(t + step * sixteenth, { gain: step % 4 === 2 ? 0.035 : 0.015, out });
      }
    } else {
      for (let step = 0; step < 8; step++) synth.shaker(t + step * beat * 0.5, { gain: step % 2 ? 0.014 : 0.022, out });
    }
  }

  // 低音
  if (intensity === 1) {
    synth.bass(midiToFrequency(root), t, beat * 2, { gain: 0.08, out });
    synth.bass(midiToFrequency(root), t + beat * 2, beat * 1.5, { gain: 0.06, out });
  } else {
    const ostinato = BASS_OSTINATO[index === 7 ? 1 : (phrase % 3)];
    ostinato.forEach((step, eighth) => {
      const midi = step === 7 ? fifth : root + step;
      synth.bass(midiToFrequency(midi), t + eighth * beat * 0.5, beat * 0.38, { gain: 0.075, out });
    });
  }

  // 弦樂跳弓
  if (intensity === 1) {
    [0, 1, 2, 3].forEach((quarter) => {
      synth.strings(midiToFrequency(padTones[quarter % 2 === 0 ? 1 : 2] + 12), t + quarter * beat, beat * 0.45, { gain: 0.02, out });
    });
  } else {
    const pattern = pickFrom(STRING_OSTINATO, random);
    const division = intensity >= 3 ? 16 : 8;
    for (let step = 0; step < division; step++) {
      const tone = padTones[pattern[step % 8]] + 12;
      synth.strings(midiToFrequency(tone), t + step * (barLength / division), (barLength / division) * 0.7, {
        gain: step % (division / 4) === 0 ? 0.03 : 0.021,
        out
      });
    }
  }

  // 主旋律：戰鬥中 A 段是銅管主題、B 段是弦樂對位；狂暴時每段都吹奏銅管並加上低八度
  if (intensity >= 2) {
    const useBrass = intensity >= 3 || phrase % 2 === 0;
    if (useBrass) {
      playLine(song.melody[index], t, beat, (frequency, start, duration) => {
        synth.brass(frequency, start, duration * 0.92, { gain: 0.055, out });
        if (intensity >= 3) synth.brass(frequency / 2, start, duration * 0.92, { gain: 0.035, out });
      });
    } else {
      playLine(song.counter[index], t, beat, (frequency, start, duration) => {
        synth.strings(frequency, start, duration * 0.96, { gain: 0.03, staccato: false, out });
      });
    }
    if (index === 0) synth.cymbal(t, { gain: intensity >= 3 ? 0.06 : 0.035, duration: 1.8, out });
    if (index === 7) synth.cymbal(t + beat * 2, { gain: 0.04, duration: beat * 2, swell: true, out });
    if (intensity >= 3 && (index === 0 || index === 4)) synth.timpani(midiToFrequency(root + 12), t, { gain: 0.2, out });
  }
}

function renderVictory({ synth, out, bar, t, beat }) {
  const song = COMPOSITIONS.victory;
  const index = Math.min(bar, song.chords.length - 1);
  const harmony = song.chords[index];
  const barLength = beat * 4;
  synth.pad(harmony.pad, t, barLength, { gain: 0.03, cutoff: 2200, attack: 0.2, release: 1.6, out });
  synth.bass(noteFrequency(harmony.bass) * 2, t, barLength * 0.9, { gain: 0.07, out });
  playLine(song.melody[index], t, beat, (frequency, start, duration) => {
    synth.brass(frequency, start, duration * 0.95, { gain: 0.07, out });
    synth.brass(frequency / 2, start, duration * 0.95, { gain: 0.04, out });
  });
  const timpaniNote = noteFrequency(harmony.bass) * 2;
  if (bar === 0) {
    synth.cymbal(t, { gain: 0.08, duration: 2.6, out });
    for (let hit = 0; hit < 6; hit++) synth.timpani(timpaniNote, t + hit * beat * 0.16, { gain: 0.06 + hit * 0.03, out });
  } else {
    [0, 2].forEach((quarter) => synth.timpani(timpaniNote, t + quarter * beat, { gain: 0.18, out }));
  }
  if (bar === 3) {
    synth.cymbal(t, { gain: 0.07, duration: 3, out });
    arpeggioTones(harmony.pad).forEach((midi, step) => {
      synth.harp(midiToFrequency(midi), t + step * 0.06, { gain: 0.04, decay: 2.2, out });
    });
  }
}

function renderTriumph({ synth, out, bar, t, beat, random }) {
  const song = COMPOSITIONS.triumph;
  const index = bar % 8;
  const phrase = Math.floor(bar / 8) % 2;
  const harmony = song.chords[index];
  const barLength = beat * 4;
  synth.pad(harmony.pad, t, barLength, { gain: 0.028, cutoff: 1800, attack: 0.6, release: 1.6, out });
  synth.pad([harmony.bass, noteFrequency(harmony.bass) * 2], t, barLength, { gain: 0.026, cutoff: 520, attack: 0.3, release: 1.2, out });
  const tones = arpeggioTones(harmony.pad);
  pickFrom(ARPEGGIO_PATTERNS, random).forEach((step, eighth) => {
    synth.harp(midiToFrequency(tones[step]), t + eighth * beat * 0.5, { gain: eighth % 4 === 0 ? 0.042 : 0.03, decay: 1.8, out });
  });
  if (phrase === 0) {
    playLine(song.melody[index], t, beat, (frequency, start, duration) => {
      synth.flute(frequency, start, duration * 0.96, { gain: 0.06, out });
    });
  } else if (random() < 0.7) {
    synth.bell(midiToFrequency(tones[5] + 12), t + beat * (1 + Math.floor(random() * 3)), { gain: 0.022, out });
  }
}

function renderDefeat({ synth, out, bar, t, beat }) {
  const song = COMPOSITIONS.defeat;
  const index = bar % 4;
  const harmony = song.chords[index];
  const barLength = beat * 4;
  synth.pad(harmony.pad, t, barLength, { gain: 0.03, cutoff: 820, attack: 1.2, release: 2, out });
  synth.pad([harmony.bass], t, barLength, { gain: 0.035, cutoff: 360, attack: 0.6, release: 1.8, out });
  if (bar < 4 || bar % 8 >= 4) {
    playLine(song.melody[index], t, beat, (frequency, start, duration) => {
      synth.flute(frequency, start, duration * 0.95, { gain: 0.07, out });
    });
  }
  const tones = arpeggioTones(harmony.pad);
  [0, 2].forEach((half) => synth.harp(midiToFrequency(tones[half * 2]), t + half * beat * 2, { gain: 0.028, decay: 2.6, out }));
  if (bar === 0) synth.timpani(noteFrequency('D2'), t, { gain: 0.2, out });
}

/** length：播放幾個小節後接到 next（未設定時無限循環）。 */
export const THEMES = Object.freeze({
  title: Object.freeze({ render: renderTitle, bpm: COMPOSITIONS.title.bpm, fadeIn: 1.6 }),
  hunt: Object.freeze({ render: renderHunt, bpm: COMPOSITIONS.hunt.bpm, fadeIn: 0.25 }),
  victory: Object.freeze({ render: renderVictory, bpm: COMPOSITIONS.victory.bpm, fadeIn: 0.05, length: 4, next: 'triumph' }),
  triumph: Object.freeze({ render: renderTriumph, bpm: COMPOSITIONS.triumph.bpm, fadeIn: 0.6 }),
  defeat: Object.freeze({ render: renderDefeat, bpm: COMPOSITIONS.defeat.bpm, fadeIn: 0.8 })
});

const themeBpm = (theme, intensity) => (typeof theme.bpm === 'number' ? theme.bpm : theme.bpm[intensity] || theme.bpm[1]);

/* ---------------------------------------------------------------
   排程器
   --------------------------------------------------------------- */
const LOOKAHEAD = 0.35;
const TICK_MS = 60;

export class MusicDirector {
  constructor(audio) {
    this.audio = audio;
    this.synth = null;
    this.desired = null;
    this.theme = null;
    this.themeGain = null;
    this.bar = 0;
    this.nextBarTime = 0;
    this.intensity = 1;
    this.targetIntensity = 1;
    this.ducked = false;
    this.danger = false;
    this.timer = setInterval(() => this.tick(), TICK_MS);
  }

  /** 換曲；同一首曲子重複呼叫不會重新開始。 */
  play(name, { intensity } = {}) {
    if (Number.isFinite(intensity)) this.setIntensity(intensity);
    if (!THEMES[name] || this.desired === name) return;
    this.desired = name;
    this.tick();
  }

  stop() {
    this.desired = null;
    this.tick();
  }

  current() {
    return this.theme;
  }

  /** 戰鬥強度 1～3：1 警戒、2 交戰、3 狂暴。於下一小節生效。 */
  setIntensity(level) {
    this.targetIntensity = Math.max(1, Math.min(3, Math.round(level)));
  }

  /** 暫停或開啟選單時壓低音量並悶住高頻。 */
  setDucked(ducked) {
    if (this.ducked === ducked) return;
    this.ducked = ducked;
    this.applyFilter();
  }

  /** 瀕死時把配樂濾得更悶，讓心跳聲浮出來。 */
  setDanger(danger) {
    if (this.danger === danger) return;
    this.danger = danger;
    this.applyFilter();
  }

  applyFilter() {
    const { ctx, musicFilter, musicDuck } = this.audio;
    if (!ctx || !musicFilter || !musicDuck) return;
    const now = ctx.currentTime;
    const cutoff = this.ducked ? 1100 : (this.danger ? 2200 : 18000);
    musicFilter.frequency.setTargetAtTime(cutoff, now, 0.18);
    musicDuck.gain.setTargetAtTime(this.ducked ? 0.45 : 1, now, 0.2);
  }

  tick() {
    const { ctx, musicInput } = this.audio;
    if (!ctx || !musicInput || ctx.state !== 'running') return;
    if (!this.synth) {
      this.synth = new MusicSynth(ctx);
      this.applyFilter();
    }
    if (this.desired !== this.theme) this.switchTheme(this.desired);
    if (!this.theme) return;
    // 分頁被節流或主執行緒卡住時，跳過已經錯過的小節
    if (this.nextBarTime < ctx.currentTime - 0.05) this.nextBarTime = ctx.currentTime + 0.05;
    let guard = 0;
    while (this.theme && this.nextBarTime < ctx.currentTime + LOOKAHEAD && guard++ < 4) this.scheduleBar();
  }

  switchTheme(name) {
    const { ctx, musicInput } = this.audio;
    const now = ctx.currentTime;
    if (this.themeGain) {
      const old = this.themeGain;
      old.gain.cancelScheduledValues(now);
      old.gain.setValueAtTime(old.gain.value, now);
      old.gain.setTargetAtTime(0.0001, now, 0.35);
      setTimeout(() => old.disconnect(), 4000);
    }
    this.theme = name || null;
    this.themeGain = null;
    if (!this.theme) return;
    const theme = THEMES[this.theme];
    this.themeGain = ctx.createGain();
    this.themeGain.gain.setValueAtTime(0.0001, now);
    this.themeGain.gain.linearRampToValueAtTime(1, now + theme.fadeIn);
    this.themeGain.connect(musicInput);
    this.bar = 0;
    this.nextBarTime = now + 0.06;
  }

  scheduleBar() {
    const theme = THEMES[this.theme];
    this.intensity = this.targetIntensity;
    const beat = 60 / themeBpm(theme, this.intensity);
    theme.render({
      synth: this.synth,
      out: this.themeGain,
      bar: this.bar,
      t: this.nextBarTime,
      beat,
      intensity: this.intensity,
      random: Math.random,
      firstBar: this.bar === 0
    });
    this.nextBarTime += beat * 4;
    this.bar += 1;
    if (theme.length && this.bar >= theme.length) {
      // 接續曲（例如凱旋號角 → 結算曲）：沿用同一條音量線，無縫接上
      this.theme = theme.next;
      this.desired = theme.next;
      this.bar = 0;
    }
  }
}

/** 在 OfflineAudioContext 中渲染一段樂曲（用於檢查音量與試聽）。 */
export async function renderThemeOffline(OfflineContext, name, { bars: barCount = 8, intensity = 2, sampleRate = 44100 } = {}) {
  const theme = THEMES[name];
  const beat = 60 / themeBpm(theme, intensity);
  const ctx = new OfflineContext(2, Math.ceil((barCount * beat * 4 + 3) * sampleRate), sampleRate);
  const synth = new MusicSynth(ctx);
  const out = ctx.createGain();
  out.connect(ctx.destination);
  let time = 0.05;
  for (let bar = 0; bar < barCount; bar++) {
    const current = theme.length && bar >= theme.length ? THEMES[theme.next] : theme;
    const localBar = theme.length && bar >= theme.length ? bar - theme.length : bar;
    const localBeat = 60 / themeBpm(current, intensity);
    current.render({ synth, out, bar: localBar, t: time, beat: localBeat, intensity, random: Math.random, firstBar: bar === 0 });
    time += localBeat * 4;
  }
  return ctx.startRendering();
}
