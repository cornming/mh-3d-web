import {
  QUEST_TIME_LIMIT_SECONDS,
  SHARPNESS_LEVELS,
  calculateAttackDamage,
  closestPointOnSegment2DInto,
  evaluateHuntRank,
  formatQuestClock,
  getChargeLevel,
  getSharpnessLevel,
  nextComboStep,
  resolveMonsterHit
} from './game-rules.mjs';
import {
  createSaveState,
  mergeHuntRecord,
  normalizeQuestProgress,
  readRecords,
  readSave,
  readStats,
  removeSave,
  writeRecords,
  writeSave,
  writeStats
} from './save-system.mjs';
import { readSettings, writeSettings } from './settings.mjs';
import { ProceduralAudio } from './audio.mjs';
import { MusicDirector } from './music.mjs';
import { ParticleManager } from './effects.mjs';
import {
  HEAVY_VARIANTS,
  SECRET_STAMINA_COST,
  TECHNIQUES,
  getSecretTechnique,
  matchCombo,
  pushToken,
  secretProgress
} from './combat-moves.mjs';
import {
  createHuntVariant,
  defaultHuntVariant,
  getCharm,
  getMonsterVariant,
  getWeather,
  monsterMaxHpFor,
  normalizeHuntVariant,
  partMaxHpFor,
  resolveCharmMods
} from './hunt-variants.mjs';
import { ATTACK_RANGES, chooseMonsterAttack } from './monster-ai.mjs';
import {
  AIR_SLASHES,
  JUMP,
  addChainHit,
  chainTier,
  resolveAttackContact,
  spansOverlap,
  tickChain,
  CHAIN_TIMEOUT
} from './aerial.mjs';
import { DEFAULT_SPECIES, SPECIES, getSpecies, randomSpeciesId } from './monster-species.mjs';
import {
  ARENA,
  BOSS_STATUS,
  DODGE_COST,
  POTION_HEAL,
  WEAPON_PROFILES,
  clampToArena,
  lerpAngle,
  resolveStaticCollisions
} from './constants.mjs';
import { createWorldScene } from './scene.mjs';
import {
  createBladeTrail,
  createProceduralHunter,
  createProceduralMonster,
  loadVisualAssets
} from './assets.mjs';
import { createHud } from './ui/hud.mjs';
import { createMenus } from './ui/menus.mjs';
import { createTouchControls } from './ui/touch.mjs';

const runtimeError = document.getElementById('runtime-error');
const runtimeErrorMessage = document.getElementById('runtime-error-message');
const runtimeErrorClose = document.getElementById('runtime-error-close');
const showRuntimeError = (message) => {
  if (runtimeErrorMessage) runtimeErrorMessage.textContent = message;
  else runtimeError.textContent = message;
  runtimeError.hidden = false;
};
const hideRuntimeError = () => {
  runtimeError.hidden = true;
};
runtimeErrorClose?.addEventListener('click', hideRuntimeError);

window.addEventListener('error', (event) => {
  const message = event && event.error && event.error.message
    ? event.error.message
    : (event && event.message ? event.message : '未知執行錯誤');
  showRuntimeError(`遊戲執行發生錯誤：${message}`);
});
window.addEventListener('unhandledrejection', (event) => {
  const reason = event && event.reason && event.reason.message
    ? event.reason.message
    : String(event && event.reason ? event.reason : '未知非同步錯誤');
  showRuntimeError(`遊戲載入失敗：${reason}`);
});

if (!window.THREE) {
  showRuntimeError('無法載入 3D 引擎，請確認網路連線後重新整理頁面。');
  throw new Error('Three.js failed to load');
}

const THREE = window.THREE;

/* ==============================================================
   0. 設定、音效、HUD 與選單初始化
   ============================================================== */
const saveStorage = (() => {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
})();
const settings = readSettings(saveStorage);

const hud = createHud({ arena: ARENA });
hud.applySettings(settings);

const audio = new ProceduralAudio({
  onStatus: (message) => hud.toast(message, { icon: 'warning', tone: 'calm', duration: 5200 })
});
audio.setMasterVolume(settings.masterVolume);
audio.setMusicVolume(settings.musicVolume);
audio.setSfxVolume(settings.sfxVolume);
const music = new MusicDirector(audio);

let needsStaticRender = true;

const menus = createMenus({
  audio,
  settings,
  onCommand: handleMenuCommand,
  onSettingsChange: applySettings
});

/* ==============================================================
   1. 3D 世界場景與 WebGL Lifecycle
   ============================================================== */
const container = document.getElementById('canvas-container');
let world;
try {
  world = createWorldScene({
    THREE,
    container,
    settings,
    onContextLost: () => {
      if (phase === 'hunting') pauseHunt();
      else resetInputState();
      showRuntimeError('3D 繪圖裝置暫時中斷，等待瀏覽器恢復顯示…');
    },
    onContextRestored: () => {
      hideRuntimeError();
      world.applyGraphicsQuality();
      needsStaticRender = true;
    }
  });
} catch (error) {
  showRuntimeError('目前瀏覽器或裝置不支援 WebGL，無法啟動 3D 遊戲。');
  throw error;
}

const { scene, camera, renderer, skyDome, motes } = world;
const particleSystem = new ParticleManager(scene);

/* ==============================================================
   2. 獵人與魔物視覺節點（先掛載簡易備援，待 GLB 載入後平滑替換並釋放）
   ============================================================== */
const hunterGroup = new THREE.Group();
hunterGroup.position.set(0, 0, 22);
scene.add(hunterGroup);

const monsterGroup = new THREE.Group();
monsterGroup.position.set(0, 0, -12);
scene.add(monsterGroup);

// 每種魔物各自一組材質：受擊閃光與狂暴發光只改目前出場的魔物
const monsterMaterialSets = new Map();
const materialSetFor = (id) => {
  if (!monsterMaterialSets.has(id)) monsterMaterialSets.set(id, new Set());
  return monsterMaterialSets.get(id);
};

let proceduralHunter = createProceduralHunter(THREE, hunterGroup);
let hunterBody = proceduralHunter.body;
let weaponPivot = proceduralHunter.weaponPivot;
let blade = proceduralHunter.blade;
let alternateWeaponPivot = proceduralHunter.dualWeaponPivot;
let hasLoadedHunterModel = false;

// 魔物模型：簡易備援模型一直留著，對應的 GLB 還沒載入（或載入失敗）時就顯示它
const fallbackMonsterVisual = createProceduralMonster(THREE, monsterGroup, materialSetFor('fallback'));
const speciesVisuals = new Map();
let activeMonsterVisual = fallbackMonsterVisual;
let monsterMaterials = fallbackMonsterVisual.materials;
let headGroup = fallbackMonsterVisual.head;
let tailGroup = fallbackMonsterVisual.tail;
// 狂暴時的眼睛紅光，掛在目前出場魔物的頭上
const eyeLightL = new THREE.PointLight(0xff0000, 0, 6);
const eyeLightR = new THREE.PointLight(0xff0000, 0, 6);

const primaryBladeTrail = createBladeTrail(THREE, scene);
const secondaryBladeTrail = createBladeTrail(THREE, scene);

let hunterVisual = null;
let monsterVisual = null;
let hunterMixer = null;
let monsterMixer = null;
let weaponMode = 'greatsword';

const hunterRig = {
  chest: null,
  head: null,
  weapon: proceduralHunter.weaponPivot,
  blade: proceduralHunter.blade,
  dualBlades: proceduralHunter.dualBlades,
  dualHands: proceduralHunter.dualHands,
  activeBlades: [proceduralHunter.blade],
  legs: [],
  shoulders: []
};
const monsterRig = {
  body: null,
  bodyBaseY: 0,
  tailEndPieces: [],
  headBreakPieces: fallbackMonsterVisual.headBreak,
  head: headGroup,
  wings: [],
  tail: tailGroup,
  eyes: [],
  drill: null,
  claws: []
};

const auraRings = [0, 1, 2].map((index) => {
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(3.0 + index * 0.85, 0.045 + index * 0.012, 8, 64),
    new THREE.MeshBasicMaterial({
      color: index === 1 ? 0xd66bff : 0x7c4dff,
      transparent: true,
      opacity: 0,
      blending: THREE.AdditiveBlending,
      depthWrite: false
    })
  );
  ring.rotation.x = Math.PI / 2;
  ring.position.y = 0.75 + index * 1.7;
  ring.rotation.z = index * 0.65;
  monsterGroup.add(ring);
  return ring;
});

const WARNING_RING_OUTER_RADIUS = 4.05;
const monsterWarningRing = new THREE.Mesh(
  new THREE.RingGeometry(3.7, WARNING_RING_OUTER_RADIUS, 64),
  new THREE.MeshBasicMaterial({
    color: 0xff5b5b,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false
  })
);
monsterWarningRing.rotation.x = -Math.PI / 2;
monsterWarningRing.position.y = 0.08;
monsterGroup.add(monsterWarningRing);

/* ---------- 飛撲落點預警與棘刺齊射（放在世界座標，不跟著魔物移動） ---------- */
const LEAP_DURATION = 0.78;
const LEAP_HEIGHT = 7.5;
const SPIKE_FLIGHT = 0.82;
const SPIKE_RADIUS = 1.9;
const SPIKE_COLOR = 0xb26cff;

// 落點預警：用一般混色（疊加混色在明亮草地上會被洗成白色），色碼先轉成線性色彩，
// 並略高於地面、加上深度偏移，避免被起伏的地表吃掉一半。
const GROUND_MARKER_Y = 0.22;

function createGroundMarker(hexColor, fillOpacity) {
  const color = new THREE.Color(hexColor);
  if (typeof color.convertSRGBToLinear === 'function') color.convertSRGBToLinear();
  const markerMaterial = () => new THREE.MeshBasicMaterial({
    color,
    side: THREE.DoubleSide,
    transparent: true,
    opacity: 0,
    depthWrite: false,
    fog: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -4
  });
  const ring = new THREE.Mesh(new THREE.RingGeometry(0.88, 1, 64), markerMaterial());
  const fill = new THREE.Mesh(new THREE.CircleGeometry(0.88, 48), markerMaterial());
  ring.renderOrder = 2;
  fill.renderOrder = 1;
  ring.add(fill);
  ring.rotation.x = -Math.PI / 2;
  ring.position.y = GROUND_MARKER_Y;
  ring.visible = false;
  ring.userData.fill = fill;
  ring.userData.fillOpacity = fillOpacity;
  return ring;
}

function setGroundMarkerOpacity(marker, opacity) {
  marker.material.opacity = opacity;
  marker.userData.fill.material.opacity = opacity * marker.userData.fillOpacity;
}

const leapMarker = createGroundMarker(0xff7043, 0.32);
scene.add(leapMarker);
// 嵐翼龍俯衝的落點、岩鑽甲龍破土的位置
const DIVE_COLOR = 0x4fd6c8;
const ERUPT_COLOR = 0xffa53d;
const diveMarker = createGroundMarker(DIVE_COLOR, 0.3);
const eruptMarker = createGroundMarker(ERUPT_COLOR, 0.36);
scene.add(diveMarker, eruptMarker);

/* ---------- 飛行道具：棘冠甲獸的背棘、嵐翼龍的風彈 ---------- */
const spikeGeometry = new THREE.ConeGeometry(0.2, 1.6, 6);
spikeGeometry.rotateX(Math.PI / 2); // 尖端朝 +Z，配合 lookAt 指向飛行方向
const spikeMaterial = new THREE.MeshStandardMaterial({
  color: 0x3b2c45,
  emissive: 0x5a1e7a,
  emissiveIntensity: 0.8,
  roughness: 0.45
});
const ORB_COLOR = 0x7fe8de;
const orbGeometry = new THREE.IcosahedronGeometry(0.62, 1);
const orbMaterial = new THREE.MeshStandardMaterial({
  color: 0xc8fff8,
  emissive: 0x2fbfb2,
  emissiveIntensity: 1.4,
  transparent: true,
  opacity: 0.82,
  roughness: 0.2
});

/**
 * 每種飛行道具的外觀與判定：radius 落地的爆風半徑、flight 飛行秒數、arc 拋物線高度、
 * reach 爆風打得到的高度（跳得比這高就能躲過）。
 */
const PROJECTILE_KINDS = {
  spike: { geometry: spikeGeometry, material: spikeMaterial, color: SPIKE_COLOR, radius: SPIKE_RADIUS, flight: SPIKE_FLIGHT, arc: 6, damage: 14, reach: 1.6, shockwave: 4.5 },
  orb: { geometry: orbGeometry, material: orbMaterial, color: ORB_COLOR, radius: 2.0, flight: 0.72, arc: 0.6, damage: 16, reach: 2.2, shockwave: 5.2 }
};
const projectilePools = new Map();
const activeSpikes = [];
const spikeLookAhead = new THREE.Vector3();

function acquireSpike(kind = 'spike') {
  const config = PROJECTILE_KINDS[kind];
  if (!projectilePools.has(kind)) projectilePools.set(kind, []);
  let spike = projectilePools.get(kind).pop();
  if (!spike) {
    spike = {
      kind,
      config,
      mesh: new THREE.Mesh(config.geometry, config.material),
      marker: createGroundMarker(config.color, 0.38),
      from: new THREE.Vector3(),
      to: new THREE.Vector3(),
      volley: null,
      delay: 0,
      elapsed: 0
    };
  }
  spike.mesh.visible = false;
  spike.marker.visible = true;
  scene.add(spike.mesh);
  scene.add(spike.marker);
  return spike;
}

function releaseSpike(spike) {
  scene.remove(spike.mesh);
  scene.remove(spike.marker);
  spike.marker.visible = false;
  projectilePools.get(spike.kind).push(spike);
}

/** 發射一枚飛行道具；同一輪（volley）最多命中一次，精準迴避任何一枚就能躲開整輪。 */
function launchProjectile(kind, from, to, delay, volley) {
  const spike = acquireSpike(kind);
  spike.from.copy(from);
  spike.to.set(to.x, 0, to.z);
  clampToArena(spike.to, ARENA.radius - 1);
  spike.delay = delay;
  spike.elapsed = 0;
  spike.volley = volley;
  spike.marker.position.set(spike.to.x, GROUND_MARKER_Y, spike.to.z);
  spike.marker.scale.setScalar(spike.config.radius);
  setGroundMarkerOpacity(spike.marker, 0);
  activeSpikes.push(spike);
  return spike;
}

/* ---------- 岩鑽甲龍：一整排從地面竄出的岩刺 ---------- */
const ROCK_RADIUS = 1.4;
const ROCK_HEIGHT = 2.9;
const rockGeometry = new THREE.ConeGeometry(0.78, ROCK_HEIGHT, 6);
rockGeometry.translate(0, ROCK_HEIGHT / 2, 0);
const rockMaterial = new THREE.MeshStandardMaterial({ color: 0x6b5238, roughness: 0.95, flatShading: true });
const rockPool = [];
const activeRocks = [];

function spawnRock(x, z, delay, volley) {
  let rock = rockPool.pop();
  if (!rock) {
    rock = {
      mesh: new THREE.Mesh(rockGeometry, rockMaterial),
      marker: createGroundMarker(ERUPT_COLOR, 0.34),
      elapsed: 0,
      delay: 0,
      risen: false,
      volley: null
    };
  }
  rock.mesh.position.set(x, -ROCK_HEIGHT, z);
  rock.mesh.rotation.set((Math.random() - 0.5) * 0.35, Math.random() * Math.PI, (Math.random() - 0.5) * 0.35);
  rock.mesh.visible = false;
  rock.marker.position.set(x, GROUND_MARKER_Y, z);
  rock.marker.scale.setScalar(ROCK_RADIUS);
  rock.marker.visible = true;
  setGroundMarkerOpacity(rock.marker, 0);
  rock.elapsed = 0;
  rock.delay = delay;
  rock.risen = false;
  rock.volley = volley;
  scene.add(rock.mesh, rock.marker);
  activeRocks.push(rock);
}

function releaseRock(rock) {
  scene.remove(rock.mesh, rock.marker);
  rock.marker.visible = false;
  rockPool.push(rock);
}

/* ---------- 岩鑽甲龍潛地時地面隆起的土丘 ---------- */
const burrowMound = new THREE.Mesh(
  new THREE.SphereGeometry(1, 18, 8, 0, Math.PI * 2, 0, Math.PI / 2),
  new THREE.MeshStandardMaterial({ color: 0x5c4630, roughness: 1, flatShading: true })
);
burrowMound.visible = false;
scene.add(burrowMound);

function clearSpikes() {
  while (activeSpikes.length > 0) releaseSpike(activeSpikes.pop());
  while (activeRocks.length > 0) releaseRock(activeRocks.pop());
  diveMarker.visible = false;
  eruptMarker.visible = false;
  burrowMound.visible = false;
}

let lastWeaponEmissive = -1;
function setWeaponEmissive(hexColor) {
  if (hexColor === lastWeaponEmissive) return;
  lastWeaponEmissive = hexColor;
  const blades = hunterRig.activeBlades.length > 0 ? hunterRig.activeBlades : [blade];
  blades.forEach((mesh) => {
    if (mesh && mesh.material && mesh.material.emissive) {
      mesh.material.emissive.setHex(hexColor);
    }
  });
}

let lastBodyEmissive = -1;
function setHunterBodyEmissive(hexColor) {
  if (hexColor === lastBodyEmissive) return;
  lastBodyEmissive = hexColor;
  if (hunterBody && hunterBody.material && hunterBody.material.emissive) {
    hunterBody.material.emissive.setHex(hexColor);
  }
}

let lastMonsterEmissive = -1;
function setMonsterEmissive(color) {
  if (color === lastMonsterEmissive) return;
  lastMonsterEmissive = color;
  monsterMaterials.forEach((material) => {
    if (!material || !material.emissive) return;
    const baseEmissive = material.userData?.baseEmissive;
    const baseIntensity = material.userData?.baseEmissiveIntensity ?? 1;
    const hasInherentGlow = baseEmissive && (baseEmissive.r + baseEmissive.g + baseEmissive.b > 0.05);
    if (color === 0x000000) {
      if (baseEmissive) material.emissive.copy(baseEmissive);
      else material.emissive.setHex(0x000000);
      material.emissiveIntensity = baseIntensity;
    } else if (color === 0x3a002d && hasInherentGlow) {
      material.emissive.copy(baseEmissive);
      material.emissiveIntensity = baseIntensity * 1.4;
    } else {
      material.emissive.setHex(color);
      material.emissiveIntensity = color === 0x3a002d ? (species.enrageGlow ?? 1) : 1;
    }
  });
}

/**
 * 換上目前任務的魔物模型：隱藏其他魔物、把控制用的節點（頭、尾、翅膀、眼睛、岩鑽…）
 * 指向這隻魔物，並把狂暴眼光移到牠的頭上。模型還沒載入時先用簡易備援模型。
 */
function activateSpeciesVisual(id) {
  const visual = speciesVisuals.get(id) || fallbackMonsterVisual;
  fallbackMonsterVisual.model.visible = visual === fallbackMonsterVisual;
  speciesVisuals.forEach((entry) => {
    entry.model.visible = entry === visual;
  });
  activeMonsterVisual = visual;
  monsterVisual = visual.isFallback ? null : visual.model;
  monsterMixer = visual.mixer;
  monsterMaterials = visual.materials;
  headGroup = visual.head || fallbackMonsterVisual.head;
  tailGroup = visual.tail || fallbackMonsterVisual.tail;
  monsterRig.body = visual.body;
  monsterRig.bodyBaseY = visual.body ? visual.body.position.y : 0;
  monsterRig.head = headGroup;
  monsterRig.tail = tailGroup;
  monsterRig.wings = visual.wings;
  monsterRig.eyes = visual.eyes;
  monsterRig.tailEndPieces = visual.tailEnd;
  monsterRig.headBreakPieces = visual.headBreak;
  monsterRig.drill = visual.drill;
  monsterRig.claws = visual.claws;
  visual.model.position.set(0, 0, 0);
  visual.model.rotation.set(0, 0, 0);
  monsterRig.wings.forEach((wing) => wing.scale.set(1, 1, 1));

  headGroup.add(eyeLightL, eyeLightR);
  const [eyeL, eyeR] = visual.eyes;
  if (eyeL && eyeR) {
    eyeLightL.position.copy(eyeL.position).setZ(eyeL.position.z + 0.3);
    eyeLightR.position.copy(eyeR.position).setZ(eyeR.position.z + 0.3);
  } else {
    eyeLightL.position.set(0.9, 0.4, 1.6);
    eyeLightR.position.set(-0.9, 0.4, 1.6);
  }
  lastMonsterEmissive = -1;
  setMonsterEmissive(0x000000);
  syncMonsterPartBreakVisuals();
  needsStaticRender = true;
}

function applyWeaponMode() {
  const usingDualBlades = weaponMode === 'dualblades' && alternateWeaponPivot;
  if (hunterRig.weapon) hunterRig.weapon.visible = !usingDualBlades;
  if (alternateWeaponPivot) alternateWeaponPivot.visible = Boolean(usingDualBlades);
  weaponPivot = usingDualBlades
    ? alternateWeaponPivot
    : (hunterRig.weapon || weaponPivot);
  blade = usingDualBlades
    ? (hunterRig.dualBlades[0] || blade)
    : (hunterRig.blade || blade);
  hunterRig.activeBlades = usingDualBlades && hunterRig.dualBlades.length > 0
    ? hunterRig.dualBlades
    : [hunterRig.blade || blade].filter(Boolean);
  lastWeaponEmissive = -1;
  setWeaponEmissive(0x000000);
}

/** 直接換上指定武器（出發前的裝備選擇、讀取存檔），不受狩獵狀態限制。 */
function equipWeapon(mode) {
  weaponMode = WEAPON_PROFILES[mode] ? mode : 'greatsword';
  applyWeaponMode();
  menus.setWeaponChoice(weaponMode);
}

/** 狩獵中切換武器：只有在待機狀態才能換。 */
function setWeaponMode(mode) {
  if (!WEAPON_PROFILES[mode] || phase !== 'hunting' || weaponMode === mode) return;
  if (player.state !== 'idle') {
    audio.playUiDeny();
    return;
  }
  equipWeapon(mode);
  audio.playWeaponSwap();
  comboHistory.length = 0;
  hud.weaponSwapped();
  hud.toast(`換上${WEAPON_PROFILES[mode].label}`, { icon: 'weapon' });
}

const assetLoader = THREE.GLTFLoader ? new THREE.GLTFLoader() : null;
loadVisualAssets({
  THREE,
  assetLoader,
  world,
  hunterGroup,
  monsterGroup,
  materialSetFor,
  onProgress: (fraction, status) => menus.setLoading(fraction, status),
  onHunterLoaded: (loaded) => {
    proceduralHunter?.dispose();
    proceduralHunter = null;
    hasLoadedHunterModel = true;
    hunterVisual = loaded.model;
    hunterMixer = loaded.mixer;
    hunterBody = loaded.chest || hunterBody;
    blade = loaded.blade || blade;
    weaponPivot = loaded.weaponPivot || weaponPivot;
    alternateWeaponPivot = loaded.alternateWeaponPivot;
    hunterRig.chest = loaded.chest;
    hunterRig.head = loaded.head;
    hunterRig.weapon = loaded.weaponPivot;
    hunterRig.blade = loaded.blade;
    hunterRig.dualBlades = loaded.dualBlades;
    hunterRig.dualHands = loaded.dualHands;
    hunterRig.legs = loaded.legs;
    hunterRig.shoulders = loaded.shoulders;
    lastBodyEmissive = -1;
    applyWeaponMode();
    needsStaticRender = true;
  },
  onMonsterLoaded: (speciesId, loaded) => {
    speciesVisuals.set(speciesId, loaded);
    if (speciesId === species.id) activateSpeciesVisual(speciesId);
  },
  onEnvironmentLoaded: () => {
    needsStaticRender = true;
  },
  onAssetError: (message, error) => {
    showRuntimeError(message);
    console.warn(message, error);
  },
  onAllReady: onAssetsReady
});

/* ==============================================================
   3. 視覺動畫與刀光更新
   ============================================================== */
let simElapsed = 0;
let hunterStepPhase = 0;
const moveInputForVisual = { x: 0, z: 0 };
const HUNTER_ROLL_PIVOT = 0.95;

