import assert from "node:assert/strict";
import test from "node:test";
import {
  CHAIN_WINDOW,
  SECRET_TECHNIQUES,
  WEAPON_ROUTES,
  completesSequence,
  generateSecret,
  isValidSecretSequence,
  liveChain,
  matchCombo,
  pushToken,
  secretProgress
} from "../src/combat-moves.mjs";
import {
  CHARMS,
  CHARM_CHOICES,
  MONSTER_VARIANTS,
  WEATHERS,
  createHuntVariant,
  defaultHuntVariant,
  monsterMaxHpFor,
  normalizeHuntVariant,
  resolveCharmMods
} from "../src/hunt-variants.mjs";
import { attackWeights, chooseMonsterAttack } from "../src/monster-ai.mjs";
import { createRng, pickWeighted, sampleDistinct } from "../src/random.mjs";

/** 依序排出動作：每個動作有固定長度，彼此間隔 gap 秒。 */
function timeline(tokens, { duration = 0.4, gap = 0.2 } = {}) {
  const history = [];
  let time = 0;
  for (const token of tokens) {
    history.push({ token, start: time, end: time + duration });
    time += duration + gap;
  }
  return { history, now: time };
}

test("seeded rng is deterministic and stays within [0, 1)", () => {
  const a = createRng(42);
  const b = createRng(42);
  for (let index = 0; index < 200; index++) {
    const value = a();
    assert.equal(value, b());
    assert.ok(value >= 0 && value < 1);
  }
  assert.notEqual(createRng(1)(), createRng(2)());
});

test("weighted pick honours weights and sampleDistinct never repeats", () => {
  assert.equal(pickWeighted([["a", 0], ["b", 1]], () => 0.99), "b");
  assert.equal(pickWeighted([["a", 0]], () => 0.5), null);
  const random = createRng(7);
  const picked = sampleDistinct([1, 2, 3, 4, 5], 3, random);
  assert.equal(picked.length, 3);
  assert.equal(new Set(picked).size, 3);
});

test("live chain breaks when the gap between actions exceeds the window", () => {
  const history = [
    { token: "L", start: 0, end: 0.5 },
    { token: "L", start: 0.7, end: 1.2 },
    { token: "D", start: 3, end: 3.4 }
  ];
  const chain = liveChain(history, 3.6);
  assert.deepEqual(chain.map((entry) => entry.token), ["D"]);
  assert.equal(liveChain(history, 3.4 + CHAIN_WINDOW + 0.01).length, 0);
});

test("weapon routes trigger from the end of the input history", () => {
  const { history, now } = timeline(["D"]);
  const match = matchCombo({ history, token: "L", now, weapon: "greatsword" });
  assert.equal(match.kind, "route");
  assert.equal(match.route.id, "gs-whirl");

  const powered = timeline(["L", "L"]);
  assert.equal(matchCombo({ ...powered, token: "H", weapon: "greatsword" }).route.id, "gs-power");
  assert.equal(matchCombo({ ...powered, token: "H", weapon: "dualblades" }).route.id, "db-dance");
  assert.equal(matchCombo({ ...powered, token: "L", weapon: "greatsword" }), null);

  // 翻滾途中的精準迴避不會打斷「翻滾 → 斬擊」
  const dodged = {
    history: [{ token: "D", start: 0, end: 0.44 }, { token: "P", start: 0.2, end: 0.44 }],
    now: 0.6
  };
  assert.equal(matchCombo({ ...dodged, token: "L", weapon: "greatsword" }).route.id, "gs-whirl");
  assert.equal(matchCombo({ ...dodged, token: "L", weapon: "dualblades" }).route.id, "db-counter");
  assert.equal(matchCombo({ ...dodged, token: "H", weapon: "greatsword" }).route.id, "gs-counter");
});

test("secret technique wins over routes only when it is ready", () => {
  const secret = { id: "thunder", sequence: ["D", "L", "H"] };
  const { history, now } = timeline(["D", "L"]);
  assert.equal(matchCombo({ history, token: "H", now, weapon: "greatsword", secret }).kind, "secret");
  assert.equal(matchCombo({ history, token: "H", now, weapon: "greatsword", secret, secretReady: false }), null);
  assert.equal(completesSequence(history, "L", now, secret.sequence), false);
});

test("secret progress counts the matched prefix of a live chain", () => {
  const sequence = ["L", "D", "L", "H"];
  assert.equal(secretProgress(timeline(["L"]).history, sequence, timeline(["L"]).now), 1);
  const two = timeline(["L", "D"]);
  assert.equal(secretProgress(two.history, sequence, two.now), 2);
  const wrong = timeline(["D", "D"]);
  assert.equal(secretProgress(wrong.history, sequence, wrong.now), 0);
  assert.equal(secretProgress(two.history, sequence, two.now + 5), 0);
});

