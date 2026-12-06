import { pickWeighted } from './random.mjs';

/* ==============================================================
   連技系統：記錄獵人最近的動作（斬擊、重斬、翻滾、精準迴避），
   依「輸入順序」觸發武器專屬連技與每場隨機決定的秘傳奧義。
   這裡只有純資料與比對邏輯，不依賴 Three.js，可直接在 Node 測試。
   ============================================================== */

/** 動作符號：L 斬擊、H 重斬（放開蓄力）、D 翻滾、P 精準迴避（自動記錄）。 */
export const TOKENS = Object.freeze({ LIGHT: 'L', HEAVY: 'H', DODGE: 'D', PERFECT: 'P' });

/** 上一個動作結束後，下一個動作要在這段時間內開始才算接續（秒）。 */
export const CHAIN_WINDOW = 0.6;

/** 歷史紀錄最多保留的動作數。 */
export const HISTORY_LIMIT = 8;

export const TOKEN_KEYS = Object.freeze({
  L: Object.freeze({ key: 'J', label: '斬擊', touch: 'slash' }),
  H: Object.freeze({ key: 'K', label: '重斬', touch: 'charge' }),
  D: Object.freeze({ key: 'Space', label: '翻滾', touch: 'dodge' }),
  P: Object.freeze({ key: '閃', label: '精準迴避', touch: 'dodge' })
});

/**
 * 連技招式本體。hits 是招式進度（0～1）上的判定時間點；around 表示以獵人為圓心的全周判定。
 * damage 為每一段的基礎傷害範圍，stagger 為額外累積的失衡值。
 */
export const TECHNIQUES = Object.freeze({
  whirl: Object.freeze({
    label: '迴旋斬', anim: 'spin', duration: 0.62, hits: Object.freeze([0.42]),
    radius: 4.1, offset: 0, around: true, damage: Object.freeze([46, 60]), lunge: 0.8,
    staminaCost: 16, color: 0xffd27a, sfx: 'whirl'
  }),
  dash: Object.freeze({
    label: '迴避突刺', anim: 'thrust', duration: 0.4, hits: Object.freeze([0.5]),
    radius: 2.0, offset: 2.0, damage: Object.freeze([30, 40]), lunge: 5.4,
    staminaCost: 10, color: 0x9fe6ff, sfx: 'thrust'
  }),
  dance: Object.freeze({
    label: '鬼人亂舞', anim: 'flurry', duration: 1.2, hits: Object.freeze([0.12, 0.25, 0.38, 0.51, 0.64, 0.8]),
    radius: 2.7, offset: 1.3, damage: Object.freeze([17, 23]), lunge: 1.4,
    staminaCost: 24, color: 0xff7a7a, sfx: 'flurry'
  }),
  counterFlurry: Object.freeze({
    label: '疾風反擊', anim: 'flurry', duration: 0.56, hits: Object.freeze([0.22, 0.46, 0.7]),
    radius: 2.3, offset: 1.8, damage: Object.freeze([26, 34]), lunge: 2.6,
    staminaCost: 0, color: 0x8ff5d2, sfx: 'flurry'
  })
});

/** 重斬的強化版本：不換招式，只改變蓄力與威力。 */
export const HEAVY_VARIANTS = Object.freeze({
  power: Object.freeze({ label: '強蓄斬', chargeBonus: 1, damage: 1.2, color: 0xffa94d }),
  counter: Object.freeze({ label: '會心反擊', chargeBonus: 0, damage: 1.3, color: 0x7fd8ff, startFullCharge: true })
});

/** 各武器固定的連技路線。sequence 的最後一個符號就是「觸發這招的那個輸入」。 */
export const WEAPON_ROUTES = Object.freeze({
  greatsword: Object.freeze([
    Object.freeze({ id: 'gs-whirl', name: '迴旋斬', sequence: Object.freeze(['D', 'L']), technique: 'whirl', description: '翻滾後立刻斬擊，以大劍橫掃身邊一圈。' }),
    Object.freeze({ id: 'gs-power', name: '強蓄斬', sequence: Object.freeze(['L', 'L', 'H']), heavy: 'power', description: '兩段斬擊後接蓄力重斬，蓄力多一段、威力提升。' }),
    Object.freeze({ id: 'gs-counter', name: '會心反擊', sequence: Object.freeze(['P', 'H']), heavy: 'counter', description: '精準迴避後按住重斬，直接進入第三段蓄力。' })
  ]),
  dualblades: Object.freeze([
    Object.freeze({ id: 'db-dash', name: '迴避突刺', sequence: Object.freeze(['D', 'L']), technique: 'dash', description: '翻滾後向前突刺，一口氣拉近距離。' }),
    Object.freeze({ id: 'db-dance', name: '鬼人亂舞', sequence: Object.freeze(['L', 'L', 'H']), technique: 'dance', description: '兩段斬擊後放開重斬，化為六連斬的亂舞。' }),
    Object.freeze({ id: 'db-counter', name: '疾風反擊', sequence: Object.freeze(['P', 'L']), technique: 'counterFlurry', description: '精準迴避後立刻斬擊，回身三連斬且不耗耐力。' })
  ])
});

