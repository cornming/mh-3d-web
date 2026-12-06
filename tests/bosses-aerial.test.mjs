import assert from "node:assert/strict";
import test from "node:test";
import {
  AIR_SLASHES,
  CHAIN_TIMEOUT,
  JUMP,
  addChainHit,
  chainTier,
  jumpApex,
  resolveAttackContact,
  spansOverlap,
  tickChain
} from "../src/aerial.mjs";
import { createHuntVariant, monsterMaxHpFor, normalizeHuntVariant, partMaxHpFor } from "../src/hunt-variants.mjs";
import { MONSTER_ATTACKS, attackWeights, chooseMonsterAttack } from "../src/monster-ai.mjs";
import { DEFAULT_SPECIES, SPECIES, getSpecies, isSpeciesId, randomSpeciesId } from "../src/monster-species.mjs";
import { createRng } from "../src/random.mjs";

const attacksOf = (options) => attackWeights(options).map(([attack]) => attack);

/* ---------------- 魔物種類資料 ---------------- */

test("three monster species with unique ids, kinds and assets", () => {
  assert.equal(SPECIES.length, 3);
  assert.deepEqual(SPECIES.map((species) => species.id), ["thornback", "wyvern", "burrower"]);
  assert.deepEqual(SPECIES.map((species) => species.kind), ["ground", "flying", "burrow"]);
  assert.equal(new Set(SPECIES.map((species) => species.asset)).size, SPECIES.length);
  assert.equal(DEFAULT_SPECIES, "thornback");
  assert.ok(Object.isFrozen(SPECIES));
});

test("every species has consistent body geometry, parts and reach", () => {
  for (const species of SPECIES) {
    const { body, parts, reach, rig } = species;
    assert.ok(species.hp > 0, `${species.id} hp`);
    assert.ok(body.tailZ < body.tailUntilZ && body.tailUntilZ < body.headFromZ && body.headFromZ < body.headZ, `${species.id} spine order`);
    assert.ok(body.severedTailZ > body.tailZ, `${species.id} severed tail is shorter`);
    assert.ok(body.bottom < body.top, `${species.id} body span`);
    for (const zone of ["head", "body", "tail"]) {
      assert.ok(body.collisionRadii[zone] <= body.radii[zone], `${species.id} ${zone} collision within hit radius`);
    }
    assert.ok(parts.head.hp > 0 && parts.tail.hp > 0, `${species.id} part hp`);
    assert.equal(parts.tail.severable, true);
    assert.ok(parts.head.breakTitle && parts.tail.breakTitle && parts.head.icon && parts.tail.icon);
    assert.ok(reach.spinBroken < reach.spin, `${species.id} severed tail shortens the spin`);
    assert.ok(reach.spinHeight > 0, `${species.id} spin height`);
    assert.ok(species.enrageGlow > 0 && species.enrageGlow <= 1, `${species.id} enrage glow`);
    assert.ok(rig.headBreak.length > 0 && rig.tailEnd.length > 0, `${species.id} rig nodes`);
  }
});

test("species lookup falls back to the default and random choice stays in range", () => {
  assert.equal(getSpecies("wyvern").name, "嵐翼龍");
  assert.equal(getSpecies("burrower").name, "岩鑽甲龍");
  assert.equal(getSpecies("nope").id, DEFAULT_SPECIES);
  assert.equal(isSpeciesId("burrower"), true);
  assert.equal(isSpeciesId("dragon"), false);
  assert.equal(randomSpeciesId(() => 0), "thornback");
  assert.equal(randomSpeciesId(() => 0.5), "wyvern");
  assert.equal(randomSpeciesId(() => 0.9999), "burrower");
});