test("generated secrets are always valid and never collide with weapon routes", () => {
  const random = createRng(2026);
  const routeKeys = new Set(Object.values(WEAPON_ROUTES).flat().map((route) => route.sequence.join("")));
  for (let index = 0; index < 400; index++) {
    const secret = generateSecret(random);
    assert.ok(isValidSecretSequence(secret.sequence), secret.sequence.join(""));
    assert.ok(!routeKeys.has(secret.sequence.join("")));
    assert.ok(SECRET_TECHNIQUES.some((technique) => technique.id === secret.id));
  }
  assert.equal(isValidSecretSequence(["L", "L", "L"]), false);
  assert.equal(isValidSecretSequence(["D", "L"]), false);
  assert.equal(isValidSecretSequence(["L", "H", "D"]), false);
  assert.equal(isValidSecretSequence(["D", "D", "L"]), false);
  // 途中會先湊出「翻滾→斬擊」或「斬→斬→重斬」的順序不能當秘傳奧義
  assert.equal(isValidSecretSequence(["D", "L", "H"]), false);
  assert.equal(isValidSecretSequence(["H", "D", "L", "L"]), false);
  assert.equal(isValidSecretSequence(["L", "L", "H", "L"]), false);
  assert.equal(isValidSecretSequence(["D", "H", "L"]), true);
  assert.equal(isValidSecretSequence(["H", "D", "L"]), true);
});

test("every generated secret can be typed out on both weapons without a route firing midway", () => {
  const random = createRng(31337);
  for (let index = 0; index < 400; index++) {
    const secret = generateSecret(random);
    for (const weapon of Object.keys(WEAPON_ROUTES)) {
      for (let step = 1; step < secret.sequence.length; step++) {
        const { history, now } = timeline(secret.sequence.slice(0, step));
        const match = matchCombo({ history, token: secret.sequence[step], now, weapon, secret });
        const label = `${weapon} ${secret.sequence.join("")} step ${step}`;
        if (step < secret.sequence.length - 1) assert.equal(match, null, label);
        else assert.equal(match?.kind, "secret", label);
      }
    }
  }
});

test("a perfect dodge in the middle of a secret does not hijack it with a counter route", () => {
  const secret = { id: "thunder", sequence: ["D", "H", "L"] };
  const history = [{ token: "D", start: 0, end: 0.44 }, { token: "P", start: 0.2, end: 0.44 }];
  assert.equal(matchCombo({ history, token: "H", now: 0.6, weapon: "greatsword", secret }), null);
  // 秘傳奧義冷卻中就照常發動會心反擊
  const cooling = matchCombo({ history, token: "H", now: 0.6, weapon: "greatsword", secret, secretReady: false });
  assert.equal(cooling.route.id, "gs-counter");
});

test("history keeps only the most recent actions", () => {
  const history = [];
  for (let index = 0; index < 12; index++) pushToken(history, { token: "L", start: index, end: index + 0.5 });
  assert.equal(history.length, 8);
  assert.equal(history[0].start, 4);
});

test("hunt variants are reproducible from their seed and survive normalization", () => {
  const a = createHuntVariant(12345);
  assert.deepEqual(createHuntVariant(12345), a);
  assert.ok(WEATHERS.some((weather) => weather.id === a.weather));
  assert.ok(MONSTER_VARIANTS.some((monster) => monster.id === a.monster));
  assert.equal(a.charmChoices.length, CHARM_CHOICES);
  assert.equal(new Set(a.charmChoices).size, CHARM_CHOICES);
  assert.deepEqual(normalizeHuntVariant(JSON.parse(JSON.stringify(a))), a);

  const seen = new Set();
  for (let seed = 1; seed <= 60; seed++) seen.add(createHuntVariant(seed).monster);
  assert.ok(seen.size >= 3, "different seeds should produce different monsters");
});

test("broken or legacy variant data falls back to the standard hunt", () => {
  assert.deepEqual(normalizeHuntVariant(null), defaultHuntVariant());
  const repaired = normalizeHuntVariant({
    weather: "storm",
    monster: "dragon",
    secret: { id: "thunder", sequence: ["L", "L", "L"] },
    charmChoices: ["attack", "attack", "nope"],
    charm: "nope"
  });
  assert.equal(repaired.weather, "clear");
  assert.equal(repaired.monster, "standard");
  assert.deepEqual(repaired.secret, defaultHuntVariant().secret);
  assert.deepEqual(repaired.charmChoices, ["attack"]);
  assert.equal(repaired.charm, null);
});

test("monster hp and charm modifiers follow the chosen variant", () => {
  assert.equal(monsterMaxHpFor({ monster: "standard" }), 800);
  assert.equal(monsterMaxHpFor({ monster: "giant" }), Math.round(800 * 1.22));
  assert.equal(monsterMaxHpFor(null), 800);
  const plain = resolveCharmMods(null);
  assert.equal(plain.damage, 1);
  assert.equal(plain.focusDuration, 6);
  assert.equal(resolveCharmMods("vitality").maxHp, 30);
  assert.equal(resolveCharmMods("insight").focusDuration, 10);
  for (const charm of CHARMS) assert.ok(Object.keys(charm.mods).length > 0);
});

test("monster attack selection respects range and avoids repeating itself", () => {
  const near = attackWeights({ distance: 4 }).map(([attack]) => attack);
  assert.ok(near.includes("spin"));
  assert.ok(!near.includes("volley"));
  const far = attackWeights({ distance: 20 }).map(([attack]) => attack);
  assert.ok(!far.includes("spin"));
  assert.ok(far.includes("volley") && far.includes("charge"));

  const random = createRng(99);
  const counts = { fresh: 0, repeated: 0 };
  for (let index = 0; index < 2000; index++) {
    if (chooseMonsterAttack({ distance: 4, random }) === "spin") counts.fresh += 1;
    if (chooseMonsterAttack({ distance: 4, recent: ["spin", "spin"], random }) === "spin") counts.repeated += 1;
  }
  assert.ok(counts.repeated < counts.fresh * 0.5);
});
