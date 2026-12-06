import { pickWeighted } from './random.mjs';

/* ==============================================================
   魔物出招選擇：依魔物種類、距離、狂暴狀態（以及飛龍是否在空中）
   給每種攻擊權重，再隨機抽選。最近用過的招式會降低權重，避免同一招連續出現太多次。
   ============================================================== */

/** 各種魔物會用的攻擊。 */
export const MONSTER_ATTACKS = Object.freeze({
  thornback: Object.freeze(['spin', 'charge', 'leap', 'volley']),
  wyvern: Object.freeze(['bite', 'spin', 'takeoff', 'dive', 'gust', 'orb', 'land']),
  burrower: Object.freeze(['drill', 'spin', 'roll', 'rocks', 'burrow'])
});

/** 判定距離（公尺）。 */
export const ATTACK_RANGES = Object.freeze({
  spinReach: 8.2,
  leapRadius: 6.2,
  gustRadius: 7.5,
  eruptRadius: 4.6
});

const boostWhenEnraged = (weights, boosted, factor) => weights.map(([attack, weight]) => [
  attack,
  boosted.includes(attack) ? weight * factor : weight
]);

/** 棘冠甲獸：衝撞、甩尾、飛撲與背棘齊射。 */
function thornbackWeights({ distance, enraged }) {
  const weights = [];
  if (distance < 8) weights.push(['spin', distance < 6 ? 6 : 4]);
  if (distance >= 7) weights.push(['charge', distance > 13 ? 4.5 : 2.6]);
  if (distance >= 5.5 && distance <= 24) weights.push(['leap', distance > 9 ? 2.6 : 1.2]);
  if (distance < 5.5) weights.push(['leap', 0.7]);
  if (distance >= 9) weights.push(['volley', distance > 14 ? 3 : 2]);
  return enraged ? boostWhenEnraged(weights, ['leap', 'volley'], 1.35) : weights;
}

/**
 * 嵐翼龍：地面上撕咬、甩尾或起飛；空中俯衝、風壓、風彈，飛得夠久就降落。
 * groundTime／airTime 為這次落地或升空後經過的秒數。
 */
function wyvernWeights({ distance, enraged, airborne, airTime = 0, groundTime = 0, airLimit = 13 }) {
  const weights = [];
  if (airborne) {
    if (airTime >= airLimit) return [['land', 1]];
    weights.push(['dive', distance > 7 ? 4 : 2]);
    weights.push(['orb', distance > 9 ? 3.4 : 1.6]);
    if (distance < 11) weights.push(['gust', distance < 7 ? 4 : 2.4]);
    if (airTime > airLimit * 0.6) weights.push(['land', 1.2]);
    return enraged ? boostWhenEnraged(weights, ['dive', 'orb'], 1.3) : weights;
  }
  if (distance < 7) weights.push(['bite', 5]);
  if (distance < 7.8) weights.push(['spin', distance < 5.5 ? 4 : 2.5]);
  // 在地面待得越久、或獵人離得越遠，越容易起飛
  weights.push(['takeoff', 0.8 + Math.min(4, groundTime * 0.35) + (distance > 10 ? 2.5 : 0)]);
  return enraged ? boostWhenEnraged(weights, ['takeoff'], 1.4) : weights;
}

/** 岩鑽甲龍：岩鑽突刺、尾錘甩擊、滾動衝撞、岩刺與鑽地突襲。 */
function burrowerWeights({ distance, enraged }) {
  const weights = [];
  if (distance < 7) weights.push(['drill', distance < 5 ? 5 : 3]);
  if (distance < 7.4) weights.push(['spin', distance < 5.5 ? 4 : 2.5]);
  if (distance >= 7) weights.push(['roll', distance > 13 ? 4 : 2.6]);
  if (distance >= 5.5) weights.push(['rocks', distance > 10 ? 3.2 : 2]);
  weights.push(['burrow', distance > 12 ? 3.2 : 1.4]);
  return enraged ? boostWhenEnraged(weights, ['burrow', 'rocks'], 1.35) : weights;
}

const SPECIES_WEIGHTS = Object.freeze({
  thornback: thornbackWeights,
  wyvern: wyvernWeights,
  burrower: burrowerWeights
});

/** 列出目前距離下能用的攻擊與權重。 */
export function attackWeights({ species = 'thornback', ...options }) {
  const weightsFor = SPECIES_WEIGHTS[species] || thornbackWeights;
  return weightsFor({ enraged: false, ...options });
}

const FALLBACK_ATTACK = Object.freeze({
  thornback: (distance) => (distance < 8 ? 'spin' : 'charge'),
  wyvern: (distance, airborne) => (airborne ? 'dive' : (distance < 7 ? 'bite' : 'takeoff')),
  burrower: (distance) => (distance < 7 ? 'drill' : 'roll')
});

/** 依魔物種類、距離、狂暴與最近的出招紀錄（新到舊）挑出下一招。 */
export function chooseMonsterAttack({ species = 'thornback', distance, recent = [], random = Math.random, ...options }) {
  const weights = attackWeights({ species, distance, ...options }).map(([attack, weight]) => {
    let adjusted = weight;
    if (recent[0] === attack) adjusted *= 0.35;
    if (recent[0] === attack && recent[1] === attack) adjusted *= 0.2;
    return [attack, adjusted];
  });
  const fallback = FALLBACK_ATTACK[species] || FALLBACK_ATTACK.thornback;
  return pickWeighted(weights, random) || fallback(distance, Boolean(options.airborne));
}
