import { getMonsterVariant, monsterMaxHpFor, normalizeHuntVariant, partMaxHpFor, resolveCharmMods } from "./hunt-variants.mjs";
import { SPECIES } from "./monster-species.mjs";

export const SAVE_KEY = "mh3d-web-save-v1";
export const STATS_KEY = "mh3d-web-stats-v1";
export const RECORDS_KEY = "mh3d-web-records-v1";
export const SAVE_VERSION = 1;

const RANK_ORDER = ["C", "B", "A", "S"];

function finite(value, fallback) {
  return Number.isFinite(value) ? value : fallback;
}

function integer(value, fallback, min = 0) {
  const normalized = Math.floor(finite(value, fallback));
  return Math.max(min, normalized);
}

export function normalizeStats(stats = {}) {
  return {
    hunts: integer(stats?.hunts, 0),
    victories: integer(stats?.victories, 0),
    defeats: integer(stats?.defeats, 0)
  };
}

/** 單場狩獵的進行紀錄（任務計時與結算統計），舊存檔缺少時一律補 0。 */
export function normalizeQuestProgress(quest = {}) {
  return {
    elapsed: Math.max(0, finite(quest?.elapsed, 0)),
    damageDealt: integer(quest?.damageDealt, 0),
    damageTaken: integer(quest?.damageTaken, 0),
    hits: integer(quest?.hits, 0),
    weakpointHits: integer(quest?.weakpointHits, 0),
    maxHit: integer(quest?.maxHit, 0),
    timesHit: integer(quest?.timesHit, 0),
    potionsUsed: integer(quest?.potionsUsed, 0),
    perfectDodges: integer(quest?.perfectDodges, 0),
    combosUsed: integer(quest?.combosUsed, 0),
    secretsUsed: integer(quest?.secretsUsed, 0),
    maxChain: integer(quest?.maxChain, 0),
    aerialHits: integer(quest?.aerialHits, 0)
  };
}

function normalizeBest(value) {
  const bestTime = finite(value?.bestTimeSeconds, NaN);
  return {
    bestTimeSeconds: Number.isFinite(bestTime) && bestTime > 0 ? bestTime : null,
    bestRank: RANK_ORDER.includes(value?.bestRank) ? value.bestRank : null
  };
}

const betterRank = (a, b) => (RANK_ORDER.indexOf(a) > RANK_ORDER.indexOf(b) ? a : b);

/**
 * 跨場次的最佳紀錄：全部魔物合計的最快討伐時間與最高評價，以及每種魔物各自的紀錄。
 * 舊版紀錄只有棘冠甲獸一種魔物，讀取時把它當成棘冠甲獸的紀錄。
 */
export function normalizeRecords(records = {}) {
  const overall = normalizeBest(records);
  const source = records && typeof records.species === "object" && records.species ? records.species : null;
  const species = {};
  SPECIES.forEach(({ id }) => {
    species[id] = normalizeBest(source ? source[id] : (id === SPECIES[0].id ? overall : null));
  });
  return { ...overall, species };
}

/** 以一場勝利的結果更新最佳紀錄，並回報這次是否刷新這種魔物的最快時間。 */
export function mergeHuntRecord(records, { elapsedSeconds, rank, species = SPECIES[0].id }) {
  const current = normalizeRecords(records);
  const id = current.species[species] ? species : SPECIES[0].id;
  const time = finite(elapsedSeconds, NaN);
  const valid = Number.isFinite(time) && time > 0;
  const own = current.species[id];
  const isNewBestTime = valid && (own.bestTimeSeconds === null || time < own.bestTimeSeconds);
  const next = {
    bestTimeSeconds: valid && (current.bestTimeSeconds === null || time < current.bestTimeSeconds) ? time : current.bestTimeSeconds,
    bestRank: betterRank(rank, current.bestRank),
    species: {
      ...current.species,
      [id]: {
        bestTimeSeconds: isNewBestTime ? time : own.bestTimeSeconds,
        bestRank: betterRank(rank, own.bestRank)
      }
    }
  };
  return { records: next, isNewBestTime };
}