test("hunt variants carry the chosen species and scale hp per species", () => {
  const variant = createHuntVariant(1234, "wyvern");
  assert.equal(variant.species, "wyvern");
  assert.equal(createHuntVariant(1234, "unknown").species, DEFAULT_SPECIES);
  // 種類不影響種子抽出的其他內容
  const other = createHuntVariant(1234, "burrower");
  assert.equal(other.weather, variant.weather);
  assert.equal(other.monster, variant.monster);
  assert.deepEqual(other.charmChoices, variant.charmChoices);
  // 舊存檔沒有 species
  assert.equal(normalizeHuntVariant({ seed: 5 }).species, DEFAULT_SPECIES);
  assert.equal(normalizeHuntVariant({ seed: 5, species: "burrower" }).species, "burrower");

  assert.equal(monsterMaxHpFor({ species: "wyvern", monster: "standard" }), getSpecies("wyvern").hp);
  assert.equal(monsterMaxHpFor({ species: "burrower", monster: "giant" }), Math.round(getSpecies("burrower").hp * 1.22));
  assert.equal(partMaxHpFor({ species: "burrower", monster: "standard" }, "head"), getSpecies("burrower").parts.head.hp);
  assert.equal(partMaxHpFor({ species: "thornback", monster: "armored" }, "tail"), Math.round(180 * 1.3));
  assert.equal(partMaxHpFor({ species: "wyvern" }, "wing"), 0);
});

/* ---------------- 跳躍與空中攻擊 ---------------- */

test("jump heights: a single jump clears ground sweeps, a double jump reaches the hovering wyvern", () => {
  const single = jumpApex(JUMP.velocity);
  const double = single + jumpApex(JUMP.doubleVelocity);
  const highestSweep = Math.max(...SPECIES.map((species) => species.reach.spinHeight));
  assert.ok(single > highestSweep, `single jump ${single.toFixed(2)} m over sweeps ${highestSweep} m`);

  const wyvern = getSpecies("wyvern");
  const hoverBottom = wyvern.flight.hoverAltitude + wyvern.body.bottom;
  // 地面斬擊打不到在空中的嵐翼龍
  assert.equal(spansOverlap(0, JUMP.groundStrikeTop, hoverBottom, hoverBottom + wyvern.body.top), false);
  // 二段跳最高點的空中斬擊打得到
  assert.equal(spansOverlap(double - JUMP.airStrikeBelow, double + JUMP.airStrikeAbove, hoverBottom, hoverBottom + wyvern.body.top), true);
});

test("air slash string has three steps ending in a heavier spin", () => {
  assert.equal(AIR_SLASHES.length, JUMP.maxAirSlashes);
  assert.ok(AIR_SLASHES.every((step) => step.duration > 0 && step.damage > 0 && step.lift > 0));
  const finisher = AIR_SLASHES[AIR_SLASHES.length - 1];
  assert.equal(finisher.spin, true);
  assert.ok(finisher.damage > AIR_SLASHES[0].damage);
});

test("spansOverlap includes touching edges", () => {
  assert.equal(spansOverlap(0, 2, 2, 4), true);
  assert.equal(spansOverlap(0, 2, 2.01, 4), false);
  assert.equal(spansOverlap(3, 5, 0, 10), true);
});

test("attack contact: jumping over a sweep evades, early jumps and i-frames count as perfect", () => {
  assert.equal(resolveAttackContact({ altitude: 0, reach: 2.4 }), "hit");
  assert.equal(resolveAttackContact({ altitude: 3, reach: 2.4, sinceJump: 1 }), "evaded");
  assert.equal(resolveAttackContact({ altitude: 3, reach: 2.4, sinceJump: 0.2 }), "perfect");
  assert.equal(resolveAttackContact({ altitude: 0, reach: 2.4, invincible: 0.2, evading: true }), "perfect");
  assert.equal(resolveAttackContact({ altitude: 0, reach: 2.4, invincible: 0.2, evading: false }), "ignored");
  // 沒有高度限制的攻擊（例如風彈）跳起來也躲不掉
  assert.equal(resolveAttackContact({ altitude: 6 }), "hit");
  assert.equal(resolveAttackContact(), "hit");
});

/* ---------------- 連擊數 ---------------- */