const animateHunterVisual = (dt, moving, rollAngle = 0, airborne = false) => {
  if (!hunterVisual) return;
  if (airborne) moving = false;
  const speed = moving ? 10.5 : 2.4;
  const stride = moving ? Math.sin(simElapsed * speed) : 0;
  const breathe = Math.sin(simElapsed * 2.4) * 0.012;
  if (moving) {
    const previousStep = Math.floor(hunterStepPhase / Math.PI);
    hunterStepPhase += dt * speed;
    if (Math.floor(hunterStepPhase / Math.PI) !== previousStep) audio.playFootstep();
  } else {
    hunterStepPhase = 0;
  }

  if (rollAngle !== 0) {
    // 翻滾：以腰部高度為軸心前滾，而不是繞著腳底轉
    hunterVisual.rotation.x = rollAngle;
    hunterVisual.rotation.z = 0;
    hunterVisual.position.y = HUNTER_ROLL_PIVOT * (1 - Math.cos(rollAngle)) * 0.62;
    hunterVisual.position.z = -HUNTER_ROLL_PIVOT * Math.sin(rollAngle);
  } else {
    hunterVisual.rotation.x = 0;
    hunterVisual.position.z = 0;
    hunterVisual.position.y = moving ? Math.abs(stride) * 0.035 : breathe;
    const yaw = hunterGroup.rotation.y;
    const localLateral = moveInputForVisual.x * Math.cos(yaw) - moveInputForVisual.z * Math.sin(yaw);
    hunterVisual.rotation.z = player.state === 'charging' ? -0.055 : (moving ? -localLateral * 0.045 : 0);
  }

  if (hunterRig.chest) {
    hunterRig.chest.scale.y = 1 + breathe * 0.8;
  }
  hunterRig.legs.forEach((leg, index) => {
    if (airborne) {
      // 滯空時一腳屈膝、一腳後收
      leg.rotation.x = THREE.MathUtils.lerp(leg.rotation.x, index === 0 ? -0.75 : 0.45, Math.min(1, 14 * dt));
      leg.rotation.z = 0;
      return;
    }
    leg.rotation.x = moving ? stride * (index === 0 ? 0.22 : -0.22) : 0;
    leg.rotation.z = moving ? stride * (index === 0 ? 0.035 : -0.035) : 0;
  });
  hunterRig.shoulders.forEach((shoulder, index) => {
    shoulder.rotation.z = moving ? stride * (index === 0 ? 0.06 : -0.06) : 0;
  });
};

const TRAIL_SAMPLES = primaryBladeTrail.bases.length;
const trailTint = new THREE.Color();
const updateSingleTrail = (trail, targetBlade, baseY, tipY, isSwinging, colorHex, intensity, dt) => {
  if (isSwinging && targetBlade && targetBlade.parent) {
    const base = trail.bases[TRAIL_SAMPLES - 1];
    const tip = trail.tips[TRAIL_SAMPLES - 1];
    for (let index = TRAIL_SAMPLES - 1; index > 0; index--) {
      trail.bases[index] = trail.bases[index - 1];
      trail.tips[index] = trail.tips[index - 1];
    }
    trail.bases[0] = targetBlade.localToWorld(base.set(0, baseY, 0));
    trail.tips[0] = targetBlade.localToWorld(tip.set(0, tipY, 0));
    if (!trail.recording) {
      for (let index = 1; index < TRAIL_SAMPLES; index++) {
        trail.bases[index].copy(trail.bases[0]);
        trail.tips[index].copy(trail.tips[0]);
      }
      trail.recording = true;
    }
    trail.strength = 1;
  } else {
    trail.recording = false;
    trail.strength = Math.max(0, trail.strength - dt * 6);
  }

  if (trail.strength <= 0) {
    trail.mesh.visible = false;
    return;
  }

  trailTint.setHex(colorHex);
  for (let index = 0; index < TRAIL_SAMPLES; index++) {
    const fade = Math.pow(1 - index / (TRAIL_SAMPLES - 1), 1.7) * trail.strength * intensity;
    const offset = index * 6;
    const base = trail.bases[index];
    const tip = trail.tips[index];
    trail.positions[offset] = base.x;
    trail.positions[offset + 1] = base.y;
    trail.positions[offset + 2] = base.z;
    trail.positions[offset + 3] = tip.x;
    trail.positions[offset + 4] = tip.y;
    trail.positions[offset + 5] = tip.z;
    trail.colors[offset] = trailTint.r * fade * 0.18;
    trail.colors[offset + 1] = trailTint.g * fade * 0.18;
    trail.colors[offset + 2] = trailTint.b * fade * 0.18;
    trail.colors[offset + 3] = trailTint.r * fade;
    trail.colors[offset + 4] = trailTint.g * fade;
    trail.colors[offset + 5] = trailTint.b * fade;
  }
  trail.geometry.attributes.position.needsUpdate = true;
  trail.geometry.attributes.color.needsUpdate = true;
  trail.mesh.visible = true;
};

const updateBladeTrail = (dt) => {
  const isHeavy = player.state === 'attack_heavy' || player.state === 'plunge';
  const isSwinging = player.state === 'attack_light' || player.state === 'air_slash' || isHeavy;
  const colorHex = isHeavy ? 0xffc46a : 0xbfeaff;
  const intensity = isHeavy ? 0.95 : 0.6;
  const usingDual = weaponMode === 'dualblades' && hunterRig.dualBlades.length >= 2;
  // 刀身在 GLB 模型局部座標沿 +Y 延伸；簡易備援網格則以幾何中心為原點。
  const [baseY, tipY] = hasLoadedHunterModel
    ? (usingDual ? [0.5, 2.1] : [1.0, 3.55])
    : (usingDual ? [-0.8, 0.8] : [-1.5, 1.9]);

  updateSingleTrail(primaryBladeTrail, blade, baseY, tipY, isSwinging, colorHex, intensity, dt);
  updateSingleTrail(
    secondaryBladeTrail,
    usingDual ? hunterRig.dualBlades[1] : null,
    baseY,
    tipY,
    isSwinging && usingDual,
    colorHex,
    intensity,
    dt
  );
};

const DRILL_STATES = new Set(['telegraph_drill', 'drill', 'dig', 'underground', 'telegraph_erupt', 'erupt']);
const DIGGING_STATES = new Set(['dig', 'underground', 'telegraph_erupt']);

const animateMonsterVisual = (dt = 0) => {
  if (!monsterVisual) return;
  const alive = monster.state !== 'dead';
  const enraged = monster.isEnraged && alive;
  const pulse = alive ? 1 + Math.sin(simElapsed * (enraged ? 11 : 2.2)) * (enraged ? 0.035 : 0.012) : 1;
  const breathing = alive ? Math.sin(simElapsed * 2.1) * 0.04 : 0;
  const isMoving = monster.state === 'chase' || monster.state === 'charge' || monster.state === 'leap'
    || monster.state === 'drill' || monster.state === 'bite';
  const gait = isMoving ? Math.sin(simElapsed * (enraged ? 9.5 : 7.0)) : 0;
  const hitReaction = monster.hitFlashTimer > 0
    ? Math.sin(simElapsed * 46) * Math.min(1, monster.hitFlashTimer * 8)
    : 0;

  if (monsterRig.body) {
    monsterRig.body.scale.set(1 + Math.abs(hitReaction) * 0.025, pulse + Math.abs(hitReaction) * 0.045, 1);
    monsterRig.body.position.y = monsterRig.bodyBaseY + breathing - Math.abs(hitReaction) * 0.06;
    monsterRig.body.rotation.z = hitReaction * 0.035;
  }
  if (monsterRig.head) {
    monsterRig.head.rotation.x = monster.state === 'roar'
      ? -0.34 - Math.sin(simElapsed * 14) * 0.05
      : (alive ? Math.sin(simElapsed * 2.2) * 0.018 - hitReaction * 0.035 : 0.3);
  }
  if (species.flight) {
    animateWings(dt, alive, enraged);
  } else {
    monsterRig.wings.forEach((wing, index) => {
      const phaseOffset = index === 0 ? 0 : Math.PI;
      const flap = isMoving ? Math.sin(simElapsed * (enraged ? 8.5 : 6.2) + phaseOffset) : Math.sin(simElapsed * 2.1 + phaseOffset) * 0.3;
      wing.rotation.z = alive ? flap * (enraged ? 0.16 : 0.08) : 0;
      wing.rotation.x = monster.state === 'roar' ? -0.18 : 0;
    });
  }
  // 岩鑽：出招與鑽地時高速旋轉；爪子在鑽地時不停扒土
  if (monsterRig.drill) {
    const drillSpeed = alive && DRILL_STATES.has(monster.state) ? (enraged ? 26 : 20) : 1.2;
    monster.drillSpin += drillSpeed * dt;
    monsterRig.drill.rotation.z = monster.drillSpin;
  }
  monsterRig.claws.forEach((claw, index) => {
    claw.rotation.x = alive && DIGGING_STATES.has(monster.state)
      ? Math.sin(simElapsed * 16 + index * Math.PI) * 0.55
      : THREE.MathUtils.lerp(claw.rotation.x, 0, Math.min(1, 8 * dt));
  });
  if (monsterRig.tail) {
    monsterRig.tail.rotation.y = monster.state === 'spin' || !alive
      ? 0
      : Math.sin(simElapsed * (enraged ? 5.2 : 3.0)) * 0.08;
    monsterRig.tail.rotation.x = gait * 0.035;
  }
  monsterRig.eyes.forEach((eye) => {
    eye.scale.setScalar(enraged ? 1.16 + Math.sin(simElapsed * 12) * 0.06 : 1);
  });
};

/** 嵐翼龍的翅膀：在地面收攏、飛行時大幅拍動，俯衝時往後收。 */
const animateWings = (dt, alive, enraged) => {
  const flying = monster.airborne || FLYING_STATES.has(monster.state);
  const diving = monster.state === 'dive' || monster.state === 'telegraph_dive';
  const strong = monster.state === 'takeoff' || monster.state === 'landing' || monster.state === 'telegraph_gust';
  const rate = strong ? 13 : (enraged ? 11 : 9);
  const blend = Math.min(1, 6 * dt);
  monsterRig.wings.forEach((wing) => {
    const side = Math.sign(wing.position.x) || 1;
    let spread = 0.58;
    let sweep = 0.45;
    let lift = -0.28;
    if (alive && flying) {
      spread = 1;
      sweep = diving ? 0.75 : 0;
      lift = diving ? 0.2 : Math.sin(simElapsed * rate) * (strong ? 0.7 : 0.5) + 0.12;
    } else if (alive && monster.state === 'roar') {
      spread = 1;
      sweep = 0;
      lift = 0.35 + Math.sin(simElapsed * 20) * 0.05;
    }
    wing.scale.x = THREE.MathUtils.lerp(wing.scale.x, spread, blend);
    wing.rotation.y = THREE.MathUtils.lerp(wing.rotation.y, side * sweep, blend);
    wing.rotation.z = flying && alive && !diving ? side * lift : THREE.MathUtils.lerp(wing.rotation.z, side * lift, blend);
  });
};

const updateEnrageAura = (dt) => {
  const targetOpacity = monster.isEnraged && monster.state !== 'dead' ? 0.42 : 0;
  auraRings.forEach((ring, index) => {
    ring.material.opacity = THREE.MathUtils.lerp(ring.material.opacity, targetOpacity * (1 - index * 0.18), 5 * dt);
    if (ring.material.opacity < 0.002) {
      ring.visible = false;
      return;
    }
    ring.visible = true;
    ring.rotation.y += dt * (index % 2 === 0 ? 0.9 : -1.2);
    ring.rotation.z += dt * (index % 2 === 0 ? -0.7 : 0.6);
    ring.scale.setScalar(1 + Math.sin(simElapsed * 5 + index) * 0.035);
  });
};

/** 出招前搖時魔物腳下的預警圈：顏色與半徑依招式而定（半徑為魔物局部座標）。 */
function telegraphRingStyle(state) {
  switch (state) {
    case 'telegraph_charge':
    case 'telegraph_bite':
    case 'telegraph_drill':
    case 'telegraph_roll':
      return [0xff4d4d, 4.25];
    case 'telegraph_spin':
      // 甩尾預警圈對齊實際判定半徑，斷尾後縮小，避免視覺誤導
      return [0xffa726, monster.isTailBroken ? species.reach.spinBroken : species.reach.spin];
    case 'telegraph_volley':
      return [0xc77dff, 3.45];
    case 'telegraph_rocks':
      return [ERUPT_COLOR, 3.45];
    case 'telegraph_gust':
      return [DIVE_COLOR, ATTACK_RANGES.gustRadius];
    case 'roar':
      return [0xb26cff, 3.45];
    default:
      return null;
  }
}

const updateMonsterTelegraph = (dt) => {
  const style = phase === 'hunting' ? telegraphRingStyle(monster.state) : null;
  const targetOpacity = style ? (monster.isEnraged ? 0.62 : 0.44) : 0;
  monsterWarningRing.material.opacity = THREE.MathUtils.lerp(
    monsterWarningRing.material.opacity,
    targetOpacity,
    10 * dt
  );
  // 預警圈永遠貼在地面上（魔物飛在空中或潛在地底時也一樣）
  monsterWarningRing.position.y = (0.08 - monsterGroup.position.y) / monsterVariant.scale;

  if (!style) {
    monsterWarningRing.visible = monsterWarningRing.material.opacity > 0.004;
    return;
  }
  monsterWarningRing.visible = true;
  const [color, radius] = style;
  monsterWarningRing.material.color.setHex(color);
  const pulse = 0.97 + Math.sin(simElapsed * (monster.state === 'roar' ? 12 : 18)) * 0.03;
  monsterWarningRing.scale.setScalar((radius / WARNING_RING_OUTER_RADIUS) * pulse);
};

/* ==============================================================
   4. 狀態系統與數值 (Player & Boss Data)
   ============================================================== */
// 遊戲流程階段：loading → title → intro → hunting ⇄ paused → finishing → result
let phase = 'loading';
let hitstopTimer = 0; // 卡肉頓幀計時器
let screenShakeTimer = 0; // 鏡頭微震
let screenShakeIntensity = 0;
let isLockOn = false;
let timeScale = 1;
let introTimer = 0;
let finishTimer = 0;
let finishOutcome = null;
let hintsCollapseTimer = 0;
let slowMotionTimer = 0;
let questClearTimer = 0;

const player = {
  hp: 100,
  maxHp: 100,
  stamina: 100,
  maxStamina: 100,
  sharpness: 90, // 0~100
  potions: 3,
  maxPotions: 3,
  speed: 11.5,
  // idle, dodge, charging, attack_light, attack_heavy, ear_cover, potion, sharpen, flinch, down
  state: 'idle',
  comboStep: 0,  // 0: 縱斬, 1: 橫掃, 2: 上撈
  timer: 0,
  actionDuration: 0,
  invincible: 0,
  chargeTime: 0,
  isCharging: false,
  chargeLevel: 1,
  comboTimer: 0,
  hasHitThisSwing: false,
  pendingHeal: 0,
  sharpenStrokes: 0,
  sharpenFlashTimer: 0,
  focusTimer: 0,
  focusDuration: 6,
  // 連技：technique 為正在施放的招式，heavyVariant 為強化重斬
  technique: null,
  techniqueHitIndex: 0,
  techniqueIsSecret: false,
  heavyVariant: null,
  chargeStartTime: 0,
  secretCooldown: 0,
  knockback: new THREE.Vector3(),
  // 空中動作：airborne 滯空、air_slash 空中斬、plunge 下落斬、land 下落斬著地硬直
  vy: 0,
  jumpsUsed: 0,
  jumpStartedAt: -Infinity,
  evadeKind: null,
  flipTimer: 0,
  airSlashStep: 0,
  airSlashes: 0,
  airComboTimer: 0,
  plungePhase: 'windup',
  plungeHeight: 0,
  airVelocity: new THREE.Vector3()
};
const AIR_STATES = new Set(['airborne', 'air_slash', 'plunge']);
const isHunterAirborne = () => AIR_STATES.has(player.state);

const monster = {
  hp: 800,
  maxHp: 800,
  // chase, telegraph_charge, charge, telegraph_spin, spin, telegraph_leap, leap,
  // telegraph_volley, volley, roar, cooldown, stagger, dead
  state: 'chase',
  timer: 1.5,
  isEnraged: false,
  enrageTimer: 0,
  chargeDir: new THREE.Vector3(),
  hasDealtDamage: false,
  staggerBuildUp: 0,
  hitFlashTimer: 0,
  // 部位破壞狀態
  headHp: 200,
  isHeadBroken: false,
  tailHp: 180,
  isTailBroken: false,
  hasRoared25: false,
  hasRoared60: false,
  // 出招紀錄（新到舊）、狂暴時的連續衝撞次數，以及飛撲／棘刺齊射的暫存資料
  recentAttacks: [],
  chainCharges: 0,
  leapFrom: new THREE.Vector3(),
  leapTo: new THREE.Vector3(),
  leapTelegraph: 1,
  stepPhase: 0,
  // 嵐翼龍：是否在空中、升空／落地後經過的秒數、空中累積的傷害（打落用）
  airborne: false,
  airTime: 0,
  groundTime: 0,
  airDamage: 0,
  orbitAngle: 0,
  flapPhase: 0,
  fallSpeed: 0,
  orbsLeft: 0,
  orbTimer: 0,
  orbVolley: { hasDealtDamage: false },
  // 俯衝與破土的目標位置、出發位置與前搖總長
  attackTarget: new THREE.Vector3(),
  attackFrom: new THREE.Vector3(),
  attackTelegraph: 1,
  // 岩鑽甲龍：滾動角度、地鳴計時、岩鑽轉速
  rollAngle: 0,
  rumbleTimer: 0,
  drillSpin: 0
};

// 這場狩獵的變異（討伐目標、天候、魔物個體、秘傳奧義、護石）與換算後的倍率
let huntVariant = defaultHuntVariant();
let species = getSpecies(DEFAULT_SPECIES);
// 任務看板上選的討伐目標：第一次打開看板時隨機挑一種，之後記住上一次的選擇
let chosenSpecies = null;
let charmMods = resolveCharmMods(null);
let monsterVariant = getMonsterVariant('standard');
let secretTechnique = getSecretTechnique(huntVariant.secret.id);

// 連技輸入紀錄與輸入緩衝（動作快結束時先按下的下一招）
const comboHistory = [];
// 最多暫存兩個輸入，快速連按「斬、斬、蓄力」也不會吃掉中間那一下
const bufferedActions = [];
const INPUT_BUFFER_LIMIT = 2;
let lastSecretProgress = 0;
const INPUT_BUFFER_SECONDS = 0.32;

// 單場狩獵的計時與結算統計
const hunt = normalizeQuestProgress();
const gameStats = readStats(saveStorage);
let records = readRecords(saveStorage);

function setPhase(next) {
  phase = next;
  document.body.dataset.phase = next;
  audio.setPaused(next === 'paused' || next === 'loading' || next === 'result');
  music.setDucked(next === 'paused');
  if (next !== 'hunting') music.setDanger(false);
  if (next === 'paused' || next === 'result' || next === 'loading') {
    needsStaticRender = true;
  }
}

/* ---------- 狩獵變異 ---------- */
/** 套用一組變異：換算魔物與護石倍率，並把天候套到場景上。 */
function applyHuntVariant(variant) {
  huntVariant = normalizeHuntVariant(variant);
  if (species.id !== huntVariant.species || activeMonsterVisual !== (speciesVisuals.get(huntVariant.species) || fallbackMonsterVisual)) {
    species = getSpecies(huntVariant.species);
    activateSpeciesVisual(species.id);
  }
  hud.setTarget({ name: species.name, parts: species.parts });
  charmMods = resolveCharmMods(huntVariant.charm);
  monsterVariant = getMonsterVariant(huntVariant.monster);
  secretTechnique = getSecretTechnique(huntVariant.secret.id);
  monster.maxHp = monsterMaxHpFor(huntVariant);
  player.maxHp = 100 + charmMods.maxHp;
  player.maxPotions = 3 + charmMods.potions;
  player.focusDuration = charmMods.focusDuration;
  monsterGroup.scale.setScalar(monsterVariant.scale);
  world.applyWeather(huntVariant.weather);
  needsStaticRender = true;
}

/** 任務看板：抽一組新的變異（保留目前選的討伐目標）並更新看板內容。 */
function rollHuntVariant() {
  if (!chosenSpecies) chosenSpecies = randomSpeciesId();
  const variant = createHuntVariant(undefined, chosenSpecies);
  applyHuntVariant(variant);
  menus.setQuestIntel(describeVariant());
}

/** 任務看板：換一個討伐目標，其餘變異不變。 */
function chooseSpecies(id) {
  if (!SPECIES.some((entry) => entry.id === id) || huntVariant.species === id) return;
  chosenSpecies = id;
  applyHuntVariant({ ...huntVariant, species: id });
  menus.setQuestIntel(describeVariant());
}

/** 給選單顯示用的變異說明。 */
function describeVariant() {
  return {
    species,
    speciesList: SPECIES,
    bestTimeSeconds: records.species?.[species.id]?.bestTimeSeconds ?? null,
    weather: getWeather(huntVariant.weather),
    monster: monsterVariant,
    secret: { ...secretTechnique, sequence: huntVariant.secret.sequence },
    charms: huntVariant.charmChoices.map((id) => getCharm(id)).filter(Boolean),
    charm: huntVariant.charm || huntVariant.charmChoices[0]
  };
}

/** 回到標題時，把場景恢復成標準狀態。 */
function resetVariantPreview() {
  applyHuntVariant(defaultHuntVariant());
}

const remainingQuestSeconds = () => Math.max(0, QUEST_TIME_LIMIT_SECONDS - hunt.elapsed);

/* ---------- 部位破壞的外觀 ---------- */
let severedTail = null;

function removeSeveredTail() {
  if (!severedTail) return;
  scene.remove(severedTail.group);
  severedTail.group.traverse((child) => {
    if (child.isMesh) child.material?.dispose?.();
  });
  severedTail = null;
}

function syncMonsterPartBreakVisuals() {
  monsterRig.headBreakPieces.forEach((piece) => {
    piece.visible = !monster.isHeadBroken;
  });
  if (monsterRig.tailEndPieces.length > 0) {
    monsterRig.tailEndPieces.forEach((piece) => {
      piece.visible = !monster.isTailBroken;
    });
  } else if (tailGroup) {
    const tailScale = monster.isTailBroken ? 0.45 : 1;
    tailGroup.scale.set(tailScale, tailScale, tailScale);
  }
  if (!monster.isTailBroken) removeSeveredTail();
}

/** 斷尾瞬間：把被切離的尾段複製成獨立物件，拋飛後落在地面。 */
function spawnSeveredTail() {
  if (monsterRig.tailEndPieces.length === 0) return;
  removeSeveredTail();
  monsterGroup.updateWorldMatrix(true, true);
  const anchor = monsterRig.tailEndPieces[0].getWorldPosition(new THREE.Vector3());
  const group = new THREE.Group();
  group.position.copy(anchor);
  monsterRig.tailEndPieces.forEach((piece) => {
    const clone = piece.clone();
    clone.material = piece.material.clone();
    if (clone.material.emissive && clone.material.userData?.baseEmissive) {
      clone.material.emissive.copy(clone.material.userData.baseEmissive);
      clone.material.emissiveIntensity = clone.material.userData.baseEmissiveIntensity ?? 1;
    }
    clone.visible = true;
    piece.matrixWorld.decompose(clone.position, clone.quaternion, clone.scale);
    clone.position.sub(anchor);
    group.add(clone);
  });
  scene.add(group);
  const yaw = monsterGroup.rotation.y;
  severedTail = {
    group,
    velocity: new THREE.Vector3(-Math.sin(yaw) * 5.5, 7.5, -Math.cos(yaw) * 5.5),
    landed: false
  };
}

function updateSeveredTail(dt) {
  if (!severedTail || severedTail.landed) return;
  const { group, velocity } = severedTail;
  velocity.y -= 24 * dt;
  group.position.addScaledVector(velocity, dt);
  group.rotation.x += 3.2 * dt;
  if (group.position.y <= 0.55 && velocity.y < 0) {
    group.position.y = 0.55;
    group.rotation.x = 0;
    group.rotation.z = 0.1;
    clampToArena(group.position, ARENA.radius + 2);
    severedTail.landed = true;
    particleSystem.spawnHitSparks(group.position, 10, false);
    audio.playFootstep(true);
  }
}

