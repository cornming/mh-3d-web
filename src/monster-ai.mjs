import { pickWeighted } from './random.mjs';

/* ==============================================================
   魔物出招選擇：依距離與狂暴狀態給每種攻擊權重，再隨機抽選。
   最近用過的招式會降低權重，避免同一招連續出現太多次。
   ============================================================== */

export const MONSTER_ATTACKS = Object.freeze(['spin', 'charge', 'leap', 'volley']);

/** 判定距離（公尺）。 */
export const ATTACK_RANGES = Object.freeze({
  spinReach: 8.2,
  leapRadius: 6.2
});

/** 列出目前距離下能用的攻擊與權重。 */
export function attackWeights({ distance, enraged = false }) {
  const weights = [];
  if (distance < 8) weights.push(['spin', distance < 6 ? 6 : 4]);
  if (distance >= 7) weights.push(['charge', distance > 13 ? 4.5 : 2.6]);
  if (distance >= 5.5 && distance <= 24) weights.push(['leap', distance > 9 ? 2.6 : 1.2]);
  if (distance < 5.5) weights.push(['leap', 0.7]);
  if (distance >= 9) weights.push(['volley', distance > 14 ? 3 : 2]);
  if (enraged) {
    return weights.map(([attack, weight]) => [attack, attack === 'leap' || attack === 'volley' ? weight * 1.35 : weight]);
  }
  return weights;
}

/** 依距離、狂暴與最近的出招紀錄（新到舊）挑出下一招。 */
export function chooseMonsterAttack({ distance, enraged = false, recent = [], random = Math.random }) {
  const weights = attackWeights({ distance, enraged }).map(([attack, weight]) => {
    let adjusted = weight;
    if (recent[0] === attack) adjusted *= 0.35;
    if (recent[0] === attack && recent[1] === attack) adjusted *= 0.2;
    return [attack, adjusted];
  });
  return pickWeighted(weights, random) || (distance < 8 ? 'spin' : 'charge');
}