/** 秘傳奧義：每場狩獵隨機抽一招，並隨機決定它的輸入順序。 */
export const SECRET_TECHNIQUES = Object.freeze([
  Object.freeze({
    id: 'thunder', name: '天雷斬', description: '劈下一道雷光，大範圍重擊並大幅累積失衡。',
    anim: 'overhead', duration: 0.92, hits: Object.freeze([0.55]), radius: 5.2, offset: 2.4,
    damage: Object.freeze([118, 148]), stagger: 170, lunge: 1.4, color: 0xffe066, effect: 'pillar', cooldown: 24
  }),
  Object.freeze({
    id: 'gale', name: '疾風連刃', description: '化身疾風向前穿刺，瞬間斬出七道刀光。',
    anim: 'flurry', duration: 1.0, hits: Object.freeze([0.1, 0.22, 0.34, 0.46, 0.58, 0.7, 0.82]), radius: 2.8, offset: 1.6,
    damage: Object.freeze([18, 25]), lunge: 4.2, color: 0x9ff3ff, effect: 'gust', cooldown: 20
  }),
  Object.freeze({
    id: 'crescent', name: '月輪斬', description: '劃出巨大的月輪橫掃一圈，命中後進入會心狀態。',
    anim: 'spin', duration: 0.82, hits: Object.freeze([0.5]), radius: 5.8, offset: 0, around: true,
    damage: Object.freeze([72, 92]), grantsFocus: true, lunge: 0.4, color: 0xc7b8ff, effect: 'ring', cooldown: 20
  }),
  Object.freeze({
    id: 'sunder', name: '破甲擊', description: '瞄準甲殼縫隙的重擊，對頭角與尾部的破壞值大幅提升。',
    anim: 'overhead', duration: 0.86, hits: Object.freeze([0.52]), radius: 2.9, offset: 2.6,
    damage: Object.freeze([92, 112]), partMultiplier: 2.6, lunge: 1.8, color: 0xff9a5a, effect: 'ring', cooldown: 18
  }),
  Object.freeze({
    id: 'renew', name: '回生斬', description: '汲取魔物生命力的一斬，命中時回復體力。',
    anim: 'overhead', duration: 0.72, hits: Object.freeze([0.46]), radius: 3.1, offset: 2.4,
    damage: Object.freeze([62, 76]), heal: 20, lunge: 1.2, color: 0x8cff9a, effect: 'ring', cooldown: 22
  })
]);

export const SECRET_STAMINA_COST = 20;

export function getSecretTechnique(id) {
  return SECRET_TECHNIQUES.find((technique) => technique.id === id) || null;
}

const sameSequence = (a, b) => a.length === b.length && a.every((token, index) => token === b[index]);
const ALL_ROUTE_SEQUENCES = Object.values(WEAPON_ROUTES).flat().map((route) => route.sequence);
// 不含精準迴避的連技：輸入秘傳奧義途中一定會照順序按到，必須避開
const PLAIN_ROUTE_SEQUENCES = ALL_ROUTE_SEQUENCES.filter((sequence) => !sequence.includes('P'));

const endsWith = (sequence, tail) => tail.length <= sequence.length
  && tail.every((token, index) => sequence[sequence.length - tail.length + index] === token);

/**
 * 秘傳奧義的輸入是否合理：3～4 個動作、以斬擊或重斬收尾、不能全是斬擊、不能和武器連技重複，
 * 而且輸入到一半時不能先湊出任何武器連技（例如「翻滾→斬擊」），否則連技會先發動、打斷輸入。
 */
export function isValidSecretSequence(sequence) {
  if (!Array.isArray(sequence) || sequence.length < 3 || sequence.length > 4) return false;
  if (!sequence.every((token) => token === 'L' || token === 'H' || token === 'D')) return false;
  const last = sequence[sequence.length - 1];
  if (last !== 'L' && last !== 'H') return false;
  if (!sequence.some((token) => token !== 'L')) return false;
  if (sequence.filter((token) => token === 'H').length > 2) return false;
  if (sequence.filter((token) => token === 'D').length > 2) return false;
  // 不能有連續兩次翻滾（太難輸入也不像招式）
  if (sequence.some((token, index) => token === 'D' && sequence[index + 1] === 'D')) return false;
  for (let end = 2; end < sequence.length; end++) {
    const prefix = sequence.slice(0, end);
    if (PLAIN_ROUTE_SEQUENCES.some((route) => endsWith(prefix, route))) return false;
  }
  return !ALL_ROUTE_SEQUENCES.some((route) => sameSequence(route, sequence));
}

