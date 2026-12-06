/* ==============================================================
   可重現的亂數工具：狩獵變異以種子產生，存檔後讀取能得到同一組結果。
   ============================================================== */

/** 以 32 位元整數種子建立 0（含）～1（不含）之間的亂數產生器（mulberry32）。 */
export function createRng(seed) {
  let state = (Number.isFinite(seed) ? Math.floor(seed) : 0) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 產生新的狩獵種子（1 ～ 2^31-1）。 */
export function randomSeed(random = Math.random) {
  return 1 + Math.floor(random() * 2147483646);
}

/** 依權重挑選一個項目；items 為 [值, 權重] 陣列，權重總和為 0 時回傳 null。 */
export function pickWeighted(items, random = Math.random) {
  const total = items.reduce((sum, [, weight]) => sum + Math.max(0, weight), 0);
  if (total <= 0) return null;
  let roll = random() * total;
  for (const [value, weight] of items) {
    roll -= Math.max(0, weight);
    if (roll < 0) return value;
  }
  return items[items.length - 1][0];
}

/** 從陣列中不重複地抽出 count 個項目（不改動原陣列）。 */
export function sampleDistinct(list, count, random = Math.random) {
  const pool = list.slice();
  for (let index = pool.length - 1; index > 0; index--) {
    const swap = Math.floor(random() * (index + 1));
    [pool[index], pool[swap]] = [pool[swap], pool[index]];
  }
  return pool.slice(0, Math.max(0, Math.min(count, pool.length)));
}
