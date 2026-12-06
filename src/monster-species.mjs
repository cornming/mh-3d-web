/* ==============================================================
   魔物種類：陸行的棘冠甲獸、在空中盤旋的嵐翼龍、鑽入地底的岩鑽甲龍。
   這裡只有純資料（體力、身體幾何、可破壞部位、模型節點名稱、介面文字），
   不依賴 Three.js，可直接在 Node 測試。
   ============================================================== */

/**
 * body：魔物身體以「尾端 → 頭端」的脊椎線段近似，數值為模型局部座標（公尺）。
 *   headZ／tailZ 線段兩端、severedTailZ 斷尾後的尾端、headFromZ／tailUntilZ 部位分界，
 *   bottom／top 身體的高度範圍（判斷跳躍攻擊打不打得到、魔物的攻擊碰不碰得到空中的獵人），
 *   radii 命中判定半徑、collisionRadii 獵人不能穿過的身體半徑。
 * parts：可破壞部位（head 對應頭部判定、tail 對應尾部判定），hp 為標準個體的部位耐久。
 * rig：GLB 模型裡會被程式單獨控制的節點名稱。
 * reach：近身攻擊的範圍（甩尾半徑、斷尾後的甩尾半徑、甩尾打得到的高度——跳得比它高就能躲過）。
 * enrageGlow：狂暴時全身紫光的強度。
 */
