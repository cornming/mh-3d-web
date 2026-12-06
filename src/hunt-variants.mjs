import { generateSecret, getSecretTechnique, isValidSecretSequence } from './combat-moves.mjs';
import { DEFAULT_SPECIES, getSpecies, isSpeciesId } from './monster-species.mjs';
import { createRng, randomSeed, sampleDistinct } from './random.mjs';

/* ==============================================================
   狩獵變異：每次接下任務都會隨機決定天候、魔物個體、秘傳奧義，
   並抽出三個護石讓獵人挑一個帶出門。全部由一個種子決定，存檔可重現。
   討伐目標（魔物種類）由獵人在任務看板上選擇，不受種子影響。
   ============================================================== */

/** 棘冠甲獸（標準個體）的體力；其他魔物種類各自的體力見 monster-species.mjs。 */
export const BASE_MONSTER_HP = getSpecies(DEFAULT_SPECIES).hp;

export const WEATHERS = Object.freeze([
  Object.freeze({ id: 'clear', label: '晴朗', description: '視野良好，陽光穿過樹梢。' }),
  Object.freeze({ id: 'mist', label: '晨霧', description: '濃霧籠罩，遠處的身影難以看清。' }),
  Object.freeze({ id: 'dusk', label: '黃昏', description: '夕陽低垂，林間染上暮色。' })
]);

/**
 * 魔物個體的倍率：hp 體力、speed 移動、damage 攻擊力、telegraph 出招前搖時間、
 * scale 體型、bodyDamage／headDamage 受到的肉質倍率、partHp 部位耐久、
 * enrage 兩次咆哮的體力門檻、enrageDuration 狂暴秒數。
 */
export const MONSTER_VARIANTS = Object.freeze([
  Object.freeze({
    id: 'standard', label: '標準個體', description: '常見的成體，攻守均衡。',
    hp: 1, speed: 1, damage: 1, telegraph: 1, scale: 1, bodyDamage: 1, headDamage: 1, partHp: 1,
    enrage: Object.freeze([0.65, 0.28]), enrageDuration: 18
  }),
  Object.freeze({
    id: 'giant', label: '巨大個體', description: '體型與體力都超乎尋常，動作稍慢但一擊更重。',
    hp: 1.22, speed: 0.9, damage: 1.15, telegraph: 1.08, scale: 1.16, bodyDamage: 1, headDamage: 1, partHp: 1.15,
    enrage: Object.freeze([0.65, 0.28]), enrageDuration: 18
  }),
  Object.freeze({
    id: 'swift', label: '迅捷個體', description: '身形精瘦，出招前搖短、追擊迅速。',
    hp: 0.9, speed: 1.24, damage: 0.95, telegraph: 0.8, scale: 0.94, bodyDamage: 1, headDamage: 1, partHp: 0.9,
    enrage: Object.freeze([0.65, 0.28]), enrageDuration: 16
  }),
  Object.freeze({
    id: 'wrathful', label: '易怒個體', description: '稍受刺激就會咆哮，狂暴時間更長。',
    hp: 1, speed: 1.05, damage: 1.05, telegraph: 0.95, scale: 1, bodyDamage: 1, headDamage: 1, partHp: 1,
    enrage: Object.freeze([0.82, 0.45]), enrageDuration: 24
  }),
  Object.freeze({
    id: 'armored', label: '堅甲個體', description: '甲殼格外堅硬，攻擊頭部才是上策。',
    hp: 1.05, speed: 1, damage: 1, telegraph: 1, scale: 1.04, bodyDamage: 0.78, headDamage: 1.18, partHp: 1.3,
    enrage: Object.freeze([0.65, 0.28]), enrageDuration: 18
  })
]);

/** 護石：出發前三選一，各自改變一項能力。 */
export const CHARMS = Object.freeze([
  Object.freeze({ id: 'evasion', name: '迴避護石', effect: '翻滾無敵時間延長 0.12 秒', mods: Object.freeze({ dodgeInvincible: 0.12 }) }),
  Object.freeze({ id: 'artisan', name: '匠之護石', effect: '斬味消耗減半', mods: Object.freeze({ sharpnessDrain: 0.5 }) }),
  Object.freeze({ id: 'attack', name: '攻擊護石', effect: '所有攻擊傷害提升 10%', mods: Object.freeze({ damage: 1.1 }) }),
  Object.freeze({ id: 'vitality', name: '體力護石', effect: '最大體力增加 30', mods: Object.freeze({ maxHp: 30 }) }),
  Object.freeze({ id: 'stamina', name: '耐力護石', effect: '耐力回復速度提升 50%', mods: Object.freeze({ staminaRegen: 1.5 }) }),
  Object.freeze({ id: 'apothecary', name: '藥師護石', effect: '多攜帶 2 瓶回復藥', mods: Object.freeze({ potions: 2 }) }),
  Object.freeze({ id: 'focus', name: '集中護石', effect: '蓄力速度提升 35%', mods: Object.freeze({ chargeSpeed: 1.35 }) }),
  Object.freeze({ id: 'insight', name: '會心護石', effect: '會心狀態延長為 10 秒、傷害提升', mods: Object.freeze({ focusDuration: 10, focusDamage: 1.35 }) }),
  Object.freeze({ id: 'mastery', name: '秘傳護石', effect: '秘傳奧義冷卻時間縮短 40%', mods: Object.freeze({ secretCooldown: 0.6 }) }),
  Object.freeze({ id: 'breaker', name: '破壞王護石', effect: '對頭角與尾部的破壞值提升 50%', mods: Object.freeze({ partDamage: 1.5 }) })
]);