/* ---------- 狩獵狀態的重設、存檔與讀取 ---------- */
function resetHuntState() {
  clearTimeout(questClearTimer);
  questClearTimer = 0;
  resetInputState();
  Object.assign(player, {
    hp: player.maxHp,
    stamina: player.maxStamina,
    sharpness: 90,
    potions: player.maxPotions,
    state: 'idle',
    comboStep: 0,
    timer: 0,
    actionDuration: 0,
    invincible: 0,
    chargeTime: 0,
    isCharging: false,
    chargeLevel: 1,
    comboTimer: 0,
    hasHitThisSwing: false,
    pendingHeal: 0,
    sharpenStrokes: 0,
    sharpenFlashTimer: 0,
    focusTimer: 0,
    technique: null,
    techniqueHitIndex: 0,
    techniqueIsSecret: false,
    heavyVariant: null,
    chargeStartTime: 0,
    secretCooldown: 0,
    vy: 0,
    jumpsUsed: 0,
    jumpStartedAt: -Infinity,
    evadeKind: null,
    flipTimer: 0,
    airSlashStep: 0,
    airSlashes: 0,
    airComboTimer: 0,
    plungePhase: 'windup',
    plungeHeight: 0
  });
  player.knockback.set(0, 0, 0);
  player.airVelocity.set(0, 0, 0);
  resetChain();
  comboHistory.length = 0;
  bufferedActions.length = 0;
  lastSecretProgress = 0;

  Object.assign(monster, {
    hp: monster.maxHp,
    state: 'chase',
    timer: 1.5,
    isEnraged: false,
    enrageTimer: 0,
    hasDealtDamage: false,
    staggerBuildUp: 0,
    hitFlashTimer: 0,
    headHp: partMaxHpFor(huntVariant, 'head'),
    isHeadBroken: false,
    tailHp: partMaxHpFor(huntVariant, 'tail'),
    isTailBroken: false,
    hasRoared25: false,
    hasRoared60: false,
    chainCharges: 0,
    stepPhase: 0,
    airborne: false,
    airTime: 0,
    groundTime: 0,
    airDamage: 0,
    flapPhase: 0,
    fallSpeed: 0,
    orbsLeft: 0,
    rollAngle: 0,
    rumbleTimer: 0
  });
  monster.recentAttacks.length = 0;
  clearSpikes();
  leapMarker.visible = false;
  resetMonsterPose();
  resetHuntAudio();
  Object.assign(hunt, normalizeQuestProgress());

  eyeLightL.intensity = 0;
  eyeLightR.intensity = 0;
  monsterGroup.position.set(0, 0, -12);
  monsterGroup.rotation.set(0, 0, 0);
  hunterGroup.position.set(0, 0, 22);
  hunterGroup.rotation.set(0, Math.PI, 0);
  cameraBaseY = 0;
  if (hunterVisual) hunterVisual.rotation.y = 0;
  lastMonsterEmissive = -1;
  lastWeaponEmissive = -1;
  lastBodyEmissive = -1;
  setMonsterEmissive(0x000000);
  setWeaponEmissive(0x000000);
  setHunterBodyEmissive(0x000000);
  syncMonsterPartBreakVisuals();

  hitstopTimer = 0;
  screenShakeTimer = 0;
  slowMotionTimer = 0;
  timeScale = 1;
  finishOutcome = null;
  setLockOn(false);
  cameraYaw = 0;
  cameraPitch = 0.35;
  cameraDistance = 18;
  hud.clearTransient();
}

function applySaveState(save) {
  if (!save || save.player.hp <= 0 || save.monster.hp <= 0) return false;
  applyHuntVariant(save.variant);
  resetHuntState();
  player.hp = Math.min(player.maxHp, save.player.hp);
  player.stamina = save.player.stamina;
  player.sharpness = save.player.sharpness;
  player.potions = Math.min(player.maxPotions, save.player.potions);
  monster.hp = Math.min(monster.maxHp, save.monster.hp);
  monster.headHp = save.monster.headHp;
  monster.tailHp = save.monster.tailHp;
  monster.isHeadBroken = save.monster.isHeadBroken;
  monster.isTailBroken = save.monster.isTailBroken;
  monster.hasRoared60 = Boolean(save.monster.hasRoared60);
  monster.hasRoared25 = Boolean(save.monster.hasRoared25);
  Object.assign(hunt, normalizeQuestProgress(save.quest));
  hunt.elapsed = Math.min(hunt.elapsed, QUEST_TIME_LIMIT_SECONDS - 30);
  hunterGroup.position.set(save.player.position.x, 0, save.player.position.z);
  monsterGroup.position.set(save.monster.position.x, 0, save.monster.position.z);
  // 舊版存檔的位置可能落在現在的獵場邊界之外
  clampToArena(hunterGroup.position, ARENA.radius);
  clampToArena(monsterGroup.position, ARENA.monsterRadius);
  cameraYaw = save.camera.yaw;
  cameraPitch = save.camera.pitch;
  equipWeapon(save.equipment?.weaponMode);
  syncMonsterPartBreakVisuals();
  return true;
}

function buildSaveState() {
  return createSaveState({
    player,
    monster,
    hunterPosition: hunterGroup.position,
    monsterPosition: monsterGroup.position,
    camera: { yaw: cameraYaw, pitch: cameraPitch },
    stats: gameStats,
    weaponMode,
    quest: hunt,
    variant: huntVariant
  });
}

function describeSave(save) {
  const monsterPercent = Math.max(1, Math.round((save.monster.hp / monsterMaxHpFor(save.variant)) * 100));
  const remaining = formatQuestClock(QUEST_TIME_LIMIT_SECONDS - save.quest.elapsed);
  return `獵人 ${Math.ceil(save.player.hp)}｜目標 ${monsterPercent}%｜剩餘 ${remaining}`;
}

function refreshMenuState() {
  const save = readSave(saveStorage);
  menus.setTitleState({
    hasSave: Boolean(save),
    saveSummary: save ? describeSave(save) : '',
    stats: gameStats,
    records
  });
  menus.setPauseState({
    remainingSeconds: remainingQuestSeconds(),
    weaponMode,
    hasSave: Boolean(save),
    intel: { ...describeVariant(), equippedCharm: getCharm(huntVariant.charm) }
  });
  if (!save) menus.setSaveStatus('尚無存檔');
}

function saveProgress() {
  if (phase !== 'paused' || player.hp <= 0 || monster.hp <= 0) {
    menus.setSaveStatus('目前無法儲存');
    return;
  }
  const saved = writeSave(saveStorage, buildSaveState());
  refreshMenuState();
  menus.setSaveStatus(saved
    ? `已儲存（${new Date().toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit' })}）`
    : '瀏覽器拒絕存檔');
}

function loadProgress() {
  if (!applySaveState(readSave(saveStorage))) {
    menus.setSaveStatus('沒有可讀取的有效存檔');
    return;
  }
  menus.showOnly(null);
  setPhase('hunting');
  hud.toast('已讀取狩獵進度', { icon: 'info' });
}

function clearProgress() {
  const removed = removeSave(saveStorage);
  refreshMenuState();
  menus.setSaveStatus(removed ? '存檔已清除' : '無法清除存檔');
}

/* ---------- 畫面流程 ---------- */
function onAssetsReady() {
  resetHuntState();
  refreshMenuState();
  setPhase('title');
  menus.showOnly('title');
  music.play('title');
}

function beginIntro(eyebrow) {
  menus.showOnly(null);
  setPhase('intro');
  introTimer = 2.4;
  hintsCollapseTimer = 14;
  hud.setHintsCollapsed(false);
  hud.callout({
    eyebrow,
    title: species.questName,
    sub: `${monsterVariant.id === 'standard' ? '' : `${monsterVariant.label}・`}討伐　${species.name}`,
    duration: 2500
  });
  audio.playQuestStart();
  music.play('hunt', { intensity: 1 });
}

function startHunt(weapon, charm) {
  if (charm !== undefined) huntVariant.charm = getCharm(charm) ? charm : null;
  applyHuntVariant(huntVariant);
  resetHuntState();
  equipWeapon(weapon);
  beginIntro('QUEST START');
}

function continueHunt() {
  if (!applySaveState(readSave(saveStorage))) {
    refreshMenuState();
    return;
  }
  beginIntro('QUEST RESUMED');
}

function pauseHunt() {
  if (phase !== 'hunting') return;
  resetInputState();
  setPhase('paused');
  refreshMenuState();
  menus.showOnly('pause');
  audio.playUiConfirm();
}

function resumeHunt() {
  if (phase !== 'paused') return;
  menus.showOnly(null);
  setPhase('hunting');
}

function returnToTitle() {
  resetVariantPreview();
  resetHuntState();
  equipWeapon(weaponMode);
  refreshMenuState();
  setPhase('title');
  menus.showOnly('title');
  music.play('title');
}

function finishHunt(victory, reason) {
  if (phase !== 'hunting') return;
  setPhase('finishing');
  finishOutcome = { victory, reason };
  finishTimer = victory ? 3.6 : 2.8;
  timeScale = victory ? 0.2 : 0.55;
  resetInputState();
  setLockOn(false);
  gameStats.hunts += 1;
  if (victory) gameStats.victories += 1;
  else gameStats.defeats += 1;
  writeStats(saveStorage, gameStats);

  clearTimeout(questClearTimer);
  questClearTimer = 0;

  clearSpikes();
  leapMarker.visible = false;
  if (victory) {
    monster.state = 'dead';
    monster.timer = 0;
    monster.isEnraged = false;
    monster.airborne = false;
    resetMonsterPose();
    eyeLightL.intensity = 0;
    eyeLightR.intensity = 0;
    audio.playRoar();
    music.stop();
    questClearTimer = setTimeout(() => {
      questClearTimer = 0;
      music.play('victory');
    }, 900);
    hud.callout({ eyebrow: 'TARGET SLAIN', title: '討伐完成', sub: species.name, duration: 3300 });
  } else {
    music.play('defeat');
    hud.callout({
      eyebrow: 'QUEST FAILED',
      title: reason === 'timeout' ? '時間結束' : '力盡倒下',
      tone: 'danger',
      duration: 2600
    });
  }
}

function presentResult() {
  const { victory, reason } = finishOutcome;
  const rank = evaluateHuntRank({ victory, elapsedSeconds: hunt.elapsed, damageTaken: hunt.damageTaken });
  let isNewBestTime = false;
  if (victory) {
    const merged = mergeHuntRecord(records, { elapsedSeconds: hunt.elapsed, rank, species: species.id });
    records = merged.records;
    isNewBestTime = merged.isNewBestTime;
    writeRecords(saveStorage, records);
  }
  const partsBroken = Number(monster.isHeadBroken) + Number(monster.isTailBroken);
  const rows = [
    { label: victory ? '討伐時間' : '經過時間', value: formatQuestClock(hunt.elapsed) },
    { label: '造成傷害', value: String(hunt.damageDealt) },
    { label: '命中次數', value: String(hunt.hits), unit: '次' },
    { label: '弱點命中', value: String(hunt.weakpointHits), unit: '次' },
    { label: '最大單擊', value: String(hunt.maxHit) },
    { label: '部位破壞', value: `${partsBroken} / 2`, tone: partsBroken === 2 ? 'good' : '' },
    { label: '承受傷害', value: String(hunt.damageTaken), tone: hunt.damageTaken === 0 ? 'good' : (hunt.damageTaken >= 80 ? 'bad' : '') },
    { label: '回復藥使用', value: String(hunt.potionsUsed), unit: '瓶' },
    { label: '最高連擊', value: String(hunt.maxChain), unit: '連', tone: hunt.maxChain >= 20 ? 'good' : '' },
    { label: '空中命中', value: String(hunt.aerialHits), unit: '次' },
    { label: '連技發動', value: String(hunt.combosUsed), unit: '次' },
    { label: '秘傳奧義', value: String(hunt.secretsUsed), unit: '次', tone: hunt.secretsUsed > 0 ? 'good' : '' }
  ];
  const recordItems = [
    ['累計 ', { tag: 'b', text: String(gameStats.victories) }, ' 勝 ', { tag: 'b', text: String(gameStats.defeats) }, ' 敗']
  ];
  const speciesBest = records.species?.[species.id]?.bestTimeSeconds ?? null;
  if (speciesBest !== null) {
    recordItems.push([`${species.name}最快 `, { tag: 'b', text: formatQuestClock(speciesBest) }]);
  }
  const monsterLabel = monsterVariant.id === 'standard' ? '' : `${monsterVariant.label}・`;
  const reasonText = victory
    ? `成功討伐${monsterLabel}${species.name}`
    : (reason === 'timeout' ? '未能在時限內完成討伐' : '獵人體力耗盡，被迫撤退');
  setPhase('result');
  menus.showResult({
    victory,
    reason: reasonText,
    rank,
    rows,
    recordItems,
    isNewBestTime
  });
}

function handleMenuCommand(command, detail) {
  switch (command) {
    case 'quest-open':
      rollHuntVariant();
      break;
    case 'reroll':
      audio.playDice();
      rollHuntVariant();
      break;
    case 'charm':
      if (huntVariant.charmChoices.includes(detail.charm)) huntVariant.charm = detail.charm;
      break;
    case 'species':
      chooseSpecies(detail.species);
      break;
    case 'quest-back':
      resetVariantPreview();
      break;
    case 'depart':
      startHunt(detail.weapon, detail.charm);
      break;
    case 'continue':
      continueHunt();
      break;
    case 'resume':
      resumeHunt();
      break;
    case 'save':
      saveProgress();
      break;
    case 'load':
      menus.confirm({
        title: '讀取進度',
        text: '讀取存檔會捨棄目前這場狩獵的進度，確定要讀取嗎？',
        confirmLabel: '讀取'
      }).then((accepted) => {
        if (accepted) loadProgress();
      });
      break;
    case 'abandon':
      menus.confirm({
        title: '放棄任務',
        text: '確定要放棄任務並返回標題嗎？未儲存的進度將會遺失。',
        confirmLabel: '放棄任務'
      }).then((accepted) => {
        if (accepted) returnToTitle();
      });
      break;
    case 'retry':
      startHunt(weaponMode);
      break;
    case 'to-title':
      returnToTitle();
      break;
    case 'clear-save':
      menus.confirm({
        title: '清除存檔',
        text: '確定要刪除已儲存的狩獵進度嗎？狩獵紀錄與設定不會受到影響。',
        confirmLabel: '清除'
      }).then((accepted) => {
        if (accepted) clearProgress();
      });
      break;
    default:
      break;
  }
}

const upAxis = new THREE.Vector3(0, 1, 0);
const forwardAxis = new THREE.Vector3(0, 0, 1);
const tempVectors = {
  moveInput: new THREE.Vector3(),
  moveVector: new THREE.Vector3(),
  forward: new THREE.Vector3(),
  toBoss: new THREE.Vector3(),
  toHunter: new THREE.Vector3(),
  hitCenter: new THREE.Vector3(),
  headWorld: new THREE.Vector3(),
  tailWorld: new THREE.Vector3(),
  screen: new THREE.Vector3(),
  targetCamera: new THREE.Vector3(),
  lookTarget: new THREE.Vector3()
};

/* ==============================================================
   5. 操作輸入監聽 (Controls & Keyboard / Mouse / Touch)
   ============================================================== */
const keys = Object.create(null);
let isRightMouseDown = false;
let cameraYaw = 0;
let cameraPitch = 0.35;
let cameraDistance = 18;
let titleOrbit = 2.5;
// 跳躍時鏡頭只跟上一部分高度並平滑移動，避免畫面上下晃動
let cameraBaseY = 0;

const canvas = renderer.domElement;
const lockButton = document.querySelector('#touch-controls [data-action="lock"]');

function setInputMode(mode) {
  if (document.body.dataset.input !== mode) document.body.dataset.input = mode;
}
if (window.matchMedia && window.matchMedia('(pointer: coarse)').matches) setInputMode('touch');

function rotateCamera(deltaX, deltaY, scale) {
  if (phase !== 'hunting') return;
  const sensitivity = scale * settings.cameraSensitivity;
  if (!isLockOn) cameraYaw -= deltaX * sensitivity;
  cameraPitch = Math.max(0.1, Math.min(1.2, cameraPitch + deltaY * sensitivity * 0.75));
}

window.addEventListener('keydown', (e) => {
  audio.init();
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  setInputMode('keyboard');
  const k = e.key.toLowerCase();
  if (phase === 'paused' && k === 'p' && !e.repeat && !menus.hasDialog()) {
    e.preventDefault();
    audio.playUiBack();
    resumeHunt();
    return;
  }
  if (menus.isOpen()) {
    menus.handleKey(e);
    return;
  }
  if (phase !== 'hunting') return;
  if (k === 'escape' || k === 'p') {
    e.preventDefault();
    if (!e.repeat) pauseHunt();
    return;
  }
  if (k === ' ' || k === 'tab') e.preventDefault();
  keys[k] = true;
  if (e.repeat) return;
  if (k === ' ') requestAction('dodge');
  else if (k === 'j') requestAction('light');
  else if (k === 'k') requestAction('charge');
  else if (k === 'l') requestAction('jump');
  else if (k === 'e') usePotion();
  else if (k === 'r') useSharpen();
  else if (k === '1') setWeaponMode('greatsword');
  else if (k === '2') setWeaponMode('dualblades');
  else if (k === 'tab' || k === 'f') toggleLockOn();
  else if (k === 'h') toggleHints();
});

window.addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  keys[k] = false;
  if (k === 'k') {
    if (player.isCharging) releaseCharge();
    else releaseBufferedCharge();
  }
});

// 滑鼠改以 pointerType === 'mouse' 過濾，避免觸控合成 mousedown 誤觸斬擊。
canvas.addEventListener('pointerdown', (e) => {
  audio.init();
  if (e.pointerType !== 'mouse') return;
  setInputMode('keyboard');
  if (phase !== 'hunting') return;
  if (e.button === 0 && !player.isCharging) requestAction('light');
  if (e.button === 2) isRightMouseDown = true;
});
window.addEventListener('pointerup', (e) => {
  if (e.pointerType === 'mouse' && e.button === 2) isRightMouseDown = false;
});
window.addEventListener('pointercancel', (e) => {
  if (e.pointerType === 'mouse') isRightMouseDown = false;
});
window.addEventListener('pointermove', (e) => {
  if (e.pointerType !== 'mouse' || !isRightMouseDown) return;
  rotateCamera(e.movementX, e.movementY, 0.004);
});
canvas.addEventListener('wheel', (e) => {
  if (phase !== 'hunting') return;
  e.preventDefault();
  cameraDistance = THREE.MathUtils.clamp(cameraDistance + Math.sign(e.deltaY) * 1.2, 11, 24);
}, { passive: false });
window.addEventListener('contextmenu', (e) => e.preventDefault());
window.addEventListener('pointerdown', (e) => {
  audio.init();
  if (e.pointerType === 'touch') setInputMode('touch');
  else if (e.pointerType === 'mouse') setInputMode('keyboard');
}, { capture: true });

const touch = createTouchControls({
  surface: canvas,
  isHunting: () => phase === 'hunting',
  onAction: (action) => {
    if (action === 'light') requestAction('light');
    else if (action === 'dodge') requestAction('dodge');
    else if (action === 'charge') requestAction('charge');
    else if (action === 'jump') requestAction('jump');
    else if (action === 'lock') toggleLockOn();
  },
  onActionEnd: (action) => {
    if (action !== 'charge') return;
    if (player.isCharging) releaseCharge();
    else releaseBufferedCharge();
  },
  onLook: (deltaX, deltaY) => rotateCamera(deltaX, deltaY, 0.0058)
});

function applySettings() {
  writeSettings(saveStorage, settings);
  audio.setMasterVolume(settings.masterVolume);
  audio.setMusicVolume(settings.musicVolume);
  audio.setSfxVolume(settings.sfxVolume);
  hud.applySettings(settings);
  touch.refreshLayout();
  world.applyGraphicsQuality();
  needsStaticRender = true;
}

// HUD 上可點擊的元件；點完立刻移除焦點，避免空白鍵（翻滾）又觸發一次按鈕。
const bindHudButton = (id, handler) => {
  document.getElementById(id)?.addEventListener('click', (event) => {
    event.currentTarget.blur();
    handler();
  });
};
bindHudButton('weapon-emblem', () => setWeaponMode(weaponMode === 'greatsword' ? 'dualblades' : 'greatsword'));
bindHudButton('slot-potion', usePotion);
bindHudButton('slot-whetstone', useSharpen);
bindHudButton('pause-button', pauseHunt);
bindHudButton('hints-toggle', toggleHints);

function resetInputState() {
  for (const key of Object.keys(keys)) keys[key] = false;
  isRightMouseDown = false;
  bufferedActions.length = 0;
  touch.reset();
  if (player.isCharging) {
    player.isCharging = false;
    player.chargeTime = 0;
    player.chargeLevel = 1;
    player.state = 'idle';
  }
}

window.addEventListener('blur', resetInputState);
document.addEventListener('visibilitychange', () => {
  audio.setHidden(document.hidden);
  if (!document.hidden) return;
  resetInputState();
  // 切到其他分頁時自動暫停，回來不會發現獵人已經倒地
  if (phase === 'hunting') pauseHunt();
});

function setLockOn(active) {
  isLockOn = active;
  if (lockButton) lockButton.setAttribute('aria-pressed', String(active));
  hud.lockOnChanged(active);
}

function toggleLockOn() {
  if (phase !== 'hunting' || monster.state === 'dead') return;
  setLockOn(!isLockOn);
  audio.playLockOn(isLockOn);
}

function toggleHints() {
  hintsCollapseTimer = 0;
  hud.setHintsCollapsed(!hud.areHintsCollapsed());
}

/* ==============================================================
   6. 獵人招式與動作機制 (Combos, Dodges, Items)
   ============================================================== */
function denyStamina() {
  hud.denyStamina();
  audio.playUiDeny();
}

/** 出招或翻滾前先決定面向：鎖定時朝向魔物，否則沿著目前的移動輸入。 */
function faceActionDirection(preferTarget) {
  if (preferTarget && isLockOn) {
    const toBoss = tempVectors.toBoss.subVectors(monsterGroup.position, hunterGroup.position);
    if (toBoss.lengthSq() > 0.01) hunterGroup.rotation.y = Math.atan2(toBoss.x, toBoss.z);
    return;
  }
  if (moveInputForVisual.x * moveInputForVisual.x + moveInputForVisual.z * moveInputForVisual.z > 0.01) {
    hunterGroup.rotation.y = Math.atan2(moveInputForVisual.x, moveInputForVisual.z);
  }
}

/* ---------- 輸入緩衝與連技紀錄 ---------- */
const isChargeHeld = () => Boolean(keys.k) || touch.isHeld('charge');

/** 所有出招輸入的入口：待機時立刻執行，動作中則暫存一小段時間，動作結束就接上。 */
function requestAction(type) {
  if (phase !== 'hunting') return;
  if (player.state === 'idle' || player.state === 'airborne') {
    performAction(type);
    return;
  }
  const bufferable = player.state === 'attack_light' || player.state === 'attack_heavy'
    || player.state === 'dodge' || player.state === 'technique' || player.state === 'air_slash';
  if (!bufferable) return;
  const entry = { type, expires: hunt.elapsed + INPUT_BUFFER_SECONDS + Math.max(0, player.timer) };
  if (bufferedActions.length >= INPUT_BUFFER_LIMIT) bufferedActions[bufferedActions.length - 1] = entry;
  else bufferedActions.push(entry);
}

/** 動作中就放開蓄力鍵：輪到它時直接打出未蓄力的重斬（與待機時輕點蓄力鍵相同）。 */
function releaseBufferedCharge() {
  bufferedActions.forEach((entry) => {
    if (entry.type === 'charge') entry.released = true;
  });
}

function performAction(type) {
  if (player.state === 'airborne') {
    // 空中：斬擊變成空中斬、蓄力鍵變成下落斬、跳躍鍵是二段跳；不能翻滾
    if (type === 'light') startAirSlash();
    else if (type === 'charge') startPlunge();
    else if (type === 'jump') triggerJump();
    return;
  }
  if (type === 'light') handleLightAttack();
  else if (type === 'dodge') triggerDodge();
  else if (type === 'charge') startCharge();
  else if (type === 'jump') triggerJump();
}

/** 回到待機時，執行仍在有效期限內的緩衝輸入。 */
function consumeBufferedAction() {
  while (bufferedActions.length > 0 && (player.state === 'idle' || player.state === 'airborne')) {
    const { type, expires, released = false } = bufferedActions.shift();
    if (hunt.elapsed > expires) continue;
    performAction(type);
    // 蓄力鍵已經放開：開始蓄力後立刻放出重斬
    if (type === 'charge' && player.isCharging && (released || !isChargeHeld())) releaseCharge();
    // 下一個暫存輸入從這個動作結束時重新計時
    if (bufferedActions.length > 0) {
      bufferedActions[0].expires = Math.max(
        bufferedActions[0].expires,
        hunt.elapsed + Math.max(0, player.timer) + INPUT_BUFFER_SECONDS
      );
    }
    break;
  }
}