export const SPECIES = Object.freeze([
  Object.freeze({
    id: 'thornback',
    name: '棘冠甲獸',
    questName: '蒼林的棘冠',
    kind: 'ground',
    kindLabel: '陸行種',
    stars: 3,
    asset: 'monster',
    hp: 800,
    summary: '盤踞在蒼林深處的大型甲獸，會以衝撞、迴旋甩尾、飛撲與背棘齊射驅逐入侵者；負傷後將發出震耳咆哮並陷入狂暴。頭角與尾部可以破壞，切斷尾部能削弱甩尾的範圍。',
    tip: '飛撲與背棘齊射的落點會先在地面亮出圓圈，看到圈就離開。',
    body: Object.freeze({
      headZ: 6.3,
      tailZ: -9.7,
      severedTailZ: -5.6,
      headFromZ: 2.9,
      tailUntilZ: -3.4,
      bottom: 0.4,
      top: 5.2,
      radii: Object.freeze({ head: 1.7, body: 2.3, tail: 1.05 }),
      collisionRadii: Object.freeze({ head: 1.35, body: 2.0, tail: 0.6 })
    }),
    parts: Object.freeze({
      head: Object.freeze({ label: '頭角', hp: 200, breakTitle: '頭角破壞', icon: 'i-horn' }),
      tail: Object.freeze({ label: '尾部', hp: 180, breakTitle: '尾部切斷', icon: 'i-tail', severable: true })
    }),
    rig: Object.freeze({
      headBreak: Object.freeze(['horn_l', 'horn_r']),
      tailEnd: Object.freeze([
        'tail_segment_2', 'tail_segment_3', 'tail_segment_4',
        'tail_fin_2_l', 'tail_fin_2_r', 'tail_fin_3_l', 'tail_fin_3_r', 'tail_spike'
      ])
    }),
    reach: Object.freeze({ spin: 8.2, spinBroken: 5.8, spinHeight: 2.4 }),
    enrageGlow: 1
  }),
  Object.freeze({
    id: 'wyvern',
    name: '嵐翼龍',
    questName: '嵐空的翼影',
    kind: 'flying',
    kindLabel: '飛行種',
    stars: 3,
    asset: 'wyvern',
    hp: 740,
    summary: '乘著暴風在獵場上空盤旋的飛龍。升空後會俯衝撲擊、拍出貼地的風壓並吐出風彈，在地面則以撕咬與尾刃反擊。跳起來用空中斬擊命中，累積足夠的傷害就能把牠打落地面。頭冠與尾刃可以破壞。',
    tip: '嵐翼龍飛在空中時，按 L 跳躍、空中再按一次二段跳，接著按 J 空中斬擊才打得到牠。',
    body: Object.freeze({
      headZ: 6.0,
      tailZ: -9.6,
      severedTailZ: -5.2,
      headFromZ: 3.3,
      tailUntilZ: -2.6,
      bottom: 1.2,
      top: 5.8,
      radii: Object.freeze({ head: 1.25, body: 1.9, tail: 0.8 }),
      collisionRadii: Object.freeze({ head: 0.95, body: 1.55, tail: 0.45 })
    }),
    parts: Object.freeze({
      head: Object.freeze({ label: '頭冠', hp: 170, breakTitle: '頭冠破壞', icon: 'i-horn' }),
      tail: Object.freeze({ label: '尾刃', hp: 160, breakTitle: '尾刃切斷', icon: 'i-tail', severable: true })
    }),
    rig: Object.freeze({
      headBreak: Object.freeze(['horn_l', 'horn_r']),
      tailEnd: Object.freeze([
        'tail_segment_2', 'tail_segment_3', 'tail_segment_4', 'tail_plate_2', 'tail_plate_3',
        'tail_blade_core', 'tail_blade_wing_l', 'tail_blade_wing_r'
      ])
    }),
    reach: Object.freeze({ spin: 7.4, spinBroken: 5.2, spinHeight: 2.2 }),
    // 嵐翼龍的鱗色較淺，狂暴的紫光要淡一點，不然整隻會變成桃紅色
    enrageGlow: 0.38,
    flight: Object.freeze({
      hoverAltitude: 4.6,
      diveAltitude: 8,
      orbitDistance: 10.5,
      // 空中累積到這麼多傷害就會被打落（依個體體力倍率調整）
      knockdown: 120,
      airTime: 13
    })
  }),
  Object.freeze({
    id: 'burrower',
    name: '岩鑽甲龍',
    questName: '地鳴的岩鑽',
    kind: 'burrow',
    kindLabel: '遁地種',
    stars: 3,
    asset: 'burrower',
    hp: 860,
    summary: '背負層層岩甲、以頭部岩鑽掘地的甲龍。會鑽入地底潛行，再從獵人腳下破土突襲，也會掀起一整排岩刺、捲成球體滾動衝撞。牠潛在地底時，以空中的下落攻擊重擊土丘就能把牠震出地面。岩鑽與尾錘可以破壞。',
    tip: '岩鑽甲龍鑽進地底時，地面會隆起土丘；跳起來按 K 下落攻擊砸向土丘，就能把牠震出地面。',
    body: Object.freeze({
      headZ: 6.4,
      tailZ: -7.9,
      severedTailZ: -6.0,
      headFromZ: 2.8,
      tailUntilZ: -3.4,
      bottom: 0.2,
      top: 4.5,
      radii: Object.freeze({ head: 1.45, body: 2.6, tail: 1.0 }),
      collisionRadii: Object.freeze({ head: 1.15, body: 2.35, tail: 0.65 })
    }),
    parts: Object.freeze({
      head: Object.freeze({ label: '岩鑽', hp: 220, breakTitle: '岩鑽破壞', icon: 'i-drill' }),
      tail: Object.freeze({ label: '尾錘', hp: 200, breakTitle: '尾錘切斷', icon: 'i-tail', severable: true })
    }),
    rig: Object.freeze({
      headBreak: Object.freeze(['drill']),
      tailEnd: Object.freeze([
        'tail_club_core',
        'tail_club_spike_0', 'tail_club_spike_1', 'tail_club_spike_2',
        'tail_club_spike_3', 'tail_club_spike_4', 'tail_club_spike_5'
      ])
    }),
    reach: Object.freeze({ spin: 7.0, spinBroken: 4.8, spinHeight: 2.0 }),
    enrageGlow: 0.55,
    burrow: Object.freeze({
      depth: 6,
      speed: 13,
      // 下落攻擊落在土丘這個距離內，就會把牠震出地面
      quakeRadius: 5.5
    })
  })
]);

export const DEFAULT_SPECIES = 'thornback';

export const isSpeciesId = (id) => SPECIES.some((species) => species.id === id);

export function getSpecies(id) {
  return SPECIES.find((species) => species.id === id) || SPECIES[0];
}

/** 隨機挑一種魔物（任務看板第一次打開時使用）。 */
export function randomSpeciesId(random = Math.random) {
  return SPECIES[Math.floor(random() * SPECIES.length) % SPECIES.length].id;
}
