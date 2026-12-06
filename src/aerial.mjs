/* ==============================================================
   空中動作與連擊數的純規則：跳躍數值、高度判定、連擊計時。
   不依賴 Three.js，可直接在 Node 測試。
   ============================================================== */

/** 跳躍與空中攻擊的數值（公尺、秒）。 */
export const JUMP = Object.freeze({
  gravity: 30,
  velocity: 12.5,
  doubleVelocity: 11.5,
  // 二段跳起跳瞬間的無敵時間
  doubleInvincible: 0.28,
  cost: 6,
  doubleCost: 8,
  plungeCost: 10,
  // 起跳後這段時間內越過貼地攻擊，算作精準迴避
  perfectWindow: 0.35,
  // 空中水平移動速度相對於地面的比例
  airControl: 0.85,
  hunterHeight: 1.9,
  // 地面斬擊打得到的最高點；空中斬擊判定往下、往上延伸的距離
  groundStrikeTop: 3.6,
  airStrikeBelow: 0.8,
  airStrikeAbove: 3.4,
  plungeRadius: 3.2,
  plungeFallSpeed: 34,
  // 一次滯空最多幾段空中斬（二段跳會重新計算）
  maxAirSlashes: 3
});

/** 空中三段斬：每段的長度、傷害倍率、讓身體稍微浮起的速度與判定半徑倍率。 */
export const AIR_SLASHES = Object.freeze([
  Object.freeze({ duration: 0.3, damage: 1.0, lift: 3.4, radius: 1.1 }),
  Object.freeze({ duration: 0.3, damage: 1.1, lift: 3.0, radius: 1.1 }),
  Object.freeze({ duration: 0.42, damage: 1.3, lift: 2.4, radius: 1.35, spin: true })
]);

/** 以初速與重力算出跳躍的最高點。 */
export const jumpApex = (velocity = JUMP.velocity, gravity = JUMP.gravity) => (velocity * velocity) / (2 * gravity);

/** 兩段高度範圍是否重疊（含端點）。 */
export const spansOverlap = (aBottom, aTop, bBottom, bTop) => aBottom <= bTop && bBottom <= aTop;

/**
 * 魔物攻擊碰到獵人時的結果：
 *   'evaded'  獵人在攻擊的高度上方（跳過貼地攻擊）
 *   'perfect' 精準迴避（翻滾或二段跳的無敵時間內，或起跳後不久就越過攻擊）
 *   'ignored' 受擊後的無敵時間內，沒有效果
 *   'hit'     命中
 */
export function resolveAttackContact({
  altitude = 0,
  reach = Infinity,
  invincible = 0,
  evading = false,
  sinceJump = Infinity
} = {}) {
  if (altitude > reach) return sinceJump <= JUMP.perfectWindow ? 'perfect' : 'evaded';
  if (invincible > 0) return evading ? 'perfect' : 'ignored';
  return 'hit';
}

/** 連擊數：停手超過這麼久（秒）就中斷。 */
export const CHAIN_TIMEOUT = 2.6;

/** 每 10 連擊一個段位，最高第 3 段。 */
export const chainTier = (count) => Math.max(0, Math.min(3, Math.floor(count / 10)));

/** 命中一次之後的連擊狀態；milestone 表示剛好跨過 10 的倍數。 */
export function addChainHit(chain) {
  const count = chain.count + 1;
  return {
    count,
    timer: CHAIN_TIMEOUT,
    best: Math.max(chain.best, count),
    milestone: count >= 10 && count % 10 === 0
  };
}

/** 經過 dt 秒後的連擊狀態（時間到就歸零）。 */
export function tickChain(chain, dt) {
  if (chain.count === 0) return chain;
  const timer = chain.timer - dt;
  return timer > 0 ? { ...chain, timer, milestone: false } : { ...chain, count: 0, timer: 0, milestone: false };
}