function recordToken(token, start, end) {
  pushToken(comboHistory, { token, start, end });
}

const secretReady = () => player.secretCooldown <= 0;

/** 依這次輸入查詢要觸發的連技（秘傳奧義優先）。 */
function findCombo(token, startTime) {
  return matchCombo({
    history: comboHistory,
    token,
    now: startTime,
    weapon: weaponMode,
    secret: huntVariant.secret,
    secretReady: secretReady()
  });
}

/** 開始施放連技或秘傳奧義（state = 'technique'）。 */
function startTechnique(definition, { secret = false, name = definition.label || definition.name } = {}) {
  player.state = 'technique';
  player.technique = definition;
  player.techniqueIsSecret = secret;
  player.techniqueHitIndex = 0;
  player.timer = definition.duration;
  player.actionDuration = definition.duration;
  player.hasHitThisSwing = false;
  player.comboTimer = 0;
  player.comboStep = 0;
  comboHistory.length = 0;
  lastSecretProgress = 0;
  faceActionDirection(true);
  if (secret) {
    player.secretCooldown = (definition.cooldown || 20) * charmMods.secretCooldown;
    hunt.secretsUsed += 1;
    audio.playTechnique('secret');
    hud.technique({ name, secret: true });
    triggerScreenShake(0.4, 0.2);
  } else {
    hunt.combosUsed += 1;
    audio.playTechnique(definition.sfx || 'whirl');
    hud.technique({ name, secret: false });
  }
}

/** 招式需要的耐力不足時拒絕出招。 */
function spendStamina(cost) {
  if (player.stamina < cost) {
    denyStamina();
    return false;
  }
  player.stamina -= cost;
  return true;
}

function triggerDodge() {
  if (phase !== 'hunting' || player.state !== 'idle') return;
  if (player.stamina < DODGE_COST) {
    denyStamina();
    return;
  }
  player.stamina -= DODGE_COST;
  player.state = 'dodge';
  player.timer = 0.44;
  player.actionDuration = 0.44;
  player.invincible = 0.38 + charmMods.dodgeInvincible; // 翻滾無敵幀
  faceActionDirection(false);
  audio.playRoll();
  recordToken('D', hunt.elapsed, hunt.elapsed + player.actionDuration);
}

/* ---------- 跳躍、二段跳、空中斬與下落斬 ---------- */

/** 地面上起跳；空中再按一次是二段跳（起跳瞬間有短暫無敵，並前空翻）。 */
function triggerJump() {
  if (phase !== 'hunting') return;
  if (player.state === 'idle') {
    if (!spendStamina(JUMP.cost)) return;
    // 保留起跳時的移動方向與速度，空中還能再微調
    player.airVelocity.set(moveInputForVisual.x, 0, moveInputForVisual.z).multiplyScalar(player.speed);
    player.vy = JUMP.velocity;
    player.jumpsUsed = 1;
    player.airSlashes = 0;
    player.airSlashStep = 0;
    player.state = 'airborne';
    player.jumpStartedAt = hunt.elapsed;
    comboHistory.length = 0;
    audio.playJump(false);
    return;
  }
  if (player.state !== 'airborne' || player.jumpsUsed >= 2) return;
  if (!spendStamina(JUMP.doubleCost)) return;
  player.vy = JUMP.doubleVelocity;
  player.jumpsUsed = 2;
  player.airSlashes = 0;
  player.airSlashStep = 0;
  player.jumpStartedAt = hunt.elapsed;
  player.invincible = Math.max(player.invincible, JUMP.doubleInvincible + charmMods.dodgeInvincible * 0.5);
  player.evadeKind = 'jump';
  player.flipTimer = 0.42;
  faceActionDirection(false);
  if (moveInputForVisual.x * moveInputForVisual.x + moveInputForVisual.z * moveInputForVisual.z > 0.01) {
    player.airVelocity.set(moveInputForVisual.x, 0, moveInputForVisual.z).multiplyScalar(player.speed);
  }
  audio.playJump(true);
  particleSystem.spawnShockwave(hunterGroup.position, 3.2, 0xbfe4ff);
}

/** 空中斬：最多三段，第三段是迴旋斬；每段都讓身體稍微浮起，延長滯空時間。 */
function startAirSlash() {
  if (player.state !== 'airborne' || player.airSlashes >= JUMP.maxAirSlashes) return;
  const profile = WEAPON_PROFILES[weaponMode];
  if (!spendStamina(profile.lightCost)) return;
  player.airSlashStep = player.airComboTimer > 0 ? Math.min(AIR_SLASHES.length - 1, player.airSlashStep + 1) : 0;
  const slash = AIR_SLASHES[player.airSlashStep];
  player.airSlashes += 1;
  player.state = 'air_slash';
  player.timer = slash.duration;
  player.actionDuration = slash.duration;
  player.hasHitThisSwing = false;
  player.vy = Math.max(player.vy, slash.lift);
  faceActionDirection(true);
  audio.playSlash(slash.spin === true);
}

/** 下落斬：在空中短暫停頓後急速下墜，著地時震出一圈衝擊。 */
function startPlunge() {
  if (player.state !== 'airborne') return;
  if (!spendStamina(JUMP.plungeCost)) return;
  player.state = 'plunge';
  player.plungePhase = 'windup';
  player.timer = 0.14;
  player.actionDuration = 0.14;
  player.vy = 0;
  player.hasHitThisSwing = false;
  player.plungeHeight = hunterGroup.position.y;
  player.airVelocity.multiplyScalar(0.2);
  faceActionDirection(true);
  audio.playPlunge();
}

/** 落地：一般落地直接回到待機；下落斬著地有震波與短暫硬直。 */
function landHunter() {
  const wasPlunging = player.state === 'plunge';
  hunterGroup.position.y = 0;
  player.vy = 0;
  player.jumpsUsed = 0;
  player.airSlashes = 0;
  player.flipTimer = 0;
  player.airVelocity.set(0, 0, 0);
  if (hunterVisual) hunterVisual.rotation.y = 0;
  if (!wasPlunging) {
    player.state = 'idle';
    setWeaponEmissive(0x000000);
    audio.playLand(false);
    return;
  }
  player.state = 'land';
  player.timer = 0.32;
  player.actionDuration = 0.32;
  resolvePlungeImpact();
}

/** 下落斬著地：震波範圍內的魔物受到傷害；砸中潛地中的岩鑽甲龍會把牠震出地面。 */
function resolvePlungeImpact() {
  const position = hunterGroup.position;
  const fallBonus = 1 + Math.min(0.6, player.plungeHeight * 0.08);
  audio.playPlungeImpact();
  triggerScreenShake(0.75, 0.3);
  particleSystem.spawnShockwave(position, JUMP.plungeRadius * 2.6, 0xffd27a);
  particleSystem.spawnHitSparks(tempVectors.hitCenter.set(position.x, 0.4, position.z), 12, true, 0xc9a26a);
  if (isMonsterUnderground() && species.burrow) {
    const dx = position.x - monsterGroup.position.x;
    const dz = position.z - monsterGroup.position.z;
    if (Math.hypot(dx, dz) < species.burrow.quakeRadius * monsterVariant.scale) forceMonsterOutOfGround();
  }
  if (player.hasHitThisSwing) return;
  const profile = WEAPON_PROFILES[weaponMode];
  const baseDamage = profile.heavyDamageMin + Math.random() * (profile.heavyDamageMax - profile.heavyDamageMin);
  applyStrike({
    x: position.x,
    z: position.z,
    radius: JUMP.plungeRadius,
    bottom: 0,
    top: 2.2,
    baseDamage: baseDamage * 0.9,
    isHeavy: true,
    comboMultiplier: fallBonus,
    staggerBonus: 30,
    sparkColor: 0xffd27a
  });
}

function handleLightAttack() {
  const profile = WEAPON_PROFILES[weaponMode];
  if (phase !== 'hunting' || player.state !== 'idle') return;
  const now = hunt.elapsed;
  const combo = findCombo('L', now);
  if (combo?.kind === 'secret') {
    if (!spendStamina(SECRET_STAMINA_COST)) return;
    startTechnique(secretTechnique, { secret: true });
    return;
  }
  if (combo?.route.technique) {
    const technique = TECHNIQUES[combo.route.technique];
    if (!spendStamina(technique.staminaCost)) return;
    startTechnique(technique, { name: combo.route.name });
    return;
  }
  if (!spendStamina(profile.lightCost)) return;
  player.comboStep = nextComboStep(player.comboStep, player.comboTimer > 0);
  player.comboTimer = profile.lightDuration + 0.45;
  player.state = 'attack_light';
  player.timer = profile.lightDuration;
  player.actionDuration = profile.lightDuration;
  player.hasHitThisSwing = false;
  faceActionDirection(true);
  audio.playSlash(false);
  recordToken('L', now, now + profile.lightDuration);
}

function startCharge() {
  const profile = WEAPON_PROFILES[weaponMode];
  if (phase !== 'hunting' || player.state !== 'idle') return;
  if (player.stamina < profile.chargeCost) {
    denyStamina();
    return;
  }
  player.isCharging = true;
  player.chargeTime = 0;
  player.chargeStartTime = hunt.elapsed;
  player.state = 'charging';
  // 大劍「會心反擊」：精準迴避後按住重斬，直接進入第三段蓄力
  const combo = findCombo('H', hunt.elapsed);
  if (combo?.kind === 'route' && combo.route.heavy && HEAVY_VARIANTS[combo.route.heavy].startFullCharge) {
    player.chargeTime = 1.12;
    audio.playTechnique('counter');
    hud.technique({ name: combo.route.name, secret: false });
  }
  player.chargeLevel = getChargeLevel(player.chargeTime);
  faceActionDirection(true);
}

function releaseCharge() {
  if (phase !== 'hunting' || !player.isCharging) return;
  const profile = WEAPON_PROFILES[weaponMode];
  player.isCharging = false;
  const startTime = player.chargeStartTime;
  const combo = findCombo('H', startTime);

  if (combo?.kind === 'secret' && player.stamina >= SECRET_STAMINA_COST) {
    player.stamina -= SECRET_STAMINA_COST;
    player.chargeLevel = 1;
    startTechnique(secretTechnique, { secret: true });
    return;
  }
  if (combo?.kind === 'route' && combo.route.technique) {
    const technique = TECHNIQUES[combo.route.technique];
    player.stamina = Math.max(0, player.stamina - technique.staminaCost);
    player.chargeLevel = 1;
    startTechnique(technique, { name: combo.route.name });
    return;
  }

  player.stamina = Math.max(0, player.stamina - profile.chargeCost);
  player.state = 'attack_heavy';
  player.timer = profile.heavyDuration;
  player.actionDuration = profile.heavyDuration;
  player.hasHitThisSwing = false;
  player.heavyVariant = null;
  if (combo?.kind === 'route' && combo.route.heavy) {
    const variant = HEAVY_VARIANTS[combo.route.heavy];
    player.heavyVariant = variant;
    player.chargeLevel = Math.min(3, player.chargeLevel + variant.chargeBonus);
    if (!variant.startFullCharge) {
      audio.playTechnique('power');
      hud.technique({ name: variant.label, secret: false });
    }
    hunt.combosUsed += 1;
    comboHistory.length = 0;
  } else {
    recordToken('H', startTime, hunt.elapsed + profile.heavyDuration);
  }
  audio.playSlash(true);
}

function usePotion() {
  if (phase !== 'hunting' || player.state !== 'idle') return;
  if (player.potions <= 0 || player.hp >= player.maxHp) {
    hud.denyItem('potion');
    audio.playUiDeny();
    return;
  }
  // 喝藥需要時間：體力在動作期間逐步回復，途中被擊中就會中斷
  player.state = 'potion';
  player.timer = 1.25;
  player.actionDuration = 1.25;
  player.potions--;
  player.pendingHeal = POTION_HEAL;
  hunt.potionsUsed += 1;
  comboHistory.length = 0;
  audio.playHeal();
  hud.itemUsed('potion');
}

function useSharpen() {
  if (phase !== 'hunting' || player.state !== 'idle') return;
  if (player.sharpness >= 100) {
    hud.denyItem('whetstone');
    audio.playUiDeny();
    return;
  }
  // 磨刀要磨完三下才會生效，挑魔物喘息的空檔再磨
  player.state = 'sharpen';
  player.timer = 1.5;
  player.actionDuration = 1.5;
  player.sharpenStrokes = 0;
  player.sharpenFlashTimer = 0;
  comboHistory.length = 0;
  hud.itemUsed('whetstone');
}

function getCurrentSharpness() {
  return getSharpnessLevel(player.sharpness, SHARPNESS_LEVELS);
}

function triggerHitstop(duration = 0.08) {
  hitstopTimer = duration;
}

function triggerScreenShake(intensity = 0.5, duration = 0.25) {
  screenShakeIntensity = intensity * settings.cameraShake;
  screenShakeTimer = duration;
}

/** 世界座標 → 螢幕像素；點落在鏡頭後方時回傳 false。 */
function projectToScreen(position, heightOffset, out) {
  const projected = tempVectors.screen.copy(position);
  projected.y += heightOffset;
  projected.project(camera);
  out.x = (projected.x * 0.5 + 0.5) * window.innerWidth;
  out.y = (-(projected.y * 0.5) + 0.5) * window.innerHeight;
  return projected.z < 1;
}

/** 魔物相對於鏡頭正前方的方位角（順時針為正），用於受擊方向與畫面外指標。 */
function bearingToMonster() {
  const dx = monsterGroup.position.x - hunterGroup.position.x;
  const dz = monsterGroup.position.z - hunterGroup.position.z;
  const sin = Math.sin(cameraYaw);
  const cos = Math.cos(cameraYaw);
  return Math.atan2(dx * cos - dz * sin, -(dx * sin + dz * cos));
}

const floatingPoint = { x: 0, y: 0 };
function spawnFloatingText(worldPos, text, kind, heightOffset = 0, always = false) {
  if (!projectToScreen(worldPos, heightOffset, floatingPoint)) return;
  hud.damageNumber({ x: floatingPoint.x, y: floatingPoint.y, text, kind, always });
}

/* ---------- 魔物身體的幾何近似 ---------- */
const monsterSpine = {
  tail: { x: 0, z: 0 },
  head: { x: 0, z: 0 },
  zones: { tailUntil: 0, headFrom: 1 }
};
const monsterGapClosest = { t: 0, x: 0, z: 0, distance: 0 };

function getMonsterSpine() {
  const yaw = monsterGroup.rotation.y;
  const forwardX = Math.sin(yaw);
  const forwardZ = Math.cos(yaw);
  const scale = monsterVariant.scale;
  const body = species.body;
  const tailZ = monster.isTailBroken ? body.severedTailZ : body.tailZ;
  const length = body.headZ - tailZ;
  monsterSpine.tail.x = monsterGroup.position.x + forwardX * tailZ * scale;
  monsterSpine.tail.z = monsterGroup.position.z + forwardZ * tailZ * scale;
  monsterSpine.head.x = monsterGroup.position.x + forwardX * body.headZ * scale;
  monsterSpine.head.z = monsterGroup.position.z + forwardZ * body.headZ * scale;
  monsterSpine.zones.tailUntil = (body.tailUntilZ - tailZ) / length;
  monsterSpine.zones.headFrom = (body.headFromZ - tailZ) / length;
  return monsterSpine;
}

const spineZone = (t, zones) => (t >= zones.headFrom ? 'head' : (t <= zones.tailUntil ? 'tail' : 'body'));

/** 獵人與魔物身體表面之間的空隙；小於 0 代表重疊。 */
function measureMonsterGap() {
  const spine = getMonsterSpine();
  const position = hunterGroup.position;
  const closest = closestPointOnSegment2DInto(
    position.x, position.z,
    spine.tail.x, spine.tail.z,
    spine.head.x, spine.head.z,
    monsterGapClosest
  );
  const minDistance = species.body.collisionRadii[spineZone(closest.t, spine.zones)] * monsterVariant.scale + 0.6;
  return { closest, minDistance, gap: closest.distance - minDistance };
}

/** 獵人不能穿過魔物的身體：重疊時沿最近點的法線方向推開。 */
function resolveMonsterCollision() {
  if (monster.state === 'dead' || player.state === 'down' || isMonsterUntargetable()) return;
  // 跳過魔物頭頂、或從飛在空中的魔物下方穿過時不會被推開
  const span = getMonsterSpan();
  const hunterY = hunterGroup.position.y;
  if (!spansOverlap(hunterY, hunterY + JUMP.hunterHeight, span.bottom, span.top)) return;
  const { closest, minDistance, gap } = measureMonsterGap();
  if (gap >= 0) return;
  const position = hunterGroup.position;
  let normalX = position.x - closest.x;
  let normalZ = position.z - closest.z;
  const length = Math.hypot(normalX, normalZ);
  if (length < 1e-4) {
    normalX = Math.cos(monsterGroup.rotation.y);
    normalZ = -Math.sin(monsterGroup.rotation.y);
  } else {
    normalX /= length;
    normalZ /= length;
  }
  position.x = closest.x + normalX * minDistance;
  position.z = closest.z + normalZ * minDistance;
  clampToArena(position, ARENA.radius);
}

/* ==============================================================
   7. 獵人更新邏輯 (Player Update)
   ============================================================== */
/** 武器待機姿勢：大劍斜靠在肩後，雙劍自然垂持。 */
function easeWeaponToRest(dt) {
  const alpha = Math.min(1, 14 * dt);
  const restX = weaponMode === 'dualblades' ? 0 : -0.42;
  const restZ = weaponMode === 'dualblades' ? 0 : -0.1;
  weaponPivot.rotation.x = THREE.MathUtils.lerp(weaponPivot.rotation.x, restX, alpha);
  weaponPivot.rotation.z = THREE.MathUtils.lerp(weaponPivot.rotation.z, restZ, alpha);
  hunterRig.dualHands.forEach((hand, idx) => {
    hand.rotation.set(0.175, 0, idx === 0 ? 0.14 : -0.14);
  });
}

/** 重力與垂直速度；回傳這一幀是否著地。 */
function applyAirPhysics(dt, gravityScale) {
  player.vy -= JUMP.gravity * gravityScale * dt;
  hunterGroup.position.y += player.vy * dt;
  if (hunterGroup.position.y > 0) return false;
  hunterGroup.position.y = 0;
  player.vy = 0;
  return true;
}

/** 空中移動：保留起跳時的慣性，再朝搖桿方向修正。 */
function steerInAir(dt, moveVec, moveAmount, control) {
  const target = tempVectors.toHunter.copy(moveVec).multiplyScalar(player.speed * JUMP.airControl * moveAmount);
  player.airVelocity.lerp(target, Math.min(1, 3.2 * control * dt));
  hunterGroup.position.addScaledVector(player.airVelocity, dt);
  if (moveAmount > 0 && !isLockOn) {
    hunterGroup.rotation.y = lerpAngle(hunterGroup.rotation.y, Math.atan2(moveVec.x, moveVec.z), Math.min(1, 8 * control * dt));
  }
}

/** 空中斬每一幀：揮刀姿勢、身體浮起與命中判定。回傳身體前傾角度。 */
function updateAirSlash(dt, moveVec, moveAmount) {
  const slash = AIR_SLASHES[player.airSlashStep];
  player.timer -= dt;
  const progress = Math.min(1, 1 - Math.max(0, player.timer) / slash.duration);
  steerInAir(dt, moveVec, moveAmount, 0.35);
  const forward = tempVectors.forward.copy(forwardAxis).applyAxisAngle(upAxis, hunterGroup.rotation.y);
  if (progress < 0.5) hunterGroup.position.addScaledVector(forward, 4.5 * dt);

  if (slash.spin) {
    weaponPivot.rotation.x = THREE.MathUtils.lerp(weaponPivot.rotation.x, Math.PI * 0.5, Math.min(1, 20 * dt));
    weaponPivot.rotation.z = -0.35;
    if (hunterVisual) hunterVisual.rotation.y = -Math.PI * 2 * (1 - Math.pow(1 - progress, 2));
  } else {
    weaponPivot.rotation.x = -Math.PI * 0.75 + Math.PI * 1.6 * Math.min(1, progress * 1.5);
    weaponPivot.rotation.z = player.airSlashStep === 0 ? 0.35 : -0.35;
  }
  setWeaponEmissive(0x7fd6ff);

  if (!player.hasHitThisSwing && progress > 0.25 && progress < 0.75) {
    const profile = WEAPON_PROFILES[weaponMode];
    const position = hunterGroup.position;
    const offset = slash.spin ? 0 : profile.strikeOffset * 0.8;
    const hit = applyStrike({
      x: position.x + forward.x * offset,
      z: position.z + forward.z * offset,
      radius: profile.strikeRadius * slash.radius,
      bottom: position.y - JUMP.airStrikeBelow,
      top: position.y + JUMP.airStrikeAbove,
      baseDamage: profile.lightDamageMin + Math.random() * (profile.lightDamageMax - profile.lightDamageMin),
      comboMultiplier: slash.damage,
      sparkColor: 0x9fe3ff
    });
    if (hit) player.hasHitThisSwing = true;
  }

  // 空中斬時下墜比較慢
  const landed = applyAirPhysics(dt, 0.45);
  if (landed) {
    if (hunterVisual) hunterVisual.rotation.y = 0;
    landHunter();
    return 0;
  }
  if (player.timer <= 0) {
    player.state = 'airborne';
    player.airComboTimer = 0.55;
    if (hunterVisual) hunterVisual.rotation.y = 0;
    setWeaponEmissive(0x000000);
  }
  return 0.18 * Math.sin(progress * Math.PI);
}

/** 下落斬：先在空中停頓舉刀，再急速下墜；下墜途中碰到魔物也會命中。 */
function updatePlunge(dt) {
  weaponPivot.rotation.x = THREE.MathUtils.lerp(weaponPivot.rotation.x, Math.PI * 0.95, Math.min(1, 16 * dt));
  weaponPivot.rotation.z = 0;
  setWeaponEmissive(0xffc46a);
  if (player.plungePhase === 'windup') {
    player.timer -= dt;
    if (player.timer <= 0) {
      player.plungePhase = 'fall';
      player.vy = -JUMP.plungeFallSpeed * 0.6;
    }
    return -0.25;
  }
  hunterGroup.position.addScaledVector(player.airVelocity, dt);
  if (!player.hasHitThisSwing) {
    const profile = WEAPON_PROFILES[weaponMode];
    const position = hunterGroup.position;
    const hit = applyStrike({
      x: position.x,
      z: position.z,
      radius: 2.2,
      bottom: position.y - 1.5,
      top: position.y + 1.6,
      baseDamage: profile.heavyDamageMin + Math.random() * (profile.heavyDamageMax - profile.heavyDamageMin),
      isHeavy: true,
      comboMultiplier: 1 + Math.min(0.6, player.plungeHeight * 0.08),
      staggerBonus: 30,
      sparkColor: 0xffd27a
    });
    if (hit) player.hasHitThisSwing = true;
  }
  if (applyAirPhysics(dt, 2.4)) landHunter();
  return 0.45;
}