test("chain counter counts hits, flags every tenth hit and keeps the best", () => {
  let chain = { count: 0, timer: 0, best: 0, milestone: false };
  const milestones = [];
  for (let hit = 1; hit <= 21; hit += 1) {
    chain = addChainHit(chain);
    if (chain.milestone) milestones.push(chain.count);
  }
  assert.equal(chain.count, 21);
  assert.equal(chain.best, 21);
  assert.equal(chain.timer, CHAIN_TIMEOUT);
  assert.deepEqual(milestones, [10, 20]);

  chain = tickChain(chain, CHAIN_TIMEOUT - 0.1);
  assert.equal(chain.count, 21);
  chain = tickChain(chain, 0.2);
  assert.equal(chain.count, 0);
  assert.equal(chain.best, 21);
  // 中斷後重新累計，最高紀錄不會被覆蓋
  chain = addChainHit(chain);
  assert.equal(chain.count, 1);
  assert.equal(chain.best, 21);
  const idle = { count: 0, timer: 0, best: 3, milestone: false };
  assert.equal(tickChain(idle, 1), idle);
});

test("chain tiers step every ten hits and cap at three", () => {
  assert.deepEqual([0, 9, 10, 19, 20, 30, 99].map(chainTier), [0, 0, 1, 1, 2, 3, 3]);
});

/* ---------------- 各種魔物的出招 ---------------- */

test("each species only chooses its own attacks", () => {
  const random = createRng(99);
  for (const species of SPECIES) {
    const allowed = new Set(MONSTER_ATTACKS[species.id]);
    for (let i = 0; i < 200; i += 1) {
      const distance = random() * 26;
      const airborne = species.id === "wyvern" && random() < 0.5;
      const attack = chooseMonsterAttack({
        species: species.id,
        distance,
        airborne,
        airTime: random() * 15,
        groundTime: random() * 10,
        enraged: random() < 0.5,
        random
      });
      assert.ok(allowed.has(attack), `${species.id} chose ${attack}`);
    }
  }
});

test("airborne wyvern attacks from the air and must land when its air time runs out", () => {
  const air = attacksOf({ species: "wyvern", distance: 6, airborne: true, airTime: 2 });
  assert.ok(air.includes("dive") && air.includes("orb") && air.includes("gust"));
  assert.equal(air.includes("bite"), false);
  assert.equal(air.includes("land"), false);
  assert.ok(attacksOf({ species: "wyvern", distance: 6, airborne: true, airTime: 9 }).includes("land"));
  assert.deepEqual(attackWeights({ species: "wyvern", distance: 6, airborne: true, airTime: 13, airLimit: 13 }), [["land", 1]]);

  const ground = attacksOf({ species: "wyvern", distance: 4, airborne: false });
  assert.ok(ground.includes("bite") && ground.includes("takeoff"));
  assert.equal(ground.includes("dive"), false);
  const weightOf = (options) => attackWeights(options).find(([attack]) => attack === "takeoff")[1];
  assert.ok(weightOf({ species: "wyvern", distance: 4, groundTime: 8 }) > weightOf({ species: "wyvern", distance: 4, groundTime: 0 }));
});

test("burrower can always dig and prefers it at range", () => {
  const near = attacksOf({ species: "burrower", distance: 4 });
  assert.ok(near.includes("drill") && near.includes("burrow"));
  const far = attacksOf({ species: "burrower", distance: 16 });
  assert.ok(far.includes("roll") && far.includes("rocks") && far.includes("burrow"));
  assert.equal(far.includes("drill"), false);
  const burrowWeight = (distance) => attackWeights({ species: "burrower", distance }).find(([attack]) => attack === "burrow")[1];
  assert.ok(burrowWeight(16) > burrowWeight(4));
});

test("unknown species falls back to the thornback move set", () => {
  assert.deepEqual(attacksOf({ species: "nope", distance: 4 }), attacksOf({ distance: 4 }));
});