export function createSaveState({ player, monster, hunterPosition, monsterPosition, camera, stats = {}, weaponMode = "greatsword", quest = {}, variant = null }) {
  const huntVariant = normalizeHuntVariant(variant);
  const monsterMaxHp = monsterMaxHpFor(huntVariant);
  const [firstRoar, secondRoar] = getMonsterVariant(huntVariant.monster).enrage;
  const monsterHp = finite(monster?.hp, monsterMaxHp);
  return {
    version: SAVE_VERSION,
    savedAt: new Date().toISOString(),
    player: {
      hp: finite(player?.hp, 100),
      stamina: finite(player?.stamina, 100),
      sharpness: finite(player?.sharpness, 90),
      potions: integer(player?.potions, 3),
      position: {
        x: finite(hunterPosition?.x, 0),
        y: finite(hunterPosition?.y, 0),
        z: finite(hunterPosition?.z, 22)
      }
    },
    monster: {
      hp: monsterHp,
      headHp: finite(monster?.headHp, partMaxHpFor(huntVariant, "head")),
      tailHp: finite(monster?.tailHp, partMaxHpFor(huntVariant, "tail")),
      isHeadBroken: Boolean(monster?.isHeadBroken),
      isTailBroken: Boolean(monster?.isTailBroken),
      hasRoared60: typeof monster?.hasRoared60 === "boolean" ? monster.hasRoared60 : monsterHp <= monsterMaxHp * firstRoar,
      hasRoared25: typeof monster?.hasRoared25 === "boolean" ? monster.hasRoared25 : monsterHp <= monsterMaxHp * secondRoar,
      position: {
        x: finite(monsterPosition?.x, 0),
        y: finite(monsterPosition?.y, 0),
        z: finite(monsterPosition?.z, -12)
      }
    },
    camera: {
      yaw: finite(camera?.yaw, 0),
      pitch: finite(camera?.pitch, 0.35)
    },
    stats: normalizeStats(stats),
    equipment: {
      weaponMode: weaponMode === "dualblades" ? "dualblades" : "greatsword"
    },
    quest: normalizeQuestProgress(quest),
    variant: huntVariant
  };
}

export function normalizeSaveState(value) {
  if (!value || value.version !== SAVE_VERSION) return null;
  const state = createSaveState({
    player: value.player,
    monster: value.monster,
    hunterPosition: value.player?.position,
    monsterPosition: value.monster?.position,
    camera: value.camera,
    stats: value.stats,
    weaponMode: value.equipment?.weaponMode,
    quest: value.quest,
    variant: value.variant
  });
  // 上限依這場狩獵的變異而定：護石可能提高體力與回復藥，魔物個體可能更耐打
  const charm = resolveCharmMods(state.variant.charm);
  const monsterVariant = getMonsterVariant(state.variant.monster);
  const monsterMaxHp = monsterMaxHpFor(state.variant);
  const [firstRoar, secondRoar] = monsterVariant.enrage;
  state.savedAt = typeof value.savedAt === "string" ? value.savedAt : state.savedAt;
  state.player.hp = Math.min(100 + charm.maxHp, Math.max(0, state.player.hp));
  state.player.stamina = Math.min(100, Math.max(0, state.player.stamina));
  state.player.sharpness = Math.min(100, Math.max(0, state.player.sharpness));
  state.player.potions = Math.min(3 + charm.potions, state.player.potions);
  state.monster.hp = Math.min(monsterMaxHp, Math.max(0, state.monster.hp));
  state.monster.headHp = Math.min(partMaxHpFor(state.variant, "head"), Math.max(0, state.monster.headHp));
  state.monster.tailHp = Math.min(partMaxHpFor(state.variant, "tail"), Math.max(0, state.monster.tailHp));
  if (typeof value.monster?.hasRoared60 !== "boolean") {
    state.monster.hasRoared60 = state.monster.hp <= monsterMaxHp * firstRoar;
  }
  if (typeof value.monster?.hasRoared25 !== "boolean") {
    state.monster.hasRoared25 = state.monster.hp <= monsterMaxHp * secondRoar;
  }
  state.camera.pitch = Math.min(1.2, Math.max(0.1, state.camera.pitch));
  return state;
}

export function readStats(storage) {
  if (!storage) return normalizeStats();
  try {
    const raw = storage.getItem(STATS_KEY);
    if (raw) {
      return normalizeStats(JSON.parse(raw));
    }
    const fallbackSave = readSave(storage);
    return normalizeStats(fallbackSave?.stats);
  } catch {
    return normalizeStats();
  }
}

export function writeStats(storage, stats) {
  if (!storage) return false;
  try {
    const normalized = normalizeStats(stats);
    storage.setItem(STATS_KEY, JSON.stringify(normalized));
    return true;
  } catch {
    return false;
  }
}

export function readSave(storage) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(SAVE_KEY);
    return raw ? normalizeSaveState(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}

export function writeSave(storage, state) {
  if (!storage) return false;
  try {
    const normalized = normalizeSaveState(state);
    if (!normalized || normalized.player.hp <= 0 || normalized.monster.hp <= 0) return false;
    storage.setItem(SAVE_KEY, JSON.stringify(normalized));
    writeStats(storage, normalized.stats);
    return true;
  } catch {
    return false;
  }
}

export function removeSave(storage) {
  if (!storage) return false;
  try {
    storage.removeItem(SAVE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function readRecords(storage) {
  if (!storage) return normalizeRecords();
  try {
    const raw = storage.getItem(RECORDS_KEY);
    return normalizeRecords(raw ? JSON.parse(raw) : {});
  } catch {
    return normalizeRecords();
  }
}

export function writeRecords(storage, records) {
  if (!storage) return false;
  try {
    storage.setItem(RECORDS_KEY, JSON.stringify(normalizeRecords(records)));
    return true;
  } catch {
    return false;
  }
}