function updatePlayer(dt) {
  if (player.comboTimer > 0) {
    player.comboTimer = Math.max(0, player.comboTimer - dt);
  } else {
    player.comboStep = 0;
  }
  if (player.invincible > 0) player.invincible = Math.max(0, player.invincible - dt);
  if (player.focusTimer > 0) player.focusTimer = Math.max(0, player.focusTimer - dt);
  if (player.secretCooldown > 0) {
    player.secretCooldown = Math.max(0, player.secretCooldown - dt);
    if (player.secretCooldown === 0 && phase === 'hunting') {
      audio.playSecretReady();
      hud.secretReady();
    }
  }

  if (player.airComboTimer > 0) player.airComboTimer = Math.max(0, player.airComboTimer - dt);
  if (player.invincible <= 0) player.evadeKind = null;
  updateChain(dt);

  // 翻滾與二段跳的無敵時間內胸甲泛藍光
  const evading = (player.state === 'dodge' || player.evadeKind === 'jump') && player.invincible > 0;
  setHunterBodyEmissive(evading ? 0x2b6f9c : 0x000000);

  // 移動向量：鍵盤與觸控搖桿合併後，依鏡頭 Yaw 轉成世界方向
  const moveInput = tempVectors.moveInput.set(touch.move.x, 0, touch.move.y);
  if (keys['w'] || keys['arrowup']) moveInput.z -= 1;
  if (keys['s'] || keys['arrowdown']) moveInput.z += 1;
  if (keys['a'] || keys['arrowleft']) moveInput.x -= 1;
  if (keys['d'] || keys['arrowright']) moveInput.x += 1;

  let moveAmount = Math.min(1, moveInput.length());
  const moveVec = tempVectors.moveVector.set(0, 0, 0);
  if (moveAmount > 0.05 && player.state !== 'down') {
    moveVec.copy(moveInput).normalize().applyAxisAngle(upAxis, cameraYaw);
  } else {
    moveAmount = 0;
  }
  moveInputForVisual.x = moveVec.x;
  moveInputForVisual.z = moveVec.z;

  let walking = false;
  let rollAngle = 0;
  let bodyPitch = 0;

  if (player.state === 'idle') {
    player.stamina = Math.min(player.maxStamina, player.stamina + 24 * charmMods.staminaRegen * dt);
    easeWeaponToRest(dt);
    setWeaponEmissive(player.focusTimer > 0 ? 0x2a6a8a : 0x000000);
    if (moveAmount > 0) {
      hunterGroup.position.addScaledVector(moveVec, player.speed * moveAmount * dt);
      hunterGroup.rotation.y = lerpAngle(hunterGroup.rotation.y, Math.atan2(moveVec.x, moveVec.z), Math.min(1, 16 * dt));
      walking = true;
    }
  } else if (player.state === 'charging') {
    const previousLevel = player.chargeLevel;
    player.chargeTime = Math.min(1.65, player.chargeTime + dt * charmMods.chargeSpeed);
    player.chargeLevel = getChargeLevel(player.chargeTime);
    if (player.chargeLevel > previousLevel) {
      audio.playChargeTick(player.chargeLevel);
      hud.chargeLevelUp();
    }
    const chargeColor = player.chargeLevel >= 3 ? 0xff4757 : (player.chargeLevel === 2 ? 0xf39c12 : 0xe67e22);
    setWeaponEmissive(chargeColor);
    weaponPivot.rotation.x = THREE.MathUtils.lerp(weaponPivot.rotation.x, -Math.PI * 0.7, Math.min(1, 12 * dt));
    weaponPivot.rotation.z = 0;

    // 蓄力時可緩慢調整面向：鎖定或沒有輸入時朝向魔物，否則跟著移動輸入
    const toBoss = tempVectors.toBoss.subVectors(monsterGroup.position, hunterGroup.position);
    const aim = (isLockOn || moveAmount === 0)
      ? Math.atan2(toBoss.x, toBoss.z)
      : Math.atan2(moveVec.x, moveVec.z);
    hunterGroup.rotation.y = lerpAngle(hunterGroup.rotation.y, aim, Math.min(1, 4 * dt));
  } else if (player.state === 'dodge') {
    player.timer -= dt;
    const forward = tempVectors.forward.copy(forwardAxis).applyAxisAngle(upAxis, hunterGroup.rotation.y);
    hunterGroup.position.addScaledVector(forward, player.speed * 2.0 * dt);
    rollAngle = (1 - Math.max(0, player.timer) / player.actionDuration) * Math.PI * 2;
    if (player.timer <= 0) {
      player.state = 'idle';
      rollAngle = 0;
    }
  } else if (player.state === 'ear_cover') {
    // 咆哮掩耳硬直
    player.timer -= dt;
    weaponPivot.rotation.x = THREE.MathUtils.lerp(weaponPivot.rotation.x, -Math.PI * 0.3, Math.min(1, 12 * dt));
    bodyPitch = 0.16;
    if (player.timer <= 0) player.state = 'idle';
  } else if (player.state === 'potion') {
    player.timer -= dt;
    easeWeaponToRest(dt);
    // 邊喝邊走：移動速度降低，體力在動作中段逐步回復
    if (moveAmount > 0) {
      hunterGroup.position.addScaledVector(moveVec, player.speed * 0.38 * moveAmount * dt);
      hunterGroup.rotation.y = lerpAngle(hunterGroup.rotation.y, Math.atan2(moveVec.x, moveVec.z), Math.min(1, 10 * dt));
      walking = true;
    }
    const progress = 1 - player.timer / player.actionDuration;
    if (progress > 0.22 && player.pendingHeal > 0) {
      const step = Math.min(player.pendingHeal, (POTION_HEAL / (player.actionDuration * 0.62)) * dt);
      player.pendingHeal -= step;
      player.hp = Math.min(player.maxHp, player.hp + step);
    }
    if (player.timer <= 0) {
      player.hp = Math.min(player.maxHp, player.hp + player.pendingHeal);
      player.pendingHeal = 0;
      player.state = 'idle';
    }
  } else if (player.state === 'sharpen') {
    player.timer -= dt;
    const progress = 1 - player.timer / player.actionDuration;
    weaponPivot.rotation.x = THREE.MathUtils.lerp(weaponPivot.rotation.x, 1.15, Math.min(1, 10 * dt));
    bodyPitch = 0.2;
    if (progress > 0.16 + player.sharpenStrokes * 0.27 && player.sharpenStrokes < 3) {
      player.sharpenStrokes += 1;
      player.sharpenFlashTimer = 0.16;
      audio.playSharpen();
    } else if (player.sharpenFlashTimer > 0) {
      player.sharpenFlashTimer = Math.max(0, player.sharpenFlashTimer - dt);
    }
    setWeaponEmissive(player.sharpenFlashTimer > 0 ? 0x9fdcff : 0x000000);
    if (player.timer <= 0) {
      player.sharpness = 100;
      player.sharpenFlashTimer = 0;
      player.state = 'idle';
      setWeaponEmissive(0x000000);
      audio.playSharpenDone();
      hud.toast('斬味已回復至最佳狀態', { icon: 'edge', tone: 'good' });
    }
  } else if (player.state === 'flinch') {
    // 受擊踉蹌：被震退並短暫失去控制
    player.timer -= dt;
    hunterGroup.position.addScaledVector(player.knockback, dt);
    player.knockback.multiplyScalar(Math.max(0, 1 - 7 * dt));
    bodyPitch = -0.3 * Math.sin(Math.max(0, player.timer / player.actionDuration) * Math.PI);
    easeWeaponToRest(dt);
    if (player.timer <= 0) player.state = 'idle';
  } else if (player.state === 'down') {
    bodyPitch = -1.45;
    setWeaponEmissive(0x000000);
  } else if (player.state === 'attack_light' || player.state === 'attack_heavy') {
    const isHeavy = player.state === 'attack_heavy';
    const profile = WEAPON_PROFILES[weaponMode];
    const duration = isHeavy ? profile.heavyDuration : profile.lightDuration;
    player.timer -= dt;
    const progress = 1 - (player.timer / duration);

    const comboAngle = !isHeavy ? [0, 0.12, -0.12][player.comboStep] : 0;
    weaponPivot.rotation.x = -Math.PI * 0.7 + Math.PI * 1.55 * Math.min(1, progress * 1.4);
    weaponPivot.rotation.z = comboAngle;
    if (weaponMode === 'dualblades') {
      hunterRig.dualHands.forEach((hand, idx) => {
        const sideDir = idx === 0 ? -1 : 1;
        hand.rotation.z = sideDir * (0.28 * Math.sin(progress * Math.PI * 2));
      });
    }

    // 出招時踏步前進，讓揮擊帶有重量與追擊距離
    if (progress > 0.08 && progress < 0.5) {
      const forward = tempVectors.forward.copy(forwardAxis).applyAxisAngle(upAxis, hunterGroup.rotation.y);
      hunterGroup.position.addScaledVector(forward, (profile.lunge / (duration * 0.42)) * dt);
    }
    bodyPitch = 0.14 * Math.sin(Math.min(1, progress) * Math.PI);

    if (!player.hasHitThisSwing && progress > 0.3 && progress < 0.7) {
      const comboMultiplier = isHeavy
        ? (player.heavyVariant ? player.heavyVariant.damage : 1)
        : [1, 1.08, 1.2][player.comboStep];
      checkHunterAttackHit(isHeavy, player.chargeLevel, comboMultiplier);
    }

    if (player.timer <= 0) {
      player.state = 'idle';
      player.chargeLevel = 1;
      player.heavyVariant = null;
      setWeaponEmissive(0x000000);
    }
  } else if (player.state === 'technique') {
    rollAngle = 0;
    bodyPitch = updateTechnique(dt, moveVec, moveAmount);
  } else if (player.state === 'airborne') {
    steerInAir(dt, moveVec, moveAmount, 1);
    easeWeaponToRest(dt);
    if (player.flipTimer > 0) {
      player.flipTimer = Math.max(0, player.flipTimer - dt);
      rollAngle = (1 - player.flipTimer / 0.42) * Math.PI * 2;
      if (player.flipTimer === 0) rollAngle = 0;
    }
    bodyPitch = player.vy < 0 ? 0.12 : -0.06;
    if (applyAirPhysics(dt, 1)) landHunter();
  } else if (player.state === 'air_slash') {
    bodyPitch = updateAirSlash(dt, moveVec, moveAmount);
  } else if (player.state === 'plunge') {
    bodyPitch = updatePlunge(dt);
  } else if (player.state === 'land') {
    // 下落斬著地後的短暫硬直
    player.timer -= dt;
    bodyPitch = 0.3 * Math.max(0, player.timer / player.actionDuration);
    weaponPivot.rotation.x = THREE.MathUtils.lerp(weaponPivot.rotation.x, Math.PI * 0.85, Math.min(1, 20 * dt));
    if (player.timer <= 0) {
      player.state = 'idle';
      setWeaponEmissive(0x000000);
    }
  }

  // 被打中、咆哮掩耳等非空中狀態時人還在空中：照樣落回地面
  if (!AIR_STATES.has(player.state) && hunterGroup.position.y > 0) {
    if (applyAirPhysics(dt, 1)) {
      player.jumpsUsed = 0;
      player.airSlashes = 0;
      audio.playLand(false);
    }
  }

  if (player.state === 'idle' || player.state === 'airborne') consumeBufferedAction();

  // 身體前後傾：有 GLB 模型時翻滾由模型處理，簡易模型則整個群組一起轉
  if (hunterVisual) {
    hunterGroup.rotation.x = THREE.MathUtils.lerp(hunterGroup.rotation.x, bodyPitch, Math.min(1, (player.state === 'down' ? 4 : 14) * dt));
  } else {
    hunterGroup.rotation.x = rollAngle !== 0 ? rollAngle : bodyPitch;
  }
  animateHunterVisual(dt, walking, rollAngle, hunterGroup.position.y > 0.05);

  // 獵場邊界：被巨石與樹木圍住的圓形空地，骨骸與倒木無法穿越
  resolveStaticCollisions(hunterGroup.position, 0.6);
  clampToArena(hunterGroup.position, ARENA.radius);
}

/* ==============================================================
   8. 獵人判定命中魔物 (弱點與部位破壞、斬味消耗)
   ============================================================== */
function checkHunterAttackHit(isHeavy, chargeLevel = 1, comboMultiplier = 1) {
  const profile = WEAPON_PROFILES[weaponMode];
  const forward = tempVectors.forward.copy(forwardAxis).applyAxisAngle(upAxis, hunterGroup.rotation.y);
  const baseDamage = isHeavy
    ? profile.heavyDamageMin + Math.random() * (profile.heavyDamageMax - profile.heavyDamageMin)
    : profile.lightDamageMin + Math.random() * (profile.lightDamageMax - profile.lightDamageMin);
  const hit = applyStrike({
    x: hunterGroup.position.x + forward.x * profile.strikeOffset,
    z: hunterGroup.position.z + forward.z * profile.strikeOffset,
    radius: profile.strikeRadius,
    baseDamage,
    isHeavy,
    chargeMultiplier: isHeavy ? [1, 1.15, 1.35, 1.6][Math.max(1, Math.min(3, chargeLevel))] : 1,
    comboMultiplier
  });
  if (hit) player.hasHitThisSwing = true;
}

/**
 * 一次揮擊的命中判定與傷害結算（一般攻擊、連技與秘傳奧義共用）。
 * 回傳命中資訊，或在未命中時回傳 null。
 */
function applyStrike({
  x, z, radius, baseDamage, isHeavy = false, chargeMultiplier = 1, comboMultiplier = 1,
  partMultiplier = 1, staggerBonus = 0, sparkColor = null, quiet = false,
  bottom = hunterGroup.position.y, top = hunterGroup.position.y + JUMP.groundStrikeTop
}) {
  if (monster.state === 'dead' || isMonsterUntargetable()) return null;
  // 高度判定：飛在空中的嵐翼龍，地面的斬擊碰不到
  const span = getMonsterSpan();
  if (!spansOverlap(bottom, top, span.bottom, span.top)) {
    if (monster.airborne) hintAirborneTarget(x, z, radius);
    return null;
  }
  const spine = getMonsterSpine();
  const scale = monsterVariant.scale;
  const hit = resolveMonsterHit({
    strike: { x, z, radius },
    spine,
    zones: spine.zones,
    radii: {
      head: species.body.radii.head * scale,
      body: species.body.radii.body * scale,
      tail: species.body.radii.tail * scale
    }
  });
  if (!hit) return null;

  // 斬味倍率
  const sharpness = getCurrentSharpness();
  player.sharpness = Math.max(0, player.sharpness - (isHeavy ? 2.5 : 1.2) * charmMods.sharpnessDrain);
  const sharpnessAfter = getCurrentSharpness();
  if (sharpnessAfter.name !== sharpness.name) {
    hud.toast(`斬味下降：${sharpnessAfter.name}`, { icon: 'edge', tone: 'danger' });
  }

  // 命中部位：頭部為弱點，尾部可被切斷；個體不同，肉質也不同
  const hitWeakpoint = hit.zone === 'head';
  const focusMultiplier = player.focusTimer > 0 ? charmMods.focusDamage : 1;
  const zoneMultiplier = hitWeakpoint ? 1.35 * monsterVariant.headDamage : monsterVariant.bodyDamage;
  const finalDamage = calculateAttackDamage({
    baseDamage,
    sharpnessMultiplier: sharpness.mult,
    weakpointMultiplier: zoneMultiplier,
    chargeMultiplier,
    comboMultiplier: comboMultiplier * focusMultiplier * charmMods.damage
  });
  const partDamage = finalDamage * partMultiplier * charmMods.partDamage;

  // 特效位置：命中點往獵人方向退到身體表面
  const surface = species.body.radii[hit.zone] * scale * 0.85;
  const toHunterX = hunterGroup.position.x - hit.point.x;
  const toHunterZ = hunterGroup.position.z - hit.point.z;
  const toHunterLength = Math.hypot(toHunterX, toHunterZ) || 1;
  const hitCenter = tempVectors.hitCenter.set(
    hit.point.x + (toHunterX / toHunterLength) * surface,
    zoneHeight(hit.zone, span),
    hit.point.z + (toHunterZ / toHunterLength) * surface
  );

  if (hitWeakpoint) {
    monster.headHp -= partDamage;
    if (monster.headHp <= 0 && !monster.isHeadBroken) {
      monster.isHeadBroken = true;
      syncMonsterPartBreakVisuals();
      particleSystem.spawnHitSparks(headGroup.getWorldPosition(tempVectors.headWorld), 32, true);
      audio.playPartBreak();
      audio.playMonsterHurt();
      triggerScreenShake(0.9, 0.4);
      hud.partBroken('head');
      hud.callout({ eyebrow: 'PART BROKEN', title: species.parts.head.breakTitle, duration: 1900 });
    }
  } else if (hit.zone === 'tail' && !monster.isTailBroken) {
    monster.tailHp -= partDamage;
    if (monster.tailHp <= 0) {
      monster.isTailBroken = true;
      spawnSeveredTail();
      syncMonsterPartBreakVisuals();
      particleSystem.spawnHitSparks(tailGroup.getWorldPosition(tempVectors.tailWorld), 28, true);
      audio.playPartBreak();
      audio.playMonsterHurt();
      triggerScreenShake(0.9, 0.4);
      hud.partBroken('tail');
      hud.callout({ eyebrow: 'PART SEVERED', title: species.parts.tail.breakTitle, duration: 1900 });
    }
  }

  const dealt = Math.min(monster.hp, finalDamage);
  monster.hp = Math.max(0, monster.hp - finalDamage);
  monster.staggerBuildUp += finalDamage + staggerBonus;
  if (monster.airborne) monster.airDamage += finalDamage + staggerBonus * 0.5;
  monster.hitFlashTimer = isHeavy ? 0.18 : 0.11;
  hunt.damageDealt += dealt;
  hunt.hits += 1;
  hunt.maxHit = Math.max(hunt.maxHit, finalDamage);
  if (hitWeakpoint) hunt.weakpointHits += 1;
  if (hunterGroup.position.y > 0.5) hunt.aerialHits += 1;
  registerChainHit();

  // 核心打擊反饋：Hitstop (卡肉感) + ScreenShake (震屏) + 火花粒子
  triggerHitstop(isHeavy ? 0.1 : (hitWeakpoint ? 0.07 : (quiet ? 0.035 : 0.05)));
  triggerScreenShake(isHeavy ? 0.65 : 0.35, 0.22);
  hud.impactFlash(isHeavy);
  particleSystem.spawnHitSparks(hitCenter, isHeavy ? 24 : 14, isHeavy || hitWeakpoint, sparkColor);
  audio.playHit(isHeavy);
  if (hitWeakpoint) audio.playWeakpoint();
  spawnFloatingText(hitCenter, String(finalDamage), hitWeakpoint ? 'weak' : (isHeavy ? 'heavy' : 'normal'), 0.9);

  if (monster.hp <= 0) {
    finishHunt(true, 'slain');
    return hit;
  }

  // 飛行中累積足夠傷害（或硬直值）就會被打落
  if (monster.airborne && monster.state !== 'fall'
      && (monster.airDamage >= airKnockdownThreshold() || monster.staggerBuildUp >= 200)) {
    knockMonsterOutOfSky();
    return hit;
  }

  // 硬直倒地 (Stagger)
  if (monster.staggerBuildUp >= 200 && !monster.airborne
      && monster.state !== 'stagger' && monster.state !== 'roar' && monster.state !== 'fall') {
    monster.staggerBuildUp = 0;
    endLeapIfAirborne();
    monster.state = 'stagger';
    monster.timer = 2.8;
    resetMonsterPose();
    setMonsterEmissive(0x000000);
    audio.playMonsterHurt();
    audio.playMonsterStep(true);
    hud.toast(`${species.name}失衡倒地`, { icon: 'down', tone: 'good' });
  }
  return hit;
}

/** 魔物身體的高度範圍（世界座標）。 */
const monsterSpan = { bottom: 0, top: 0 };
function getMonsterSpan() {
  const scale = monsterVariant.scale;
  monsterSpan.bottom = monsterGroup.position.y + species.body.bottom * scale;
  monsterSpan.top = monsterGroup.position.y + species.body.top * scale;
  return monsterSpan;
}

/** 命中特效的高度：頭、尾用模型節點的實際位置，身體取中段。 */
function zoneHeight(zone, span) {
  if (zone === 'head' && headGroup) return headGroup.getWorldPosition(tempVectors.headWorld).y;
  if (zone === 'tail' && tailGroup) return tailGroup.getWorldPosition(tempVectors.tailWorld).y;
  return span.bottom + (span.top - span.bottom) * 0.45;
}

/** 地面斬擊揮向飛在空中的魔物時，偶爾提示要跳起來打。 */
let airborneHintAt = -Infinity;
function hintAirborneTarget(x, z, radius) {
  if (hunt.elapsed - airborneHintAt < 10) return;
  const spine = getMonsterSpine();
  const closest = closestPointOnSegment2DInto(x, z, spine.tail.x, spine.tail.z, spine.head.x, spine.head.z, monsterGapClosest);
  if (closest.distance > radius + species.body.radii.body * monsterVariant.scale) return;
  airborneHintAt = hunt.elapsed;
  hud.toast(`${species.name}在空中：跳躍後空中斬擊才打得到`, { icon: 'info', tone: 'calm', duration: 3200 });
}

/* ---------- 連擊數 ---------- */
let chain = { count: 0, timer: 0, best: 0, milestone: false };

function resetChain() {
  chain = { count: 0, timer: 0, best: 0, milestone: false };
}

function registerChainHit() {
  chain = addChainHit({ ...chain, best: hunt.maxChain });
  hunt.maxChain = chain.best;
  hud.chain(chain.count);
  if (chain.milestone) {
    audio.playChainMilestone(chainTier(chain.count));
    spawnFloatingText(hunterGroup.position, `${chain.count} 連擊！`, 'note', 3.4, true);
  }
}

function updateChain(dt) {
  chain = tickChain(chain, dt);
}

/** 被擊中時連擊中斷。 */
function breakChain() {
  if (chain.count > 1) hud.chainBroken();
  chain = { ...chain, count: 0, timer: 0, milestone: false };
}

/** 連技／秘傳奧義每一幀的動作：踏步、揮刀姿勢與多段判定。回傳身體前傾角度。 */
function updateTechnique(dt, moveVec, moveAmount) {
  const technique = player.technique;
  if (!technique) {
    player.state = 'idle';
    return 0;
  }
  player.timer -= dt;
  const progress = Math.min(1, 1 - Math.max(0, player.timer) / technique.duration);
  const forward = tempVectors.forward.copy(forwardAxis).applyAxisAngle(upAxis, hunterGroup.rotation.y);

  // 突進距離集中在招式前半段
  if (technique.lunge > 0 && progress > 0.04 && progress < 0.55) {
    hunterGroup.position.addScaledVector(forward, (technique.lunge / (technique.duration * 0.51)) * dt);
  }
  // 亂舞類招式可以稍微修正方向
  if (technique.anim === 'flurry' && moveAmount > 0 && !isLockOn) {
    hunterGroup.rotation.y = lerpAngle(hunterGroup.rotation.y, Math.atan2(moveVec.x, moveVec.z), Math.min(1, 3 * dt));
  }

  let bodyPitch = 0;
  const swing = Math.sin(progress * Math.PI);
  switch (technique.anim) {
    case 'spin':
      weaponPivot.rotation.x = THREE.MathUtils.lerp(weaponPivot.rotation.x, Math.PI * 0.5, Math.min(1, 18 * dt));
      weaponPivot.rotation.z = -0.35;
      if (hunterVisual) hunterVisual.rotation.y = -Math.PI * 2 * (1 - Math.pow(1 - progress, 2.2));
      bodyPitch = 0.12 * swing;
      break;
    case 'thrust':
      weaponPivot.rotation.x = THREE.MathUtils.lerp(weaponPivot.rotation.x, Math.PI * 0.48, Math.min(1, 22 * dt));
      weaponPivot.rotation.z = 0;
      bodyPitch = 0.28 * swing;
      break;
    case 'flurry': {
      const beat = progress * technique.hits.length * Math.PI;
      weaponPivot.rotation.x = -Math.PI * 0.25 + Math.sin(beat) * 1.25;
      weaponPivot.rotation.z = Math.cos(beat) * 0.4;
      hunterRig.dualHands.forEach((hand, index) => {
        hand.rotation.z = (index === 0 ? -1 : 1) * 0.5 * Math.sin(beat + index * Math.PI);
      });
      if (hunterVisual) hunterVisual.rotation.y = Math.sin(beat * 0.5) * 0.35;
      bodyPitch = 0.1 + 0.05 * Math.sin(beat);
      break;
    }
    case 'overhead':
    default:
      weaponPivot.rotation.x = progress < 0.45
        ? THREE.MathUtils.lerp(weaponPivot.rotation.x, -Math.PI * 0.85, Math.min(1, 16 * dt))
        : -Math.PI * 0.85 + Math.PI * 1.75 * Math.min(1, (progress - 0.45) * 3.2);
      weaponPivot.rotation.z = 0;
      bodyPitch = progress < 0.45 ? -0.08 : 0.22 * swing;
      break;
  }
  setWeaponEmissive(technique.color ?? 0xffffff);

  // 多段判定
  while (player.techniqueHitIndex < technique.hits.length && progress >= technique.hits[player.techniqueHitIndex]) {
    performTechniqueHit(technique, player.techniqueHitIndex);
    player.techniqueHitIndex += 1;
    if (phase !== 'hunting') break;
  }

  if (player.timer <= 0) {
    player.state = 'idle';
    player.technique = null;
    player.techniqueIsSecret = false;
    if (hunterVisual) hunterVisual.rotation.y = 0;
    setWeaponEmissive(0x000000);
  }
  return bodyPitch;
}