/** 隨機產生一組秘傳奧義（招式＋輸入順序）。 */
export function generateSecret(random = Math.random) {
  const technique = SECRET_TECHNIQUES[Math.floor(random() * SECRET_TECHNIQUES.length)];
  const length = random() < 0.55 ? 3 : 4;
  for (let attempt = 0; attempt < 200; attempt++) {
    const sequence = [];
    for (let index = 0; index < length; index++) {
      const isLast = index === length - 1;
      sequence.push(pickWeighted(isLast ? [['L', 3], ['H', 2]] : [['L', 4], ['D', 2.2], ['H', 1.6]], random));
    }
    if (isValidSecretSequence(sequence)) return { id: technique.id, sequence };
  }
  return { id: technique.id, sequence: length === 3 ? ['D', 'H', 'L'] : ['L', 'D', 'H', 'L'] };
}

/**
 * 取出「仍然接得上」的最近動作：從最新往回看，兩個動作的間隔超過 window 就斷開。
 * ignorePerfect 為 true 時忽略精準迴避符號（它只是翻滾途中的事件）。
 */
export function liveChain(history, now, { window = CHAIN_WINDOW, ignorePerfect = true } = {}) {
  const entries = ignorePerfect ? history.filter((entry) => entry.token !== 'P') : history.slice();
  const chain = [];
  let nextStart = now;
  for (let index = entries.length - 1; index >= 0; index--) {
    const entry = entries[index];
    if (nextStart - entry.end > window) break;
    chain.unshift(entry);
    nextStart = entry.start;
  }
  return chain;
}

/** 若在 now 輸入 token，history 的尾端是否剛好完成 sequence。 */
export function completesSequence(history, token, now, sequence, window = CHAIN_WINDOW) {
  if (sequence[sequence.length - 1] !== token) return false;
  const needed = sequence.length - 1;
  if (needed === 0) return true;
  const chain = liveChain(history, now, { window, ignorePerfect: !sequence.includes('P') });
  if (chain.length < needed) return false;
  const tail = chain.slice(chain.length - needed);
  return tail.every((entry, index) => entry.token === sequence[index]);
}

/**
 * 決定這個輸入要觸發哪一招：秘傳奧義（冷卻完畢時）優先，其次是較長的武器連技。
 * 回傳 { kind: 'secret' | 'route', ... } 或 null。
 */
export function matchCombo({ history, token, now, weapon, secret = null, secretReady = true, window = CHAIN_WINDOW }) {
  if (secret && secretReady) {
    if (completesSequence(history, token, now, secret.sequence, window)) return { kind: 'secret', secret };
    // 正照著秘傳奧義的順序輸入時，不讓精準迴避的反擊連技插隊
    if (continuesSequence(history, token, now, secret.sequence, window)) return null;
  }
  // 較長的路線優先；同長度時，需要精準迴避的路線條件較嚴格，也優先比對
  const specificity = (route) => route.sequence.length * 2 + (route.sequence.includes('P') ? 1 : 0);
  const routes = (WEAPON_ROUTES[weapon] || []).slice().sort((a, b) => specificity(b) - specificity(a));
  for (const route of routes) {
    if (completesSequence(history, token, now, route.sequence, window)) return { kind: 'route', route };
  }
  return null;
}

/** 秘傳奧義目前輸入到第幾個動作（用於 HUD 的進度提示）。 */
/** 這次輸入是否讓進行中的輸入（至少已對一步）繼續吻合 sequence 的開頭，但還沒完成。 */
export function continuesSequence(history, token, now, sequence, window = CHAIN_WINDOW) {
  if (!sequence || sequence.length < 3) return false;
  const chain = liveChain(history, now, { window });
  for (let length = Math.min(chain.length, sequence.length - 2); length > 0; length--) {
    const tail = chain.slice(chain.length - length);
    if (sequence[length] === token && tail.every((entry, index) => entry.token === sequence[index])) return true;
  }
  return false;
}

export function secretProgress(history, sequence, now, window = CHAIN_WINDOW) {
  if (!sequence || sequence.length === 0) return 0;
  const chain = liveChain(history, now, { window });
  for (let length = Math.min(chain.length, sequence.length - 1); length > 0; length--) {
    const tail = chain.slice(chain.length - length);
    if (tail.every((entry, index) => entry.token === sequence[index])) return length;
  }
  return 0;
}

/** 新增一筆動作紀錄並維持長度上限（直接修改並回傳同一個陣列）。 */
export function pushToken(history, entry, limit = HISTORY_LIMIT) {
  history.push(entry);
  while (history.length > limit) history.shift();
  return history;
}