export const CHARM_CHOICES = 3;

const findById = (list, id) => list.find((item) => item.id === id) || null;

export const getWeather = (id) => findById(WEATHERS, id) || WEATHERS[0];
export const getMonsterVariant = (id) => findById(MONSTER_VARIANTS, id) || MONSTER_VARIANTS[0];
export const getCharm = (id) => findById(CHARMS, id);

/** 標準個體的出現機率較高，其他個體平分剩下的機率。 */
function pickMonster(random) {
  if (random() < 0.3) return MONSTER_VARIANTS[0];
  return MONSTER_VARIANTS[1 + Math.floor(random() * (MONSTER_VARIANTS.length - 1))];
}

/** 由種子產生一整組狩獵變異；species 為討伐目標。 */
export function createHuntVariant(seed = randomSeed(), species = DEFAULT_SPECIES) {
  const random = createRng(seed);
  const weather = WEATHERS[Math.floor(random() * WEATHERS.length)];
  const monster = pickMonster(random);
  const secret = generateSecret(random);
  const charmChoices = sampleDistinct(CHARMS, CHARM_CHOICES, random).map((charm) => charm.id);
  return {
    seed,
    species: isSpeciesId(species) ? species : DEFAULT_SPECIES,
    weather: weather.id,
    monster: monster.id,
    secret: { id: secret.id, sequence: secret.sequence },
    charmChoices,
    charm: charmChoices[0]
  };
}

/** 沒有任何變異的標準狩獵（舊存檔、或資料損毀時使用）。 */
export function defaultHuntVariant() {
  return {
    seed: 0,
    species: DEFAULT_SPECIES,
    weather: 'clear',
    monster: 'standard',
    secret: { id: 'thunder', sequence: ['D', 'H', 'L'] },
    charmChoices: ['attack', 'evasion', 'vitality'],
    charm: null
  };
}

/** 把任意輸入（例如存檔內容）整理成合法的狩獵變異。 */
export function normalizeHuntVariant(value) {
  const fallback = defaultHuntVariant();
  if (!value || typeof value !== 'object') return fallback;
  const seed = Number.isFinite(value.seed) ? Math.max(0, Math.floor(value.seed)) : 0;
  // 舊存檔沒有魔物種類，一律視為棘冠甲獸
  const species = isSpeciesId(value.species) ? value.species : fallback.species;
  const weather = findById(WEATHERS, value.weather) ? value.weather : fallback.weather;
  const monster = findById(MONSTER_VARIANTS, value.monster) ? value.monster : fallback.monster;
  const rawSecret = value.secret && typeof value.secret === 'object' ? value.secret : {};
  const secret = getSecretTechnique(rawSecret.id) && isValidSecretSequence(rawSecret.sequence)
    ? { id: rawSecret.id, sequence: rawSecret.sequence.slice() }
    : fallback.secret;
  const charmChoices = Array.isArray(value.charmChoices)
    ? [...new Set(value.charmChoices.filter((id) => getCharm(id)))].slice(0, CHARM_CHOICES)
    : [];
  const charm = getCharm(value.charm) ? value.charm : null;
  return {
    seed,
    species,
    weather,
    monster,
    secret,
    charmChoices: charmChoices.length > 0 ? charmChoices : fallback.charmChoices,
    charm
  };
}

/** 依魔物種類與個體換算魔物的最大體力。 */
export function monsterMaxHpFor(variant) {
  return Math.round(getSpecies(variant?.species).hp * getMonsterVariant(variant?.monster).hp);
}

/** 依魔物種類與個體換算部位（head／tail）的耐久上限。 */
export function partMaxHpFor(variant, part) {
  const definition = getSpecies(variant?.species).parts[part];
  return Math.round((definition ? definition.hp : 0) * getMonsterVariant(variant?.monster).partHp);
}

/** 合併護石效果，回傳完整的能力倍率表（沒有護石時全是預設值）。 */
export function resolveCharmMods(charmId) {
  const mods = {
    dodgeInvincible: 0,
    sharpnessDrain: 1,
    damage: 1,
    maxHp: 0,
    staminaRegen: 1,
    potions: 0,
    chargeSpeed: 1,
    focusDuration: 6,
    focusDamage: 1.25,
    secretCooldown: 1,
    partDamage: 1
  };
  const charm = getCharm(charmId);
  if (charm) Object.assign(mods, charm.mods);
  return mods;
}