const techniqueCenter = new THREE.Vector3();
function performTechniqueHit(technique, index) {
  const forward = tempVectors.forward.copy(forwardAxis).applyAxisAngle(upAxis, hunterGroup.rotation.y);
  const offset = technique.around ? 0 : (technique.offset ?? 2);
  techniqueCenter.set(
    hunterGroup.position.x + forward.x * offset,
    0.2,
    hunterGroup.position.z + forward.z * offset
  );
  const secret = player.techniqueIsSecret;
  const isFinalHit = index === technique.hits.length - 1;

  // 視覺特效：秘傳奧義每一段都有光環，最後一段加上專屬演出
  if (secret || technique.around) {
    particleSystem.spawnShockwave(techniqueCenter, technique.radius * 1.4, technique.color ?? 0xffffff);
  }
  if (secret && isFinalHit && technique.effect === 'pillar') {
    particleSystem.spawnPillar(techniqueCenter, technique.color);
    audio.playThunder();
    triggerScreenShake(1.1, 0.45);
  }
  if (technique.hits.length > 1) audio.playSlash(false);

  const [minDamage, maxDamage] = technique.damage;
  const hit = applyStrike({
    x: techniqueCenter.x,
    z: techniqueCenter.z,
    radius: technique.radius,
    baseDamage: minDamage + Math.random() * (maxDamage - minDamage),
    isHeavy: technique.hits.length === 1,
    partMultiplier: technique.partMultiplier ?? 1,
    staggerBonus: (technique.stagger ?? 0) / technique.hits.length,
    sparkColor: technique.color,
    quiet: technique.hits.length > 2
  });
  if (!hit) return;
  player.hasHitThisSwing = true;
  if (technique.heal && isFinalHit) {
    const healed = Math.min(technique.heal, player.maxHp - player.hp);
    player.hp = Math.min(player.maxHp, player.hp + technique.heal);
    if (healed > 0) spawnFloatingText(hunterGroup.position, `+${Math.round(healed)}`, 'heal', 3.2, true);
  }
  if (technique.grantsFocus && isFinalHit) {
    player.focusTimer = player.focusDuration;
    hud.toast('月輪斬命中，進入會心狀態', { icon: 'target', tone: 'good' });
  }
}

/** 精準迴避：在攻擊命中的瞬間以翻滾無敵穿過，獎勵短暫的慢動作、耐力與會心狀態。 */
function triggerPerfectDodge() {
  slowMotionTimer = 0.42;
  player.stamina = Math.min(player.maxStamina, player.stamina + 30);
  player.focusTimer = player.focusDuration;
  hunt.perfectDodges += 1;
  // 記下「精準迴避」，翻滾結束後接重斬／斬擊即可發動反擊連技
  recordToken('P', hunt.elapsed, hunt.elapsed + Math.max(0, player.timer));
  audio.playPerfectDodge();
  hud.impactFlash(false);
  hud.toast('精準迴避！進入會心狀態', { icon: 'target', tone: 'good', duration: 2600 });
}

/**
 * 魔物的攻擊判定成立時呼叫：依獵人狀態決定是受傷、被精準迴避，還是暫時無效。
 * attack 記錄這一招是否已經結算過（魔物本體的招式用 monster，飛行道具與岩刺每一輪另外記錄）；
 * reach 是這一招打得到的高度，跳得比它高就能躲過（起跳後不久越過算精準迴避）。
 */
function resolveMonsterAttack(damage, attack = monster, { reach = Infinity } = {}) {
  if (phase !== 'hunting' || attack.hasDealtDamage) return;
  const outcome = resolveAttackContact({
    altitude: hunterGroup.position.y,
    reach: reach * monsterVariant.scale,
    invincible: player.invincible,
    evading: player.state === 'dodge' || player.evadeKind === 'jump',
    sinceJump: hunt.elapsed - player.jumpStartedAt
  });
  if (outcome === 'evaded' || outcome === 'ignored') return;
  attack.hasDealtDamage = true;
  if (outcome === 'perfect') {
    triggerPerfectDodge();
    return;
  }
  damagePlayer(Math.round(damage * monsterVariant.damage));
}

/* ==============================================================
   9. 魔物 AI 與行為狀態機 (Monster AI, Roar, Enrage)
   ============================================================== */
const isTelegraphState = (state) => state.startsWith('telegraph_');
const isMonsterAirborne = () => monster.state === 'leap';

/** 被打倒或咆哮時中斷飛撲：落回地面並收起落點預警。 */
function endLeapIfAirborne() {
  if (monster.state === 'leap' || monster.state === 'telegraph_leap') {
    monsterGroup.position.y = 0;
    monsterGroup.rotation.x = 0;
  }
  leapMarker.visible = false;
}

/** 魔物的腳步聲：步伐相位跨過整數時踩一步。 */
function advanceMonsterSteps(amount, heavy) {
  const before = Math.floor(monster.stepPhase);
  monster.stepPhase += amount;
  if (Math.floor(monster.stepPhase) !== before) audio.playMonsterStep(heavy);
}

/** 背棘齊射：一根瞄準獵人，其餘散落在周圍，落地前地面會亮出紫色圓圈。 */
function launchSpikeVolley() {
  const count = monster.isEnraged ? 5 : 3;
  const volley = { hasDealtDamage: false };
  const origin = headGroup.getWorldPosition(tempVectors.headWorld);
  origin.y = Math.max(origin.y, 3.5);
  const target = tempVectors.hitCenter;
  for (let index = 0; index < count; index++) {
    if (index === 0) {
      target.set(hunterGroup.position.x, 0, hunterGroup.position.z);
    } else {
      const angle = Math.random() * Math.PI * 2;
      const distance = 2.8 + Math.random() * 4.6;
      target.set(
        hunterGroup.position.x + Math.cos(angle) * distance,
        0,
        hunterGroup.position.z + Math.sin(angle) * distance
      );
    }
    launchProjectile('spike', origin, target, index * 0.07, volley);
  }
  audio.playSpikeVolley(count);
}

function updateSpikes(dt) {
  for (let index = activeSpikes.length - 1; index >= 0; index--) {
    const spike = activeSpikes[index];
    const config = spike.config;
    spike.elapsed += dt;
    const appear = Math.min(1, spike.elapsed / 0.25);
    setGroundMarkerOpacity(spike.marker, appear * (0.65 + 0.2 * Math.sin(simElapsed * 24)));
    const t = (spike.elapsed - spike.delay) / config.flight;
    if (t < 0) continue;
    if (t >= 1) {
      tempVectors.hitCenter.set(spike.to.x, 0.4, spike.to.z);
      particleSystem.spawnShockwave(spike.to, config.shockwave, config.color);
      particleSystem.spawnHitSparks(tempVectors.hitCenter, 6, false, config.color);
      if (spike.kind === 'orb') audio.playOrbImpact();
      else audio.playSpikeImpact();
      const dx = hunterGroup.position.x - spike.to.x;
      const dz = hunterGroup.position.z - spike.to.z;
      if (Math.hypot(dx, dz) < config.radius + 0.45) {
        resolveMonsterAttack(config.damage, spike.volley, { reach: config.reach });
      }
      releaseSpike(spike);
      activeSpikes.splice(index, 1);
      continue;
    }
    // 拋物線軌跡，尖端沿飛行方向
    const arc = (time) => spikeLookAhead.set(
      THREE.MathUtils.lerp(spike.from.x, spike.to.x, time),
      THREE.MathUtils.lerp(spike.from.y, 0.3, time) + Math.sin(time * Math.PI) * config.arc,
      THREE.MathUtils.lerp(spike.from.z, spike.to.z, time)
    );
    spike.mesh.visible = true;
    spike.mesh.position.copy(arc(t));
    if (spike.kind === 'orb') {
      spike.mesh.rotation.y += dt * 9;
      spike.mesh.scale.setScalar(1 + Math.sin(simElapsed * 30) * 0.08);
    } else {
      spike.mesh.lookAt(arc(Math.min(1, t + 0.03)));
    }
  }
}

/** 嵐翼龍的風彈：一顆一顆朝獵人吐出，後面幾顆會預判獵人移動的方向。 */
function launchWindOrb(index, volley) {
  const origin = headGroup.getWorldPosition(tempVectors.headWorld);
  const target = tempVectors.hitCenter.set(hunterGroup.position.x, 0, hunterGroup.position.z);
  if (index > 0) {
    target.x += moveInputForVisual.x * player.speed * 0.45 + (Math.random() - 0.5) * 3;
    target.z += moveInputForVisual.z * player.speed * 0.45 + (Math.random() - 0.5) * 3;
  }
  launchProjectile('orb', origin, target, 0, volley);
  audio.playWindOrb();
}

/** 岩刺：從魔物前方沿著直線依序竄出，同一排最多命中一次。 */
function launchRockLine() {
  const count = monster.isEnraged ? 8 : 6;
  const volley = { hasDealtDamage: false };
  const yaw = monsterGroup.rotation.y;
  const forwardX = Math.sin(yaw);
  const forwardZ = Math.cos(yaw);
  const start = 4.2 * monsterVariant.scale;
  for (let index = 0; index < count; index++) {
    const distance = start + index * 2.4;
    const x = monsterGroup.position.x + forwardX * distance;
    const z = monsterGroup.position.z + forwardZ * distance;
    spawnRock(x, z, 0.42 + index * 0.11, volley);
  }
}

function updateRocks(dt) {
  for (let index = activeRocks.length - 1; index >= 0; index--) {
    const rock = activeRocks[index];
    rock.elapsed += dt;
    const local = rock.elapsed - rock.delay;
    if (local < 0) {
      // 竄出前地面先亮出圓圈
      setGroundMarkerOpacity(rock.marker, Math.min(0.85, rock.elapsed * 2.4) * (0.75 + 0.25 * Math.sin(simElapsed * 22)));
      continue;
    }
    if (!rock.risen) {
      rock.risen = true;
      rock.mesh.visible = true;
      audio.playRockSpike();
      particleSystem.spawnHitSparks(tempVectors.hitCenter.set(rock.mesh.position.x, 0.4, rock.mesh.position.z), 6, false, 0x9a7a52);
      const dx = hunterGroup.position.x - rock.mesh.position.x;
      const dz = hunterGroup.position.z - rock.mesh.position.z;
      if (phase === 'hunting' && Math.hypot(dx, dz) < ROCK_RADIUS + 0.45) {
        resolveMonsterAttack(20, rock.volley, { reach: 1.6 });
      }
    }
    const rise = Math.min(1, local / 0.12);
    const sink = Math.max(0, (local - 0.9) / 0.35);
    rock.mesh.position.y = -ROCK_HEIGHT * (1 - rise) - ROCK_HEIGHT * sink;
    setGroundMarkerOpacity(rock.marker, Math.max(0, 0.6 - local * 1.5));
    if (sink >= 1) {
      releaseRock(rock);
      activeRocks.splice(index, 1);
    }
  }
}

/** 依出招選擇進入對應的前搖狀態。 */
function beginMonsterAttack(attack, toHunter) {
  const telegraph = monsterVariant.telegraph * (monster.isEnraged ? 0.7 : 1);
  monster.recentAttacks.unshift(attack);
  monster.recentAttacks.length = Math.min(monster.recentAttacks.length, 3);
  monster.hasDealtDamage = false;
  const faceDir = toHunter.lengthSq() > 0 ? tempVectors.toBoss.copy(toHunter).normalize() : forwardAxis;
  let sound = attack;
  switch (attack) {
    case 'spin':
      monster.state = 'telegraph_spin';
      monster.timer = 0.7 * telegraph;
      break;
    case 'leap':
      monster.state = 'telegraph_leap';
      monster.timer = 0.95 * telegraph;
      monster.leapTelegraph = monster.timer;
      monster.leapTo.set(hunterGroup.position.x, 0, hunterGroup.position.z);
      clampToArena(monster.leapTo, ARENA.monsterRadius);
      leapMarker.visible = true;
      setGroundMarkerOpacity(leapMarker, 0);
      break;
    case 'volley':
      monster.state = 'telegraph_volley';
      monster.timer = 0.8 * telegraph;
      break;
    case 'bite':
      monster.state = 'telegraph_bite';
      monster.timer = 0.55 * telegraph;
      break;
    case 'takeoff':
      monster.state = 'takeoff';
      monster.timer = TAKEOFF_DURATION;
      monster.airborne = true;
      monster.airTime = 0;
      monster.airDamage = 0;
      monster.orbitAngle = Math.atan2(-toHunter.z, -toHunter.x);
      particleSystem.spawnShockwave(monsterGroup.position, 10, 0xd8f0ea);
      audio.playWingFlap(true);
      break;
    case 'dive':
      monster.state = 'telegraph_dive';
      monster.timer = 1.0 * telegraph;
      monster.attackTelegraph = monster.timer;
      monster.attackTarget.set(hunterGroup.position.x, 0, hunterGroup.position.z);
      diveMarker.visible = true;
      setGroundMarkerOpacity(diveMarker, 0);
      break;
    case 'gust':
      monster.state = 'telegraph_gust';
      monster.timer = 0.85 * telegraph;
      break;
    case 'orb':
      monster.state = 'telegraph_orb';
      monster.timer = 0.7 * telegraph;
      break;
    case 'land':
      monster.state = 'landing';
      monster.timer = LANDING_DURATION;
      monster.attackFrom.copy(monsterGroup.position);
      sound = 'takeoff';
      break;
    case 'drill':
      monster.state = 'telegraph_drill';
      monster.timer = 0.75 * telegraph;
      break;
    case 'roll':
      monster.state = 'telegraph_roll';
      monster.timer = 0.9 * telegraph;
      monster.chargeDir.copy(faceDir);
      break;
    case 'rocks':
      monster.state = 'telegraph_rocks';
      monster.timer = 0.8 * telegraph;
      break;
    case 'burrow':
      monster.state = 'dig';
      monster.timer = DIG_DURATION;
      audio.playBurrowRumble(true);
      break;
    default:
      monster.state = 'telegraph_charge';
      monster.timer = 0.85 * telegraph;
      monster.chainCharges = 0;
      monster.chargeDir.copy(faceDir);
      sound = 'charge';
      break;
  }
  audio.playTelegraph(sound, monster.isEnraged);
}

/* ---------- 嵐翼龍與岩鑽甲龍的共用工具 ---------- */
const TAKEOFF_DURATION = 1.0;
const LANDING_DURATION = 1.0;
const DIVE_DURATION = 0.55;
const DIVE_RADIUS = 4.2;
const DIG_DURATION = 1.1;
const FLYING_STATES = new Set([
  'takeoff', 'hover', 'telegraph_dive', 'dive', 'telegraph_gust', 'gust', 'telegraph_orb', 'orb', 'landing', 'fall'
]);

/** 招式進度 0 → 1（timer 從 duration 倒數到 0）。 */
const stateProgress = (duration) => THREE.MathUtils.clamp(1 - monster.timer / duration, 0, 1);

/** 魔物回到待命：飛在空中時繼續盤旋，在地面則追擊獵人。 */
function resumeMonster(timer) {
  monster.state = monster.airborne ? 'hover' : 'chase';
  monster.timer = timer;
}

/** 把翻滾、蜷縮等改動過的模型姿勢恢復原狀。 */
function resetMonsterPose() {
  const model = activeMonsterVisual.model;
  model.position.set(0, 0, 0);
  model.rotation.set(0, 0, 0);
  model.scale.set(1, 1, 1);
  model.visible = true;
}

/** 飛行中累積到這麼多傷害就會被打落（依個體體力倍率調整）。 */
const airKnockdownThreshold = () => (species.flight ? species.flight.knockdown * (monster.maxHp / species.hp) : Infinity);

function knockMonsterOutOfSky() {
  monster.state = 'fall';
  monster.timer = 0;
  monster.fallSpeed = 0;
  monster.airDamage = 0;
  monster.staggerBuildUp = 0;
  monster.orbsLeft = 0;
  diveMarker.visible = false;
  setMonsterEmissive(0x000000);
  audio.playMonsterHurt();
  triggerHitstop(0.12);
  hud.callout({ eyebrow: 'KNOCKED DOWN', title: '擊落', sub: species.name, duration: 1700 });
}

/** 潛地中的岩鑽甲龍被下落斬震出地面：直接陷入倒地。 */
function forceMonsterOutOfGround() {
  monsterGroup.position.y = 0;
  burrowMound.visible = false;
  eruptMarker.visible = false;
  monster.state = 'stagger';
  monster.timer = 3.2;
  monster.staggerBuildUp = 0;
  resetMonsterPose();
  particleSystem.spawnShockwave(monsterGroup.position, 12, 0xc9a26a);
  particleSystem.spawnHitSparks(tempVectors.hitCenter.set(monsterGroup.position.x, 1.2, monsterGroup.position.z), 24, true, 0x9a7a52);
  audio.playErupt();
  audio.playMonsterHurt();
  triggerScreenShake(1.0, 0.45);
  hud.callout({ eyebrow: 'FORCED OUT', title: '震出地面', sub: species.name, duration: 1800 });
}

const isMonsterUnderground = () => monster.state === 'underground' || monster.state === 'telegraph_erupt'
  || (monster.state === 'dig' && monsterGroup.position.y < -1.2);
/** 飛撲途中與潛在地底時打不到（飛行中則交給高度判定）。 */
const isMonsterUntargetable = () => monster.state === 'leap' || isMonsterUnderground();

/** 讓魔物往目標點移動一段距離（不超過剩下的距離）。 */
function moveMonsterToward(x, z, speed, dt) {
  const dx = x - monsterGroup.position.x;
  const dz = z - monsterGroup.position.z;
  const distance = Math.hypot(dx, dz);
  if (distance < 0.01) return 0;
  const step = Math.min(distance, speed * dt);
  monsterGroup.position.x += (dx / distance) * step;
  monsterGroup.position.z += (dz / distance) * step;
  return distance;
}

function faceMonsterToward(x, z, rate, dt) {
  const dx = x - monsterGroup.position.x;
  const dz = z - monsterGroup.position.z;
  if (dx * dx + dz * dz < 0.04) return;
  monsterGroup.rotation.y = lerpAngle(monsterGroup.rotation.y, Math.atan2(dx, dz), Math.min(1, rate * dt));
}

function easeMonsterAltitude(target, rate, dt) {
  monsterGroup.position.y = THREE.MathUtils.lerp(monsterGroup.position.y, target, Math.min(1, rate * dt));
}

/** 嵐翼龍盤旋：以獵人為圓心繞圈，保持一段距離並面向獵人。 */
function hoverAroundHunter(dt, speedMult, altitude) {
  const flight = species.flight;
  monster.orbitAngle += dt * 0.34 * (monster.isEnraged ? 1.45 : 1);
  const radius = flight.orbitDistance * monsterVariant.scale;
  const targetX = hunterGroup.position.x + Math.cos(monster.orbitAngle) * radius;
  const targetZ = hunterGroup.position.z + Math.sin(monster.orbitAngle) * radius;
  moveMonsterToward(targetX, targetZ, 9.5 * speedMult, dt);
  faceMonsterToward(hunterGroup.position.x, hunterGroup.position.z, 4, dt);
  easeMonsterAltitude(altitude + Math.sin(simElapsed * 1.7) * 0.35, 2.4, dt);
}

/** 振翅聲：飛行中依拍動頻率發出。 */
function advanceWingbeats(dt, rate, strong = false) {
  const before = Math.floor(monster.flapPhase);
  monster.flapPhase += dt * rate;
  if (Math.floor(monster.flapPhase) !== before) audio.playWingFlap(strong);
}

/** 魔物衝撞類招式（衝撞、岩鑽突刺、滾動）碰到獵人的判定。 */
function checkBodyContact(damage, reach, margin = 0.9) {
  if (!monster.hasDealtDamage && measureMonsterGap().gap < margin) resolveMonsterAttack(damage, monster, { reach });
}

function updateMonster(dt) {
  animateMonsterVisual(dt);
  updateEnrageAura(dt);
  updateMonsterTelegraph(dt);
  updateSpikes(dt);
  updateRocks(dt);
  updateBurrowVisuals(dt);

  if (monster.state === 'dead') {
    // 討伐完成：側身倒下後不再行動（飛在空中時摔落地面）
    monster.timer += dt;
    monsterGroup.rotation.z = THREE.MathUtils.lerp(monsterGroup.rotation.z, 1.3, Math.min(1, 3 * dt));
    monsterGroup.rotation.x = THREE.MathUtils.lerp(monsterGroup.rotation.x, 0, Math.min(1, 6 * dt));
    monsterGroup.position.y = THREE.MathUtils.lerp(monsterGroup.position.y, 0, Math.min(1, 8 * dt));
    if (monster.hitFlashTimer > 0) {
      monster.hitFlashTimer = Math.max(0, monster.hitFlashTimer - dt);
      setMonsterEmissive(0xffffff);
    } else {
      setMonsterEmissive(0x000000);
    }
    return;
  }

  // 力盡敗北進入結算慢動作時，魔物停止觸發新咆哮、攻擊與傷害判定。
  if (phase !== 'hunting') {
    monsterGroup.rotation.z = THREE.MathUtils.lerp(monsterGroup.rotation.z, 0, Math.min(1, 6 * dt));
    monsterGroup.rotation.x = THREE.MathUtils.lerp(monsterGroup.rotation.x, 0, Math.min(1, 6 * dt));
    if (!monster.airborne) monsterGroup.position.y = THREE.MathUtils.lerp(monsterGroup.position.y, 0, Math.min(1, 8 * dt));
    if (monster.hitFlashTimer > 0) {
      monster.hitFlashTimer = Math.max(0, monster.hitFlashTimer - dt);
    }
    setMonsterEmissive(monster.isEnraged ? 0x3a002d : 0x000000);
    return;
  }

  const toHunter = tempVectors.toHunter.subVectors(hunterGroup.position, monsterGroup.position);
  toHunter.y = 0;
  const dist = toHunter.length();
  const scale = monsterVariant.scale;
  if (monster.airborne) monster.airTime += dt;
  else monster.groundTime += dt;

  // 體力降到門檻時咆哮並進入狂暴（門檻依個體而異）；只在沒有出招的空檔咆哮
  const [firstRoar, secondRoar] = monsterVariant.enrage;
  const canRoar = monster.state === 'chase' || monster.state === 'hover' || monster.state === 'cooldown';
  if (canRoar &&
      ((monster.hp <= monster.maxHp * firstRoar && !monster.hasRoared60) ||
      (monster.hp <= monster.maxHp * secondRoar && !monster.hasRoared25))) {
    if (!monster.hasRoared60) monster.hasRoared60 = true;
    else monster.hasRoared25 = true;

    triggerMonsterRoar();
    return;
  }

  // 怒氣計時；潛在地底時眼睛的紅光一併熄滅
  const hidden = monsterGroup.position.y < -2;
  if (monster.isEnraged) {
    monster.enrageTimer -= dt;
    eyeLightL.intensity = hidden ? 0 : 2.5;
    eyeLightR.intensity = hidden ? 0 : 2.5;
    if (monster.enrageTimer <= 0) {
      monster.isEnraged = false;
      eyeLightL.intensity = 0;
      eyeLightR.intensity = 0;
      hud.toast(`${species.name}的狂暴平息了`, { icon: 'rage', tone: 'calm' });
    }
  }

  const speedMult = (monster.isEnraged ? 1.35 : 1.0) * monsterVariant.speed;
  const heavySteps = monsterVariant.scale > 1.05;
  const flight = species.flight;
  const burrow = species.burrow;
  let targetRoll = 0;
  let targetPitch = 0;

  // 狀態機處理
  if (monster.state === 'roar') {
    monster.timer -= dt;
    monsterGroup.rotation.x = Math.sin(monster.timer * 20) * 0.05; // 仰天長嘯時全身震顫
    if (monster.airborne) {
      easeMonsterAltitude(flight.hoverAltitude, 2, dt);
      advanceWingbeats(dt, 1.8);
    }
    if (monster.timer <= 0) {
      monsterGroup.rotation.x = 0;
      resumeMonster(1.0);
    }
  } else if (monster.state === 'chase') {
    monster.timer -= dt;

    if (dist > 0.2) {
      const targetAngle = Math.atan2(toHunter.x, toHunter.z);
      monsterGroup.rotation.y = lerpAngle(monsterGroup.rotation.y, targetAngle, Math.min(1, 5 * dt));
      // 逼近到攻擊距離就停步，不會把獵人一路推著走
      if (dist > 6.6 * scale) {
        monsterGroup.position.addScaledVector(tempVectors.toBoss.copy(toHunter).normalize(), 7.2 * speedMult * dt);
        advanceMonsterSteps(dt * 2.6 * speedMult, heavySteps);
      }
    }

    // 依距離與狂暴狀態隨機出招；近身時較早出手
    const reach = dist / scale;
    if ((reach < 7.6 && monster.timer <= 0.4) || monster.timer <= 0) {
      const attack = chooseMonsterAttack({
        species: species.id,
        distance: reach,
        enraged: monster.isEnraged,
        recent: monster.recentAttacks,
        airborne: false,
        groundTime: monster.groundTime,
        airLimit: flight?.airTime
      });
      beginMonsterAttack(attack, toHunter);
    }
  } else if (monster.state === 'telegraph_charge') {
    monster.timer -= dt;
    // 蓄力前搖後縮，並把身體對準衝撞方向
    monsterGroup.position.addScaledVector(monster.chargeDir, -2.8 * dt);
    monsterGroup.rotation.y = lerpAngle(
      monsterGroup.rotation.y,
      Math.atan2(monster.chargeDir.x, monster.chargeDir.z),
      Math.min(1, 9 * dt)
    );
    targetPitch = 0.08;
    setMonsterEmissive((Math.floor(monster.timer * 18) % 2 === 0) ? 0xff0000 : 0x000000);

    if (monster.timer <= 0) {
      setMonsterEmissive(0x000000);
      monster.state = 'charge';
      monster.timer = 1.1;
      monster.hasDealtDamage = false;
      audio.playWingWhoosh(monster.isEnraged);
    }
  } else if (monster.state === 'charge') {
    monster.timer -= dt;
    monsterGroup.position.addScaledVector(monster.chargeDir, 28 * speedMult * dt);
    advanceMonsterSteps(dt * 6.5, true);
    checkBodyContact(32, 3.6);

    // 撞上獵場邊緣的岩壁就停下來，留下較長的破綻
    const hitBoundary = clampToArena(monsterGroup.position, ARENA.monsterRadius);
    if (hitBoundary) {
      triggerScreenShake(0.5, 0.25);
      audio.playMonsterStep(true);
    }
    if (monster.timer <= 0 || hitBoundary) {
      // 狂暴時有機會立刻轉身再衝一次
      if (monster.isEnraged && monster.chainCharges < 1 && Math.random() < 0.6) {
        monster.chainCharges += 1;
        monster.state = 'telegraph_charge';
        monster.timer = 0.5 * monsterVariant.telegraph;
        monster.hasDealtDamage = false;
        monster.chargeDir.copy(toHunter.lengthSq() > 0 ? tempVectors.toBoss.copy(toHunter).normalize() : forwardAxis);
        audio.playTelegraph('charge', true);
      } else {
        monster.state = 'cooldown';
        monster.timer = (monster.isEnraged ? 0.6 : 1.3) + (hitBoundary ? 0.5 : 0);
      }
    }
  } else if (monster.state === 'telegraph_spin') {
    monster.timer -= dt;
    setMonsterEmissive((Math.floor(monster.timer * 18) % 2 === 0) ? 0xf39c12 : 0x000000);

    if (monster.timer <= 0) {
      setMonsterEmissive(0x000000);
      monster.state = 'spin';
      monster.timer = 0.52;
      monster.hasDealtDamage = false;
      audio.playWingWhoosh(monster.isEnraged);
    }
  } else if (monster.state === 'spin') {
    monster.timer -= dt;
    monsterGroup.rotation.y += (monster.isTailBroken ? 12 : 16) * dt;

    // 若尾巴被切斷，甩尾半徑縮小；體型越大甩得越遠；跳得夠高可以躲過
    const spinRadius = (monster.isTailBroken ? species.reach.spinBroken : species.reach.spin) * scale;
    const currentDist = Math.hypot(toHunter.x, toHunter.z);
    if (!monster.hasDealtDamage && currentDist < spinRadius) {
      resolveMonsterAttack(monster.isTailBroken ? 18 : 26, monster, { reach: species.reach.spinHeight });
    }

    if (monster.timer <= 0) {
      monster.state = 'cooldown';
      monster.timer = monster.isEnraged ? 0.5 : 1.2;
    }
  } else if (monster.state === 'telegraph_leap') {
    monster.timer -= dt;
    // 前段持續追蹤獵人位置，最後 35% 鎖定落點，留給獵人閃避的時間
    if (monster.timer > monster.leapTelegraph * 0.35) {
      monster.leapTo.set(hunterGroup.position.x, 0, hunterGroup.position.z);
      clampToArena(monster.leapTo, ARENA.monsterRadius);
    }
    faceMonsterToward(monster.leapTo.x, monster.leapTo.z, 8, dt);
    targetPitch = 0.16;
    setMonsterEmissive((Math.floor(monster.timer * 16) % 2 === 0) ? 0xff7043 : 0x000000);
    const leapRadius = ATTACK_RANGES.leapRadius * scale;
    leapMarker.position.set(monster.leapTo.x, GROUND_MARKER_Y, monster.leapTo.z);
    leapMarker.scale.setScalar(leapRadius * (0.96 + Math.sin(simElapsed * 18) * 0.04));
    setGroundMarkerOpacity(leapMarker, Math.min(0.85, leapMarker.material.opacity + dt * 3));

    if (monster.timer <= 0) {
      setMonsterEmissive(0x000000);
      monster.state = 'leap';
      monster.timer = LEAP_DURATION;
      monster.hasDealtDamage = false;
      monster.leapFrom.copy(monsterGroup.position);
      audio.playLeapLaunch();
      audio.playWingWhoosh(monster.isEnraged);
    }
  } else if (monster.state === 'leap') {
    monster.timer -= dt;
    const t = stateProgress(LEAP_DURATION);
    const eased = t * t * (3 - 2 * t);
    monsterGroup.position.x = THREE.MathUtils.lerp(monster.leapFrom.x, monster.leapTo.x, eased);
    monsterGroup.position.z = THREE.MathUtils.lerp(monster.leapFrom.z, monster.leapTo.z, eased);
    monsterGroup.position.y = Math.sin(t * Math.PI) * LEAP_HEIGHT;
    monsterGroup.rotation.x = THREE.MathUtils.lerp(-0.35, 0.28, t);
    targetPitch = monsterGroup.rotation.x;
    setGroundMarkerOpacity(leapMarker, 0.7 + Math.sin(simElapsed * 26) * 0.15);

    if (monster.timer <= 0) {
      monsterGroup.position.copy(monster.leapTo);
      monsterGroup.position.y = 0;
      leapMarker.visible = false;
      const leapRadius = ATTACK_RANGES.leapRadius * scale;
      particleSystem.spawnShockwave(monster.leapTo, leapRadius * 1.7, 0xff7043);
      triggerScreenShake(1.0, 0.45);
      audio.playLeapImpact();
      const dx = hunterGroup.position.x - monster.leapTo.x;
      const dz = hunterGroup.position.z - monster.leapTo.z;
      if (Math.hypot(dx, dz) < leapRadius) resolveMonsterAttack(30, monster, { reach: 2.4 });
      // 落地後的硬直比其他招式長，是反擊的好時機
      monster.state = 'cooldown';
      monster.timer = monster.isEnraged ? 0.9 : 1.6;
    }
  } else if (monster.state === 'telegraph_volley') {
    monster.timer -= dt;
    if (dist > 0.2) faceMonsterToward(hunterGroup.position.x, hunterGroup.position.z, 6, dt);
    targetPitch = -0.3;
    setMonsterEmissive((Math.floor(monster.timer * 16) % 2 === 0) ? SPIKE_COLOR : 0x000000);
    if (monster.timer <= 0) {
      setMonsterEmissive(0x000000);
      monster.state = 'volley';
      monster.timer = 0.55;
      launchSpikeVolley();
    }
  } else if (monster.state === 'volley') {
    monster.timer -= dt;
    targetPitch = -0.12;
    if (monster.timer <= 0) {
      monster.state = 'cooldown';
      monster.timer = monster.isEnraged ? 0.7 : 1.3;
    }

  /* ---------- 嵐翼龍：地面 ---------- */
  } else if (monster.state === 'telegraph_bite') {
    monster.timer -= dt;
    faceMonsterToward(hunterGroup.position.x, hunterGroup.position.z, 8, dt);
    monsterGroup.position.addScaledVector(tempVectors.forward.set(Math.sin(monsterGroup.rotation.y), 0, Math.cos(monsterGroup.rotation.y)), -1.5 * dt);
    targetPitch = -0.12;
    setMonsterEmissive((Math.floor(monster.timer * 18) % 2 === 0) ? 0xff3b3b : 0x000000);
    if (monster.timer <= 0) {
      setMonsterEmissive(0x000000);
      monster.state = 'bite';
      monster.timer = 0.38;
      monster.hasDealtDamage = false;
      audio.playWingWhoosh(monster.isEnraged);
    }
  } else if (monster.state === 'bite') {
    monster.timer -= dt;
    const forward = tempVectors.forward.set(Math.sin(monsterGroup.rotation.y), 0, Math.cos(monsterGroup.rotation.y));
    if (monster.timer > 0.12) monsterGroup.position.addScaledVector(forward, 15 * speedMult * dt);
    targetPitch = 0.2;
    checkBodyContact(24, 3.5, 1.1);
    if (monster.timer <= 0) {
      monster.state = 'cooldown';
      monster.timer = monster.isEnraged ? 0.6 : 1.0;
    }

  /* ---------- 嵐翼龍：空中 ---------- */
  } else if (monster.state === 'takeoff') {
    monster.timer -= dt;
    const t = stateProgress(TAKEOFF_DURATION);
    monsterGroup.position.y = flight.hoverAltitude * (t * t * (3 - 2 * t));
    targetPitch = -0.18;
    advanceWingbeats(dt, 2.6, true);
    if (monster.timer <= 0) {
      monster.state = 'hover';
      monster.timer = 1.2;
    }
  } else if (monster.state === 'hover') {
    monster.timer -= dt;
    hoverAroundHunter(dt, speedMult, flight.hoverAltitude);
    advanceWingbeats(dt, 1.6);
    targetPitch = 0.08;
    if (monster.timer <= 0) {
      const attack = chooseMonsterAttack({
        species: species.id,
        distance: dist / scale,
        enraged: monster.isEnraged,
        recent: monster.recentAttacks,
        airborne: true,
        airTime: monster.airTime,
        airLimit: flight.airTime
      });
      beginMonsterAttack(attack, toHunter);
    }
  } else if (monster.state === 'telegraph_dive') {
    monster.timer -= dt;
    // 先爬升到高處，前 60% 追蹤獵人位置，之後鎖定落點
    if (monster.timer > monster.attackTelegraph * 0.4) {
      monster.attackTarget.set(hunterGroup.position.x, 0, hunterGroup.position.z);
      clampToArena(monster.attackTarget, ARENA.monsterRadius);
    }
    easeMonsterAltitude(flight.diveAltitude, 2.2, dt);
    faceMonsterToward(monster.attackTarget.x, monster.attackTarget.z, 6, dt);
    advanceWingbeats(dt, 2.2, true);
    targetPitch = -0.3;
    setMonsterEmissive((Math.floor(monster.timer * 16) % 2 === 0) ? DIVE_COLOR : 0x000000);
    diveMarker.position.set(monster.attackTarget.x, GROUND_MARKER_Y, monster.attackTarget.z);
    diveMarker.scale.setScalar(DIVE_RADIUS * scale * (0.96 + Math.sin(simElapsed * 18) * 0.04));
    setGroundMarkerOpacity(diveMarker, Math.min(0.85, diveMarker.material.opacity + dt * 3));
    if (monster.timer <= 0) {
      setMonsterEmissive(0x000000);
      monster.state = 'dive';
      monster.timer = DIVE_DURATION;
      monster.hasDealtDamage = false;
      monster.attackFrom.copy(monsterGroup.position);
      audio.playDiveScreech();
    }
  } else if (monster.state === 'dive') {
    monster.timer -= dt;
    const t = stateProgress(DIVE_DURATION);
    const eased = t * t;
    monsterGroup.position.x = THREE.MathUtils.lerp(monster.attackFrom.x, monster.attackTarget.x, eased);
    monsterGroup.position.z = THREE.MathUtils.lerp(monster.attackFrom.z, monster.attackTarget.z, eased);
    monsterGroup.position.y = THREE.MathUtils.lerp(monster.attackFrom.y, 0, eased);
    targetPitch = 0.45;
    setGroundMarkerOpacity(diveMarker, 0.7 + Math.sin(simElapsed * 26) * 0.15);
    if (monster.timer <= 0) {
      monsterGroup.position.copy(monster.attackTarget);
      monsterGroup.position.y = 0;
      diveMarker.visible = false;
      monster.airborne = false;
      monster.groundTime = 0;
      particleSystem.spawnShockwave(monster.attackTarget, DIVE_RADIUS * scale * 1.8, DIVE_COLOR);
      triggerScreenShake(0.95, 0.4);
      audio.playLeapImpact();
      const dx = hunterGroup.position.x - monster.attackTarget.x;
      const dz = hunterGroup.position.z - monster.attackTarget.z;
      if (Math.hypot(dx, dz) < DIVE_RADIUS * scale) resolveMonsterAttack(30, monster, { reach: 2.6 });
      // 俯衝落地後在地面喘息，是地面攻擊的好機會
      monster.state = 'cooldown';
      monster.timer = monster.isEnraged ? 1.0 : 1.7;
    }
  } else if (monster.state === 'telegraph_gust') {
    monster.timer -= dt;
    easeMonsterAltitude(3.2, 2.5, dt);
    faceMonsterToward(hunterGroup.position.x, hunterGroup.position.z, 6, dt);
    advanceWingbeats(dt, 2.4, true);
    targetPitch = -0.35;
    setMonsterEmissive((Math.floor(monster.timer * 16) % 2 === 0) ? DIVE_COLOR : 0x000000);
    if (monster.timer <= 0) {
      setMonsterEmissive(0x000000);
      monster.state = 'gust';
      monster.timer = 0.45;
      monster.hasDealtDamage = false;
      audio.playGust();
      const ground = tempVectors.hitCenter.set(monsterGroup.position.x, 0, monsterGroup.position.z);
      particleSystem.spawnShockwave(ground, ATTACK_RANGES.gustRadius * scale * 1.6, DIVE_COLOR);
      if (dist < ATTACK_RANGES.gustRadius * scale) resolveMonsterAttack(18, monster, { reach: 1.5 });
    }
  } else if (monster.state === 'gust') {
    monster.timer -= dt;
    targetPitch = -0.2;
    advanceWingbeats(dt, 2.4);
    if (monster.timer <= 0) resumeMonster(1.0);
  } else if (monster.state === 'telegraph_orb') {
    monster.timer -= dt;
    easeMonsterAltitude(3.8, 2.5, dt);
    faceMonsterToward(hunterGroup.position.x, hunterGroup.position.z, 7, dt);
    advanceWingbeats(dt, 1.8);
    targetPitch = -0.15;
    setMonsterEmissive((Math.floor(monster.timer * 16) % 2 === 0) ? ORB_COLOR : 0x000000);
    if (monster.timer <= 0) {
      setMonsterEmissive(0x000000);
      monster.state = 'orb';
      monster.orbsLeft = monster.isEnraged ? 5 : 3;
      monster.orbTimer = 0;
      monster.orbVolley = { hasDealtDamage: false };
      monster.timer = monster.orbsLeft * 0.2 + 0.5;
    }
  } else if (monster.state === 'orb') {
    monster.timer -= dt;
    monster.orbTimer -= dt;
    faceMonsterToward(hunterGroup.position.x, hunterGroup.position.z, 5, dt);
    advanceWingbeats(dt, 1.8);
    targetPitch = 0.1;
    if (monster.orbsLeft > 0 && monster.orbTimer <= 0) {
      const index = (monster.isEnraged ? 5 : 3) - monster.orbsLeft;
      launchWindOrb(index, monster.orbVolley);
      monster.orbsLeft -= 1;
      monster.orbTimer = 0.2;
    }
    if (monster.timer <= 0) resumeMonster(1.1);
  } else if (monster.state === 'landing') {
    monster.timer -= dt;
    const t = stateProgress(LANDING_DURATION);
    monsterGroup.position.y = monster.attackFrom.y * (1 - t * t * (3 - 2 * t));
    targetPitch = -0.2;
    advanceWingbeats(dt, 2.2, true);
    if (monster.timer <= 0) {
      monsterGroup.position.y = 0;
      monster.airborne = false;
      monster.groundTime = 0;
      particleSystem.spawnShockwave(monsterGroup.position, 9, 0xd8f0ea);
      audio.playMonsterStep(true);
      monster.state = 'cooldown';
      monster.timer = 0.8;
    }
  } else if (monster.state === 'fall') {
    // 被打落：失去平衡翻滾著摔向地面，落地後倒地
    monster.fallSpeed += 26 * dt;
    monsterGroup.position.y -= monster.fallSpeed * dt;
    targetRoll = 0.9;
    targetPitch = 0.3;
    if (monsterGroup.position.y <= 0) {
      monsterGroup.position.y = 0;
      monster.airborne = false;
      monster.groundTime = 0;
      particleSystem.spawnShockwave(monsterGroup.position, 14, 0xd8f0ea);
      particleSystem.spawnHitSparks(tempVectors.hitCenter.set(monsterGroup.position.x, 0.8, monsterGroup.position.z), 18, true, 0xbfae8a);
      triggerScreenShake(1.1, 0.5);
      audio.playLeapImpact();
      audio.playMonsterHurt();
      monster.state = 'stagger';
      monster.timer = 3.4;
      hud.toast(`${species.name}墜落倒地，趁現在進攻！`, { icon: 'down', tone: 'good', duration: 2600 });
    }

  /* ---------- 岩鑽甲龍 ---------- */
  } else if (monster.state === 'telegraph_drill') {
    monster.timer -= dt;
    faceMonsterToward(hunterGroup.position.x, hunterGroup.position.z, 7, dt);
    monsterGroup.position.addScaledVector(tempVectors.forward.set(Math.sin(monsterGroup.rotation.y), 0, Math.cos(monsterGroup.rotation.y)), -1.6 * dt);
    targetPitch = 0.12;
    setMonsterEmissive((Math.floor(monster.timer * 18) % 2 === 0) ? 0xff3b3b : 0x000000);
    if (monster.timer <= 0) {
      setMonsterEmissive(0x000000);
      monster.state = 'drill';
      monster.timer = 0.5;
      monster.hasDealtDamage = false;
      monster.chargeDir.set(Math.sin(monsterGroup.rotation.y), 0, Math.cos(monsterGroup.rotation.y));
      audio.playWingWhoosh(true);
    }
  } else if (monster.state === 'drill') {
    monster.timer -= dt;
    monsterGroup.position.addScaledVector(monster.chargeDir, 19 * speedMult * dt);
    advanceMonsterSteps(dt * 5, true);
    targetPitch = 0.1;
    checkBodyContact(28, 3.2);
    const hitBoundary = clampToArena(monsterGroup.position, ARENA.monsterRadius);
    if (monster.timer <= 0 || hitBoundary) {
      monster.state = 'cooldown';
      monster.timer = monster.isEnraged ? 0.6 : 1.1;
    }
  } else if (monster.state === 'telegraph_roll') {
    monster.timer -= dt;
    if (dist > 0.2) monster.chargeDir.copy(toHunter).normalize();
    faceMonsterToward(hunterGroup.position.x, hunterGroup.position.z, 8, dt);
    const curl = THREE.MathUtils.clamp(1 - monster.timer / (0.9 * monsterVariant.telegraph), 0, 1);
    activeMonsterVisual.model.scale.set(1, 1 - curl * 0.12, 1 - curl * 0.22);
    setMonsterEmissive((Math.floor(monster.timer * 18) % 2 === 0) ? 0xff3b3b : 0x000000);
    if (monster.timer <= 0) {
      setMonsterEmissive(0x000000);
      monster.state = 'roll';
      monster.timer = 1.5;
      monster.rollAngle = 0;
      monster.hasDealtDamage = false;
      audio.playWingWhoosh(true);
    }
  } else if (monster.state === 'roll') {
    monster.timer -= dt;
    // 稍微轉向追著獵人滾
    if (dist > 0.2) {
      const desired = tempVectors.toBoss.copy(toHunter).normalize();
      monster.chargeDir.lerp(desired, Math.min(1, 0.9 * dt)).normalize();
    }
    monsterGroup.rotation.y = Math.atan2(monster.chargeDir.x, monster.chargeDir.z);
    monsterGroup.position.addScaledVector(monster.chargeDir, 23 * speedMult * dt);
    monster.rollAngle += 13 * dt;
    rollMonsterModel(monster.rollAngle);
    advanceMonsterSteps(dt * 4.5, true);
    checkBodyContact(30, 3.4);
    const hitBoundary = clampToArena(monsterGroup.position, ARENA.monsterRadius);
    if (hitBoundary) {
      triggerScreenShake(0.6, 0.3);
      audio.playMonsterStep(true);
    }
    if (monster.timer <= 0 || hitBoundary) {
      resetMonsterPose();
      monster.state = 'cooldown';
      monster.timer = (monster.isEnraged ? 0.8 : 1.4) + (hitBoundary ? 0.5 : 0);
    }
  } else if (monster.state === 'telegraph_rocks') {
    monster.timer -= dt;
    faceMonsterToward(hunterGroup.position.x, hunterGroup.position.z, 6, dt);
    targetPitch = -0.22;
    setMonsterEmissive((Math.floor(monster.timer * 16) % 2 === 0) ? ERUPT_COLOR : 0x000000);
    if (monster.timer <= 0) {
      setMonsterEmissive(0x000000);
      monster.state = 'rocks';
      monster.timer = 0.75;
      particleSystem.spawnShockwave(monsterGroup.position, 8, 0xc9a26a);
      triggerScreenShake(0.5, 0.25);
      audio.playMonsterStep(true);
      launchRockLine();
    }
  } else if (monster.state === 'rocks') {
    monster.timer -= dt;
    targetPitch = 0.1;
    if (monster.timer <= 0) {
      monster.state = 'cooldown';
      monster.timer = monster.isEnraged ? 0.7 : 1.2;
    }
  } else if (monster.state === 'dig') {
    // 鑽入地底：身體往下沉，岩鑽高速旋轉
    monster.timer -= dt;
    const t = stateProgress(DIG_DURATION);
    monsterGroup.position.y = -burrow.depth * t * t;
    targetPitch = 0.35;
    if (monster.timer <= 0) {
      monster.state = 'underground';
      monster.timer = 1.8 + Math.random() * 1.2;
      monster.rumbleTimer = 0;
    }
  } else if (monster.state === 'underground') {
    monster.timer -= dt;
    monsterGroup.position.y = -burrow.depth;
    if (dist > 1.5 * scale) {
      moveMonsterToward(hunterGroup.position.x, hunterGroup.position.z, burrow.speed * speedMult, dt);
      faceMonsterToward(hunterGroup.position.x, hunterGroup.position.z, 5, dt);
    }
    if (monster.timer <= 0 || (dist < 2.5 * scale && monster.timer < 1.2)) {
      monster.state = 'telegraph_erupt';
      monster.timer = 1.05 * monsterVariant.telegraph * (monster.isEnraged ? 0.8 : 1);
      monster.attackTelegraph = monster.timer;
      monster.attackTarget.set(hunterGroup.position.x, 0, hunterGroup.position.z);
      eruptMarker.visible = true;
      setGroundMarkerOpacity(eruptMarker, 0);
      audio.playTelegraph('erupt', monster.isEnraged);
    }
  } else if (monster.state === 'telegraph_erupt') {
    monster.timer -= dt;
    // 前 55% 追著獵人，之後鎖定破土的位置
    if (monster.timer > monster.attackTelegraph * 0.45) {
      monster.attackTarget.set(hunterGroup.position.x, 0, hunterGroup.position.z);
      clampToArena(monster.attackTarget, ARENA.monsterRadius);
    }
    moveMonsterToward(monster.attackTarget.x, monster.attackTarget.z, burrow.speed * 1.4, dt);
    const eruptRadius = ATTACK_RANGES.eruptRadius * scale;
    eruptMarker.position.set(monster.attackTarget.x, GROUND_MARKER_Y, monster.attackTarget.z);
    eruptMarker.scale.setScalar(eruptRadius * (0.96 + Math.sin(simElapsed * 20) * 0.04));
    setGroundMarkerOpacity(eruptMarker, Math.min(0.9, eruptMarker.material.opacity + dt * 3));
    if (monster.timer <= 0) {
      monsterGroup.position.x = monster.attackTarget.x;
      monsterGroup.position.z = monster.attackTarget.z;
      eruptMarker.visible = false;
      monster.state = 'erupt';
      monster.timer = 0.55;
      monster.hasDealtDamage = false;
      audio.playErupt();
      triggerScreenShake(1.0, 0.45);
      particleSystem.spawnShockwave(monster.attackTarget, eruptRadius * 1.8, ERUPT_COLOR);
      particleSystem.spawnHitSparks(tempVectors.hitCenter.set(monster.attackTarget.x, 0.6, monster.attackTarget.z), 26, true, 0x9a7a52);
      const dx = hunterGroup.position.x - monster.attackTarget.x;
      const dz = hunterGroup.position.z - monster.attackTarget.z;
      if (Math.hypot(dx, dz) < eruptRadius) resolveMonsterAttack(34, monster, { reach: 4.2 });
    }
  } else if (monster.state === 'erupt') {
    // 從地底竄出：先衝出地面再落回原地
    monster.timer -= dt;
    const t = stateProgress(0.55);
    monsterGroup.position.y = THREE.MathUtils.lerp(-burrow.depth * 0.6, 0, Math.min(1, t * 1.6)) + Math.sin(Math.min(1, t) * Math.PI) * 1.6;
    targetPitch = THREE.MathUtils.lerp(-0.7, 0, t);
    monsterGroup.rotation.x = targetPitch;
    if (monster.timer <= 0) {
      monsterGroup.position.y = 0;
      monster.state = 'cooldown';
      monster.timer = monster.isEnraged ? 1.4 : 2.0;
    }

  } else if (monster.state === 'cooldown') {
    monster.timer -= dt;
    if (monster.airborne) {
      hoverAroundHunter(dt, speedMult, flight.hoverAltitude);
      advanceWingbeats(dt, 1.6);
    }
    if (monster.timer <= 0) resumeMonster(1.5);
  } else if (monster.state === 'stagger') {
    monster.timer -= dt;
    targetRoll = Math.PI / 4.5;
    if (monster.timer <= 0) {
      monster.state = 'chase';
      monster.timer = 1.0;
    }
  }

  monsterGroup.rotation.z = THREE.MathUtils.lerp(monsterGroup.rotation.z, targetRoll, Math.min(1, 8 * dt));
  if (monster.state !== 'roar' && monster.state !== 'leap' && monster.state !== 'erupt') {
    monsterGroup.rotation.x = THREE.MathUtils.lerp(monsterGroup.rotation.x, targetPitch, Math.min(1, 8 * dt));
  }

  if (monster.hitFlashTimer > 0) {
    monster.hitFlashTimer = Math.max(0, monster.hitFlashTimer - dt);
    setMonsterEmissive(0xffffff);
  } else if (!isTelegraphState(monster.state)) {
    setMonsterEmissive(monster.isEnraged ? 0x3a002d : 0x000000);
  }

  // 獵場邊界
  if (!isMonsterAirborne()) clampToArena(monsterGroup.position, ARENA.monsterRadius);
}

/** 岩鑽甲龍滾動：以身體中段為軸心前滾，而不是繞著腳底轉。 */
const MONSTER_ROLL_PIVOT = 2.1;
function rollMonsterModel(angle) {
  const model = activeMonsterVisual.model;
  model.rotation.x = angle;
  model.position.y = MONSTER_ROLL_PIVOT * (1 - Math.cos(angle));
  model.position.z = -MONSTER_ROLL_PIVOT * Math.sin(angle);
}

/** 潛地時的土丘、揚塵與地鳴；模型沉到地底後隱藏。 */
function updateBurrowVisuals(dt) {
  if (!species.burrow) {
    burrowMound.visible = false;
    return;
  }
  const below = monsterGroup.position.y;
  activeMonsterVisual.model.visible = below > -4.4;
  const showMound = phase === 'hunting' && (monster.state === 'underground' || monster.state === 'telegraph_erupt'
    || (monster.state === 'dig' && below < -1.5));
  burrowMound.visible = showMound;
  if (!showMound) return;
  const scale = monsterVariant.scale;
  const swell = monster.state === 'telegraph_erupt' ? 1 + Math.min(1, 1 - monster.timer / monster.attackTelegraph) * 0.5 : 1;
  burrowMound.position.set(monsterGroup.position.x, -0.15, monsterGroup.position.z);
  burrowMound.rotation.y = monsterGroup.rotation.y;
  burrowMound.scale.set(2.3 * scale * swell, (0.75 + Math.sin(simElapsed * 13) * 0.08) * scale * swell, 3.0 * scale * swell);
  monster.rumbleTimer -= dt;
  if (monster.rumbleTimer <= 0) {
    monster.rumbleTimer = 0.75;
    audio.playBurrowRumble(monster.state === 'telegraph_erupt');
  }
  if (Math.random() < dt * 9) {
    tempVectors.hitCenter.set(
      burrowMound.position.x + (Math.random() - 0.5) * 3 * scale,
      0.3,
      burrowMound.position.z + (Math.random() - 0.5) * 3 * scale
    );
    particleSystem.spawnHitSparks(tempVectors.hitCenter, 3, false, 0x8a6a45);
  }
}

function triggerMonsterRoar() {
  endLeapIfAirborne();
  monster.state = 'roar';
  monster.timer = 1.6;
  monster.isEnraged = true;
  monster.enrageTimer = monsterVariant.enrageDuration;

  audio.playRoar();
  audio.playEnragePulse();
  triggerScreenShake(0.8, 1.2);
  particleSystem.spawnShockwave(monsterGroup.position, 28, 0xff7675);
  hud.toast(`${species.name}發出咆哮，陷入狂暴`, { icon: 'rage', tone: 'danger', duration: 3600 });

  // 若獵人距離近且未處於無敵翻滾，則被咆哮震懾掩耳
  const dist = hunterGroup.position.distanceTo(monsterGroup.position);
  if (dist < 26 && player.invincible <= 0 && player.state !== 'down') {
    player.isCharging = false;
    player.chargeTime = 0;
    player.chargeLevel = 1;
    player.pendingHeal = 0;
    player.state = 'ear_cover';
    player.timer = 1.5;
    setWeaponEmissive(0x000000);
    spawnFloatingText(hunterGroup.position, '震懾', 'note', 3.6, true);
  }
}

function damagePlayer(amount) {
  if (phase !== 'hunting' || player.state === 'down') return;
  player.hp = Math.max(0, player.hp - amount);
  hunt.damageTaken += amount;
  hunt.timesHit += 1;
  audio.playHit(true);
  hud.playerHit();
  hud.damageDirection(bearingToMonster());
  triggerScreenShake(0.85, 0.35);

  // 受擊會打斷蓄力、喝藥與磨刀
  player.isCharging = false;
  player.chargeTime = 0;
  player.chargeLevel = 1;
  player.pendingHeal = 0;
  player.sharpenFlashTimer = 0;
  player.focusTimer = 0;
  player.technique = null;
  player.techniqueIsSecret = false;
  player.heavyVariant = null;
  comboHistory.length = 0;
  bufferedActions.length = 0;
  breakChain();
  if (hunterVisual) hunterVisual.rotation.y = 0;
  setWeaponEmissive(0x000000);
  // 在空中被打中：失去空中動作，往下掉
  if (hunterGroup.position.y > 0) player.vy = Math.min(player.vy, 2);
  player.flipTimer = 0;
  player.airVelocity.set(0, 0, 0);

  if (player.hp <= 0) {
    player.state = 'down';
    finishHunt(false, 'fainted');
    return;
  }
  player.state = 'flinch';
  player.timer = 0.45;
  player.actionDuration = 0.45;
  player.invincible = 0.9;
  player.knockback.subVectors(hunterGroup.position, monsterGroup.position).setY(0);
  if (player.knockback.lengthSq() < 0.01) player.knockback.set(0, 0, 1);
  player.knockback.normalize().multiplyScalar(13);
}

/* ==============================================================
   10. 相機系統 (Third-Person Chase / Target Lock-on / Free Look)
   ============================================================== */
/** 鏡頭與準星對準的魔物位置：潛在地底時改看地面的土丘。 */
const monsterAnchorPoint = new THREE.Vector3();
function monsterAnchor() {
  monsterAnchorPoint.copy(monsterGroup.position);
  monsterAnchorPoint.y = Math.max(0, monsterAnchorPoint.y);
  return monsterAnchorPoint;
}

function updateCamera(dt) {
  skyDome.position.copy(camera.position);

  if (phase === 'loading' || phase === 'title') {
    // 標題畫面：鏡頭繞著獵場緩慢盤旋
    titleOrbit += dt * 0.05;
    camera.position.set(
      ARENA.centerX + Math.sin(titleOrbit) * 25,
      6.4 + Math.sin(titleOrbit * 0.7) * 0.9,
      ARENA.centerZ + Math.cos(titleOrbit) * 25
    );
    camera.lookAt(ARENA.centerX, 3.4, ARENA.centerZ - 3);
    world.updateOccluders(dt, false, hunterGroup.position);
    return;
  }

  if (isLockOn) {
    // 鎖定模式：相機平滑朝向獵人與魔物連線
    const toBoss = tempVectors.toBoss.subVectors(monsterGroup.position, hunterGroup.position);
    toBoss.y = 0;
    if (toBoss.lengthSq() > 0) {
      const targetYaw = Math.atan2(toBoss.x, toBoss.z) + Math.PI;
      cameraYaw = lerpAngle(cameraYaw, targetYaw, Math.min(1, 6 * dt));
    }
  }

  // 相機球形座標計算
  const lockDistance = hunterGroup.position.distanceTo(monsterGroup.position);
  const isFinishing = phase === 'finishing' || phase === 'result';
  let camDist = isLockOn
    ? THREE.MathUtils.clamp(cameraDistance * 0.68 + lockDistance * 0.22, cameraDistance * 0.78, cameraDistance * 1.34)
    : cameraDistance;
  if (isFinishing) camDist *= 0.8;
  const camY = Math.sin(cameraPitch) * camDist + 3.2;
  const horizDist = Math.cos(cameraPitch) * camDist;

  cameraBaseY = THREE.MathUtils.lerp(cameraBaseY, hunterGroup.position.y * 0.55, 1 - Math.exp(-5 * dt));
  const targetCamPos = tempVectors.targetCamera.set(
    hunterGroup.position.x + Math.sin(cameraYaw) * horizDist,
    cameraBaseY + camY,
    hunterGroup.position.z + Math.cos(cameraYaw) * horizDist
  );

  // 鏡頭不穿出獵場外圍的巨石與樹林：超出範圍時沿著視線拉近
  const offsetX = targetCamPos.x - ARENA.centerX;
  const offsetZ = targetCamPos.z - ARENA.centerZ;
  const cameraRadius = Math.hypot(offsetX, offsetZ);
  if (cameraRadius > ARENA.cameraRadius) {
    const scale = ARENA.cameraRadius / cameraRadius;
    targetCamPos.x = ARENA.centerX + offsetX * scale;
    targetCamPos.z = ARENA.centerZ + offsetZ * scale;
    targetCamPos.y += (cameraRadius - ARENA.cameraRadius) * 0.35;
  }

  // 螢幕震動偏移
  if (screenShakeTimer > 0) {
    screenShakeTimer -= dt;
    const offset = screenShakeIntensity;
    targetCamPos.x += (Math.random() - 0.5) * offset;
    targetCamPos.y += (Math.random() - 0.5) * offset;
    targetCamPos.z += (Math.random() - 0.5) * offset;
  }

  // 進場時鏡頭從盤旋位置緩緩推近；其餘時間緊跟獵人
  const follow = phase === 'intro' ? 0.045 : 0.12;
  camera.position.lerp(targetCamPos, 1 - Math.pow(1 - follow, dt * 60));

  const lookTarget = tempVectors.lookTarget.copy(hunterGroup.position);
  lookTarget.y = cameraBaseY + hunterGroup.position.y * 0.3 + 2.0;
  if (isLockOn) {
    lookTarget.lerp(monsterAnchor(), 0.35);
  } else if (isFinishing && finishOutcome && finishOutcome.victory) {
    lookTarget.lerp(monsterAnchor(), 0.6);
  }
  camera.lookAt(lookTarget);
  world.updateOccluders(dt, true, hunterGroup.position);
}

/* ==============================================================
   10.5 狩獵中的聲音導演：魔物方位、配樂強度、瀕死心跳、時限提醒
   ============================================================== */
let heartbeatTimer = 0;
let lastWarnedSecond = -1;
let calmMusicTimer = 0;
let musicIntensity = 1;

function resetHuntAudio() {
  heartbeatTimer = 0;
  lastWarnedSecond = -1;
  calmMusicTimer = 0;
  musicIntensity = 1;
  music.setDanger(false);
}

function updateHuntAudio(dt) {
  // 魔物的聲音跟著牠在畫面中的方位左右移動，距離越遠越小聲
  const dx = monsterGroup.position.x - hunterGroup.position.x;
  const dz = monsterGroup.position.z - hunterGroup.position.z;
  const distance = Math.hypot(dx, dz);
  audio.setMonsterSpatial(Math.sin(bearingToMonster()) * 0.75, 1 / (1 + Math.max(0, distance - 8) * 0.05));

  // 配樂強度：1 警戒、2 交戰、3 狂暴；往下降要先維持幾秒，避免來回切換
  let wanted = 1;
  if (monster.isEnraged) wanted = 3;
  else if (distance < 24 || isTelegraphState(monster.state) || player.state === 'technique') wanted = 2;
  if (wanted >= musicIntensity) {
    musicIntensity = wanted;
    calmMusicTimer = 0;
  } else {
    calmMusicTimer += dt;
    if (calmMusicTimer > 4) {
      musicIntensity = wanted;
      calmMusicTimer = 0;
    }
  }
  music.setIntensity(musicIntensity);

  // 體力低於三成：配樂變悶、心跳聲越來越急
  const hpRatio = player.hp / player.maxHp;
  const danger = player.hp > 0 && hpRatio <= 0.3;
  music.setDanger(danger);
  if (danger) {
    heartbeatTimer -= dt;
    if (heartbeatTimer <= 0) {
      audio.playHeartbeat();
      heartbeatTimer = 0.62 + hpRatio * 1.2;
    }
  } else {
    heartbeatTimer = 0;
  }

  // 剩餘時間：最後一分鐘每十秒提醒，最後十秒每秒提醒
  const remaining = Math.ceil(remainingQuestSeconds());
  if (remaining !== lastWarnedSecond) {
    lastWarnedSecond = remaining;
    if (remaining > 0 && remaining <= 10) audio.playTimerWarning(true);
    else if (remaining > 0 && remaining <= 60 && remaining % 10 === 0) audio.playTimerWarning(false);
  }

  // 秘傳奧義：輸入對了一步就響一聲，提示玩家正在接近
  const sequence = huntVariant.secret.sequence;
  const progress = secretReady() ? secretProgress(comboHistory, sequence, hunt.elapsed) : 0;
  if (progress > lastSecretProgress && progress < sequence.length) audio.playComboStep(progress);
  lastSecretProgress = progress;
}

/* ==============================================================
   11. HUD 狀態彙整
   ============================================================== */
const hudState = {
  hp: 0, maxHp: 0, stamina: 0, maxStamina: 0, staminaLow: false,
  sharpness: 0, sharpnessLevel: SHARPNESS_LEVELS[0],
  weaponMode: 'greatsword', weaponLabel: '',
  potions: 0, potionAvailable: true, whetstoneAvailable: true, potionProgress: -1, whetstoneProgress: -1,
  chargeLevel: 0, chargeProgress: 0, comboStep: 0, focusRatio: 0,
  bossHp: 0, bossMaxHp: 0, enraged: false, bossStatus: 'none', bossStatusText: '',
  headBroken: false, tailBroken: false,
  remainingSeconds: 0,
  lock: { active: false, x: 0, y: 0 },
  pointer: { active: false, x: 0, y: 0, angle: 0 },
  threat: { active: false, x: 0, y: 0, kind: 'spin' },
  secret: { name: '', sequence: [], progress: 0, cooldown: 0, ready: true },
  chain: { count: 0, ratio: 0 },
  radar: {
    cameraYaw: 0,
    time: 0,
    lockOn: false,
    hunter: { x: 0, z: 0, yaw: 0 },
    monster: { x: 0, z: 0, yaw: 0, enraged: false, alive: true }
  }
};

const THREAT_KINDS = Object.freeze({
  telegraph_charge: 'charge',
  telegraph_spin: 'spin',
  telegraph_leap: 'leap',
  telegraph_volley: 'volley',
  telegraph_bite: 'charge',
  telegraph_dive: 'dive',
  telegraph_gust: 'gust',
  telegraph_orb: 'orb',
  telegraph_drill: 'drill',
  telegraph_roll: 'roll',
  telegraph_rocks: 'rocks',
  telegraph_erupt: 'erupt'
});

function renderHud() {
  const state = hudState;
  const profile = WEAPON_PROFILES[weaponMode];
  const hunting = phase === 'hunting';
  state.hp = player.hp;
  state.maxHp = player.maxHp;
  state.stamina = player.stamina;
  state.maxStamina = player.maxStamina;
  state.staminaLow = player.stamina < DODGE_COST;
  state.sharpness = player.sharpness;
  state.sharpnessLevel = getCurrentSharpness();
  state.weaponMode = weaponMode;
  state.weaponLabel = profile.label;
  state.potions = player.potions;
  state.potionAvailable = player.potions > 0 && player.hp < player.maxHp;
  state.whetstoneAvailable = player.sharpness < 100;
  const actionProgress = player.actionDuration > 0 ? 1 - Math.max(0, player.timer) / player.actionDuration : 0;
  state.potionProgress = player.state === 'potion' ? actionProgress : -1;
  state.whetstoneProgress = player.state === 'sharpen' ? actionProgress : -1;
  state.chargeLevel = player.state === 'charging' ? player.chargeLevel : 0;
  state.chargeProgress = player.chargeTime / 0.55;
  state.comboStep = player.comboTimer > 0 && (player.state === 'attack_light' || player.state === 'idle')
    ? player.comboStep + 1
    : 0;
  state.focusRatio = player.focusTimer / player.focusDuration;
  state.secret.name = secretTechnique.name;
  state.secret.sequence = huntVariant.secret.sequence;
  state.secret.progress = lastSecretProgress;
  state.secret.ready = secretReady();
  state.secret.cooldown = state.secret.ready
    ? 0
    : player.secretCooldown / Math.max(0.1, secretTechnique.cooldown * charmMods.secretCooldown);

  state.bossHp = monster.hp;
  state.bossMaxHp = monster.maxHp;
  state.enraged = monster.isEnraged;
  const status = BOSS_STATUS[monster.state] || (monster.isEnraged ? ['enraged', '狂暴'] : ['none', '']);
  state.bossStatus = monster.state === 'dead' ? 'none' : status[0];
  state.bossStatusText = status[1];
  state.headBroken = monster.isHeadBroken;
  state.tailBroken = monster.isTailBroken;
  state.remainingSeconds = remainingQuestSeconds();
  state.chain.count = chain.count;
  state.chain.ratio = chain.timer / CHAIN_TIMEOUT;

  // 鎖定準星：貼在魔物身體中段（潛地時對準土丘）
  const underground = isMonsterUnderground();
  const monsterVisible = projectToScreen(monsterAnchor(), underground ? 0.6 : 2.8 * monsterVariant.scale, state.lock);
  const onScreen = monsterVisible
    && state.lock.x > 40 && state.lock.x < window.innerWidth - 40
    && state.lock.y > 40 && state.lock.y < window.innerHeight - 40;
  state.lock.active = hunting && isLockOn && monsterVisible;

  // 魔物離開畫面時，在畫面邊緣指出牠的方位
  state.pointer.active = hunting && !onScreen && monster.state !== 'dead';
  if (state.pointer.active) {
    const bearing = bearingToMonster();
    state.pointer.angle = bearing;
    state.pointer.x = window.innerWidth / 2 + Math.sin(bearing) * window.innerWidth * 0.42;
    state.pointer.y = window.innerHeight / 2 - Math.cos(bearing) * window.innerHeight * 0.36;
  }

  // 出招預警：浮在魔物頭頂的驚嘆號
  const threatKind = THREAT_KINDS[monster.state];
  state.threat.active = false;
  if (hunting && threatKind) {
    // 破土預警標在破土位置，其他招式標在魔物頭頂
    const anchor = monster.state === 'telegraph_erupt' ? monster.attackTarget : headGroup.getWorldPosition(tempVectors.headWorld);
    state.threat.active = projectToScreen(anchor, monster.state === 'telegraph_erupt' ? 1.6 : 3.4, state.threat);
    state.threat.kind = threatKind;
  }

  const radar = state.radar;
  radar.cameraYaw = cameraYaw;
  radar.time = simElapsed;
  radar.lockOn = isLockOn;
  radar.hunter.x = hunterGroup.position.x;
  radar.hunter.z = hunterGroup.position.z;
  radar.hunter.yaw = hunterGroup.rotation.y;
  radar.monster.x = monsterGroup.position.x;
  radar.monster.z = monsterGroup.position.z;
  radar.monster.yaw = monsterGroup.rotation.y;
  radar.monster.enraged = monster.isEnraged;
  radar.monster.alive = monster.state !== 'dead';

  hud.render(state);
}

/* ==============================================================
   12. 主遊戲迴圈 (Game Loop & Animation)
   ============================================================== */
const clock = new THREE.Clock();

function animate() {
  requestAnimationFrame(animate);
  const rawDt = Math.min(clock.getDelta(), 0.1);
  if (world.isContextLost()) return;

  // 靜態覆蓋畫面（暫停／結算／載入）只在狀態切換或視窗更新時重繪，避免背景空轉消耗 GPU。
  if (phase === 'paused' || phase === 'result' || phase === 'loading') {
    if (needsStaticRender) {
      renderer.render(scene, camera);
      needsStaticRender = false;
    }
    return;
  }

  const simulating = phase === 'hunting' || phase === 'finishing';

  // Hitstop 卡肉頓幀處理：頓幀期間僅渲染畫面，角色邏輯暫停，產生打擊停留感
  if (simulating && hitstopTimer > 0) {
    hitstopTimer -= rawDt;
    renderer.render(scene, camera);
    return;
  }

  if (phase === 'hunting') {
    if (slowMotionTimer > 0) {
      slowMotionTimer -= rawDt;
      timeScale = 0.3;
    } else {
      timeScale = Math.min(1, timeScale + rawDt * 4);
    }
  } else if (phase === 'finishing') {
    // 終結一擊後的慢動作，隨時間回到正常速度
    timeScale = Math.min(1, timeScale + rawDt * 0.3);
  }
  const dt = rawDt * (simulating ? timeScale : 1);
  simElapsed += dt;

  hunterMixer?.update(dt);
  monsterMixer?.update(dt);
  motes.rotation.y += dt * 0.012;
  motes.position.y = Math.sin(simElapsed * 0.25) * 0.5;

  if (phase === 'hunting') {
    hunt.elapsed += dt;
    updatePlayer(dt);
    updateMonster(dt);
    resolveMonsterCollision();
    updateHuntAudio(dt);
    updateBladeTrail(dt);
    updateSeveredTail(dt);
    particleSystem.update(dt);
    if (hintsCollapseTimer > 0) {
      hintsCollapseTimer -= rawDt;
      if (hintsCollapseTimer <= 0) hud.setHintsCollapsed(true);
    }
    if (phase === 'hunting' && hunt.elapsed >= QUEST_TIME_LIMIT_SECONDS) {
      finishHunt(false, 'timeout');
    }
  } else if (phase === 'finishing') {
    updatePlayer(dt);
    updateMonster(dt);
    updateBladeTrail(dt);
    updateSeveredTail(dt);
    particleSystem.update(dt);
    finishTimer -= rawDt;
    if (finishTimer <= 0) presentResult();
  } else if (phase === 'intro') {
    animateHunterVisual(dt, false);
    animateMonsterVisual();
    introTimer -= rawDt;
    if (introTimer <= 0) setPhase('hunting');
  } else if (phase === 'title') {
    animateHunterVisual(dt, false);
    animateMonsterVisual();
  }

  updateCamera(rawDt);
  if (phase === 'hunting' || phase === 'intro' || phase === 'finishing') renderHud();
  renderer.render(scene, camera);
}

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  world.applyGraphicsQuality();
  needsStaticRender = true;
});

if (!assetLoader) {
  showRuntimeError('模型載入器未能載入，將以簡易模型進行遊戲。');
  onAssetsReady();
}

animate();
