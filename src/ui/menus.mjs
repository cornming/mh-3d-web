import { formatQuestClock } from '../game-rules.mjs';
import { buildSequenceChips } from './sequence-chips.mjs';

/* ==============================================================
   選單與畫面流程：載入、標題、任務看板、暫停、結算，以及
   操作說明／設定／確認三個對話框。只處理顯示、焦點與鍵盤導覽，
   遊戲本身的動作一律透過 onCommand 交回 main.mjs。
   ============================================================== */

const LOADING_TIPS = [
  '魔物出招前身體會閃爍，腳下也會浮現預警圈，看準時機翻滾就能以無敵時間穿過攻擊。',
  '攻擊頭部能造成更高的傷害；累積足夠的傷害後，魔物會失衡倒地。',
  '斬味會隨著命中逐漸下降，傷害也跟著降低——趁魔物喘息時使用砥石。',
  '切斷尾部之後，迴旋甩尾的範圍與威力都會減弱。',
  '大劍的蓄力重斬分為三段，蓄得越久威力越高，但也更容易被打斷。',
  '魔物受傷到一定程度會咆哮並陷入狂暴，動作變得更快，先拉開距離觀察。',
  '耐力不足時無法翻滾或出招，別把耐力用到見底。',
  '翻滾結束後立刻按下斬擊，能接出各武器專屬的連技。',
  '每次接任務，秘傳奧義的招式與輸入順序都會改變，出發前先記下來。',
  '在魔物攻擊命中的瞬間翻滾，就是精準迴避；之後接重斬或斬擊能發動反擊連技。',
  '飛撲前地面會亮出橘色落點，背棘齊射則會在著地處亮出紫色圓圈。',
  '看不順眼這次的天候或個體？在任務看板按「重新抽選」就能換一組。',
  '按 L 跳躍，在空中再按一次可以二段跳；起跳的瞬間有短暫無敵，也能拿來躲貼地的攻擊。',
  '空中按 J 是三段空中斬，按 K 則是砸向地面的下落斬，落地時會震出一圈衝擊。',
  '嵐翼龍飛在空中時，地面的斬擊碰不到牠；跳起來空中斬，累積傷害就能把牠打落地面。',
  '嵐翼龍俯衝前會在地面亮出落點，拍出風壓時則會亮出青色的圓圈，貼地的風壓可以跳過去。',
  '岩鑽甲龍潛入地底後會追著獵人移動，破土前腳下會亮出琥珀色的圈，看到就快離開。',
  '對著岩鑽甲龍潛行時隆起的土丘施放下落斬，就能把牠震出地面、陷入倒地。',
  '連續命中而不被擊中會累積連擊數；被打中或停手太久，連擊就會中斷。',
  '任務看板可以選擇討伐目標：陸行的棘冠甲獸、在空中盤旋的嵐翼龍，或鑽入地底的岩鑽甲龍。'
];

const SPECIES_ICONS = { ground: '#i-claw', flying: '#i-wing', burrow: '#i-burrow' };

const WEAPON_LABELS = { greatsword: '大劍', dualblades: '雙劍' };

const FOCUSABLE = 'button:not(:disabled), input:not(:disabled)';

export function createMenus({ audio, settings, onCommand, onSettingsChange }) {
  const $ = (id) => document.getElementById(id);
  const screens = {
    loading: $('screen-loading'),
    title: $('screen-title'),
    quest: $('screen-quest'),
    pause: $('screen-pause'),
    result: $('screen-result')
  };
  const dialogs = {
    controls: $('dialog-controls'),
    settings: $('dialog-settings'),
    confirm: $('dialog-confirm')
  };
  const el = {
    loadingFill: $('loading-fill'),
    loadingBar: $('loading-bar'),
    loadingStatus: $('loading-status'),
    loadingTip: $('loading-tip'),
    titleContinue: $('title-continue'),
    titleContinueNote: $('title-continue-note'),
    titleRecord: $('title-record'),
    pauseTime: $('pause-time'),
    pauseWeapon: $('pause-weapon'),
    pauseMonster: $('pause-monster'),
    pauseWeather: $('pause-weather'),
    pauseCharm: $('pause-charm'),
    pauseSecret: $('pause-secret'),
    pauseSecretKeys: $('pause-secret-keys'),
    questTitle: $('quest-title'),
    questTarget: $('quest-target'),
    questNote: $('quest-note'),
    questSpecies: $('quest-species'),
    pauseQuest: $('pause-quest'),
    intelWeather: $('intel-weather'),
    intelWeatherNote: $('intel-weather-note'),
    intelMonster: $('intel-monster'),
    intelMonsterNote: $('intel-monster-note'),
    intelSecretName: $('intel-secret-name'),
    intelSecretKeys: $('intel-secret-keys'),
    intelSecretNote: $('intel-secret-note'),
    intelCharms: $('intel-charms'),
    pauseLoad: $('pause-load'),
    saveStatus: $('save-status'),
    settingsSaveNote: $('settings-save-note'),
    result: $('result'),
    resultSub: $('result-sub'),
    resultTitle: $('result-title'),
    resultReason: $('result-reason'),
    resultSeal: $('result-seal'),
    resultRank: $('result-rank'),
    resultLedger: $('result-ledger'),
    resultRecord: $('result-record'),
    confirmTitle: $('confirm-title'),
    confirmText: $('confirm-text'),
    confirmYes: $('confirm-yes')
  };

  let weaponChoice = 'greatsword';
  let charmChoice = null;
  let confirmResolver = null;
  /** 開啟中的對話框堆疊；最上層擁有鍵盤焦點。 */
  const dialogStack = [];
  const returnFocus = new Map();

  const openScreens = () => Object.values(screens).filter((screen) => screen.classList.contains('is-open'));
  const topLayer = () => dialogStack[dialogStack.length - 1] || openScreens().pop() || null;

  /** 只保留最上層互動畫面／對話框給螢幕閱讀器與鍵盤焦點存取，其餘層標記 inert。 */
  function syncLayerInteractivity() {
    const active = topLayer();
    [...Object.values(screens), ...Object.values(dialogs)].forEach((layer) => {
      if (!layer) return;
      const visible = layer.classList.contains('is-open');
      const interactive = visible && layer === active;
      layer.inert = !interactive;
      layer.setAttribute('aria-hidden', String(!visible));
    });
  }

  /** 以安全 DOM 節點組出含粗體與標記的統計文案，不使用 innerHTML。 */
  function appendSegments(container, groups) {
    const nodes = groups.map((segments) => {
      const span = document.createElement('span');
      segments.forEach((seg) => {
        if (typeof seg === 'string') {
          span.appendChild(document.createTextNode(seg));
        } else {
          const elNode = document.createElement(seg.tag);
          elNode.textContent = seg.text;
          span.appendChild(elNode);
        }
      });
      return span;
    });
    container.replaceChildren(...nodes);
  }

  function focusFirst(container) {
    const preferred = container.querySelector('[data-autofocus]:not(:disabled)')
      || container.querySelector('.btn--primary:not(:disabled)')
      || container.querySelector('[data-menu] button:not(:disabled)')
      || container.querySelector(FOCUSABLE);
    // 先讓版面與轉場生效，避免焦點落在仍為 visibility:hidden 的元素上
    requestAnimationFrame(() => preferred?.focus({ preventScroll: true }));
  }

  function openScreen(name) {
    const screen = screens[name];
    if (!screen || screen.classList.contains('is-open')) return;
    screen.classList.add('is-open');
    syncLayerInteractivity();
    if (name !== 'loading') focusFirst(screen);
  }

  function closeScreen(name) {
    screens[name]?.classList.remove('is-open');
    syncLayerInteractivity();
  }

  function showOnly(name) {
    Object.keys(screens).forEach((key) => {
      screens[key]?.classList.toggle('is-open', key === name);
    });
    while (dialogStack.length) closeDialog(false);
    syncLayerInteractivity();
    if (name && name !== 'loading' && screens[name]) focusFirst(screens[name]);
    else if (!name) document.activeElement?.blur?.();
  }

  function openDialog(name) {
    const dialog = dialogs[name];
    if (!dialog || dialogStack.includes(dialog)) return;
    returnFocus.set(dialog, document.activeElement);
    dialogStack.push(dialog);
    dialog.classList.add('is-open');
    syncLayerInteractivity();
    focusFirst(dialog);
  }

  function closeDialog(playSound = true) {
    const dialog = dialogStack.pop();
    if (!dialog) return;
    dialog.classList.remove('is-open');
    if (dialog === dialogs.confirm && confirmResolver) {
      const resolve = confirmResolver;
      confirmResolver = null;
      resolve(false);
    }
    syncLayerInteractivity();
    if (playSound) audio.playUiBack();
    const previous = returnFocus.get(dialog);
    returnFocus.delete(dialog);
    if (previous && document.contains(previous) && !previous.closest('[inert]')) {
      previous.focus({ preventScroll: true });
    } else if (topLayer()) {
      focusFirst(topLayer());
    }
  }

  function confirm({ title, text, confirmLabel = '確定' }) {
    el.confirmTitle.textContent = title;
    el.confirmText.textContent = text;
    el.confirmYes.textContent = confirmLabel;
    openDialog('confirm');
    return new Promise((resolve) => {
      confirmResolver = resolve;
    });
  }

  function resolveConfirm(value) {
    const resolve = confirmResolver;
    confirmResolver = null;
    closeDialog(false);
    resolve?.(value);
  }

  // ---------- 指令分派 ----------

  function runCommand(command, source) {
    switch (command) {
      case 'new-hunt':
        audio.playUiConfirm();
        // 先抽出這次的狩獵變異，再打開任務看板
        onCommand('quest-open', {});
        closeScreen('title');
        openScreen('quest');
        break;
      case 'quest-back':
        audio.playUiBack();
        onCommand('quest-back', {});
        closeScreen('quest');
        openScreen('title');
        break;
      case 'reroll':
        onCommand('reroll', {});
        break;
      case 'controls':
      case 'settings':
        audio.playUiConfirm();
        openDialog(command);
        break;
      case 'close-dialog':
        closeDialog();
        break;
      case 'confirm-yes':
        audio.playUiConfirm();
        resolveConfirm(true);
        break;
      case 'confirm-no':
        audio.playUiBack();
        resolveConfirm(false);
        break;
      case 'depart':
        audio.playUiConfirm();
        onCommand('depart', { weapon: weaponChoice, charm: charmChoice });
        break;
      default:
        if (source?.disabled) return;
        if (command === 'resume') audio.playUiBack();
        else audio.playUiConfirm();
        onCommand(command, {});
    }
  }

  document.addEventListener('click', (event) => {
    const trigger = event.target.closest?.('[data-command]');
    if (trigger && !trigger.disabled) {
      runCommand(trigger.dataset.command, trigger);
      return;
    }
    const weaponCard = event.target.closest?.('[data-weapon-choice]');
    if (weaponCard) {
      audio.playUiMove();
      setWeaponChoice(weaponCard.dataset.weaponChoice);
      return;
    }
    const speciesCard = event.target.closest?.('[data-species-choice]');
    if (speciesCard) {
      audio.playUiMove();
      setSpeciesChoice(speciesCard.dataset.speciesChoice);
      return;
    }
    const charmCard = event.target.closest?.('[data-charm-choice]');
    if (charmCard) {
      audio.playCharmSelect();
      setCharmChoice(charmCard.dataset.charmChoice);
      return;
    }
    const option = event.target.closest?.('[data-setting-option]');
    if (option) {
      audio.playUiMove();
      updateSetting(option.dataset.settingOption, option.dataset.value);
    }
  });

  // 滑鼠移入與鍵盤移動焦點時給同一個輕微的提示音
  document.addEventListener('pointerover', (event) => {
    const item = event.target.closest?.('.menu__item, .btn, .loadout__card, .charm, .dice, .species__card');
    if (!item || item.disabled || item.contains(event.relatedTarget)) return;
    if (event.pointerType === 'mouse') audio.playUiMove();
  });

  /** 處理選單鍵盤操作；有畫面或對話框攔截按鍵時回傳 true。 */
  function handleKey(event) {
    const layer = topLayer();
    if (!layer || layer === screens.loading) return false;
    const key = event.key;
    const isRange = event.target instanceof HTMLInputElement && event.target.type === 'range';

    if (key === 'Escape') {
      event.preventDefault();
      if (dialogStack.length) {
        if (layer === dialogs.confirm) {
          audio.playUiBack();
          resolveConfirm(false);
        } else {
          closeDialog();
        }
      } else if (layer === screens.quest) {
        runCommand('quest-back');
      } else if (layer === screens.pause) {
        runCommand('resume');
      }
      return true;
    }

    // 在單選群組（武器卡片、畫質分段）上按左右鍵時，直接切換並選取該項目
    const activeRadio = document.activeElement?.closest?.('[role="radio"]');
    const radioGroup = activeRadio?.closest?.('[role="radiogroup"]');
    if (radioGroup && (key === 'ArrowRight' || key === 'ArrowLeft')) {
      const radios = Array.from(radioGroup.querySelectorAll('[role="radio"]:not(:disabled)'));
      if (radios.length > 1) {
        event.preventDefault();
        const idx = radios.indexOf(activeRadio);
        const step = key === 'ArrowRight' ? 1 : -1;
        const target = radios[(idx + step + radios.length) % radios.length];
        if (target.dataset.weaponChoice) setWeaponChoice(target.dataset.weaponChoice);
        else if (target.dataset.charmChoice) setCharmChoice(target.dataset.charmChoice);
        else if (target.dataset.speciesChoice) setSpeciesChoice(target.dataset.speciesChoice);
        else if (target.dataset.settingOption) updateSetting(target.dataset.settingOption, target.dataset.value);
        target.focus({ preventScroll: false });
        audio.playUiMove();
        return true;
      }
    }

    const lower = key.toLowerCase();
    const next = key === 'ArrowDown' || lower === 's' || (key === 'ArrowRight' && !isRange);
    const previous = key === 'ArrowUp' || lower === 'w' || (key === 'ArrowLeft' && !isRange);
    if (next || previous) {
      const items = Array.from(layer.querySelectorAll(FOCUSABLE)).filter((item) => item.offsetParent !== null);
      if (items.length > 0) {
        event.preventDefault();
        const current = items.indexOf(document.activeElement);
        const index = current === -1
          ? (next ? 0 : items.length - 1)
          : (current + (next ? 1 : -1) + items.length) % items.length;
        items[index].focus({ preventScroll: false });
        audio.playUiMove();
      }
      return true;
    }

    if (key === 'Tab') {
      // 讓 Tab 留在目前這一層，不會跑到被遮住的畫面
      const items = Array.from(layer.querySelectorAll(FOCUSABLE)).filter((item) => item.offsetParent !== null);
      if (items.length > 0) {
        event.preventDefault();
        const current = items.indexOf(document.activeElement);
        const step = event.shiftKey ? -1 : 1;
        items[(current + step + items.length) % items.length].focus();
      }
      return true;
    }

    return true;
  }

  // ---------- 任務看板：武器選擇 ----------

  function setWeaponChoice(mode) {
    weaponChoice = mode === 'dualblades' ? 'dualblades' : 'greatsword';
    document.querySelectorAll('[data-weapon-choice]').forEach((card) => {
      const checked = card.dataset.weaponChoice === weaponChoice;
      card.setAttribute('aria-checked', String(checked));
      card.tabIndex = checked ? 0 : -1;
    });
  }

  // ---------- 任務看板：狩獵情報與護石 ----------

  function setCharmChoice(id) {
    const cards = Array.from(el.intelCharms.querySelectorAll('[data-charm-choice]'));
    if (!cards.some((card) => card.dataset.charmChoice === id)) return;
    charmChoice = id;
    cards.forEach((card) => {
      const checked = card.dataset.charmChoice === charmChoice;
      card.setAttribute('aria-checked', String(checked));
      card.tabIndex = checked ? 0 : -1;
    });
    onCommand('charm', { charm: charmChoice });
  }

  function createCharmCard(charm) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'charm';
    card.setAttribute('role', 'radio');
    card.dataset.charmChoice = charm.id;
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'icon charm__icon');
    icon.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-charm');
    icon.appendChild(use);
    const name = document.createElement('strong');
    name.textContent = charm.name;
    const effect = document.createElement('span');
    effect.textContent = charm.effect;
    card.append(icon, name, effect);
    return card;
  }

  // ---------- 任務看板：討伐目標 ----------

  function createSpeciesCard(entry) {
    const card = document.createElement('button');
    card.type = 'button';
    card.className = 'species__card';
    card.setAttribute('role', 'radio');
    card.dataset.speciesChoice = entry.id;
    card.dataset.kind = entry.kind;
    const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    icon.setAttribute('class', 'icon species__icon');
    icon.setAttribute('aria-hidden', 'true');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', SPECIES_ICONS[entry.kind] || SPECIES_ICONS.ground);
    icon.appendChild(use);
    const name = document.createElement('strong');
    name.textContent = entry.name;
    const kind = document.createElement('span');
    kind.className = 'species__kind';
    kind.textContent = entry.kindLabel;
    card.append(icon, name, kind);
    return card;
  }

  /** 點選討伐目標卡片：交給 main.mjs 換魔物，再由 setQuestIntel 更新整張看板。 */
  function setSpeciesChoice(id) {
    const card = el.questSpecies.querySelector(`[data-species-choice="${id}"]`);
    if (!card || card.getAttribute('aria-checked') === 'true') return;
    onCommand('species', { species: id });
  }

  function syncSpeciesCards(speciesList, selected) {
    const existing = Array.from(el.questSpecies.querySelectorAll('[data-species-choice]'));
    if (existing.length !== speciesList.length) {
      existing.forEach((card) => card.remove());
      speciesList.forEach((entry) => el.questSpecies.appendChild(createSpeciesCard(entry)));
    }
    el.questSpecies.querySelectorAll('[data-species-choice]').forEach((card) => {
      const checked = card.dataset.speciesChoice === selected;
      card.setAttribute('aria-checked', String(checked));
      card.tabIndex = checked ? 0 : -1;
    });
  }

  /** 顯示這次的討伐目標，以及抽到的天候、個體、秘傳奧義與三個護石。 */
  function setQuestIntel({ species, speciesList = [], bestTimeSeconds = null, weather, monster, secret, charms, charm }) {
    if (species) {
      syncSpeciesCards(speciesList, species.id);
      el.questTitle.textContent = species.questName;
      el.questNote.textContent = species.summary;
      const best = bestTimeSeconds !== null ? `｜最快 ${formatQuestClock(bestTimeSeconds)}` : '';
      el.questTarget.textContent = `討伐　${species.name}${monster.id === 'standard' ? '' : `（${monster.label}）`}${best}`;
    }
    el.intelWeather.textContent = weather.label;
    el.intelWeatherNote.textContent = weather.description;
    el.intelMonster.textContent = monster.label;
    el.intelMonsterNote.textContent = monster.description;
    el.intelSecretName.textContent = secret.name;
    const description = buildSequenceChips(el.intelSecretKeys, secret.sequence);
    el.intelSecretKeys.setAttribute('aria-label', `輸入順序：${description}`);
    el.intelSecretNote.textContent = secret.description;

    const hadFocus = el.intelCharms.contains(document.activeElement);
    el.intelCharms.querySelectorAll('[data-charm-choice]').forEach((card) => card.remove());
    charms.forEach((item) => el.intelCharms.appendChild(createCharmCard(item)));
    charmChoice = null;
    setCharmChoice(charms.some((item) => item.id === charm) ? charm : charms[0]?.id);
    if (hadFocus) el.intelCharms.querySelector('[aria-checked="true"]')?.focus({ preventScroll: true });
  }

  // ---------- 設定 ----------

  function syncSettingsForm() {
    document.querySelectorAll('[data-setting]').forEach((input) => {
      const value = settings[input.dataset.setting];
      if (input.type === 'checkbox') {
        input.checked = Boolean(value);
      } else {
        const scale = Number(input.dataset.scale || 1);
        input.value = String(Math.round(value * scale));
        const min = Number(input.min);
        const max = Number(input.max);
        input.style.setProperty('--fill', `${((Number(input.value) - min) / (max - min)) * 100}%`);
        const output = document.querySelector(`[data-output="${input.dataset.setting}"]`);
        if (output) output.textContent = `${input.value}%`;
      }
    });
    document.querySelectorAll('[data-setting-option]').forEach((button) => {
      const checked = settings[button.dataset.settingOption] === button.dataset.value;
      button.setAttribute('aria-checked', String(checked));
      button.tabIndex = checked ? 0 : -1;
    });
  }

  function updateSetting(key, value) {
    settings[key] = value;
    syncSettingsForm();
    onSettingsChange(settings, key);
  }

  document.querySelectorAll('[data-setting]').forEach((input) => {
    input.addEventListener('input', () => {
      const key = input.dataset.setting;
      if (input.type === 'checkbox') {
        audio.playUiMove();
        updateSetting(key, input.checked);
      } else {
        updateSetting(key, Number(input.value) / Number(input.dataset.scale || 1));
      }
    });
  });

  // ---------- 各畫面的資料 ----------

  function setLoading(progress, status) {
    const value = Math.min(1, Math.max(0.04, progress));
    el.loadingFill.style.setProperty('--value', value.toFixed(3));
    el.loadingBar.setAttribute('aria-valuenow', String(Math.round(value * 100)));
    if (status) el.loadingStatus.textContent = status;
  }

  function setTitleState({ hasSave, saveSummary, stats, records }) {
    el.titleContinue.disabled = !hasSave;
    el.titleContinueNote.textContent = hasSave ? saveSummary : '尚無存檔';
    const groups = [
      ['狩獵紀錄　', { tag: 'b', text: String(stats.victories) }, ' 勝 ', { tag: 'b', text: String(stats.defeats) }, ' 敗']
    ];
    if (records.bestTimeSeconds !== null) {
      groups.push(['最快討伐　', { tag: 'b', text: formatQuestClock(records.bestTimeSeconds) }]);
    }
    if (records.bestRank) {
      groups.push(['最高評價　', { tag: 'b', text: String(records.bestRank) }]);
    }
    appendSegments(el.titleRecord, groups);
    el.settingsSaveNote.textContent = hasSave ? saveSummary : '尚無存檔';
  }

  function setPauseState({ remainingSeconds, weaponMode, hasSave, intel = null }) {
    el.pauseTime.textContent = formatQuestClock(remainingSeconds);
    el.pauseWeapon.textContent = WEAPON_LABELS[weaponMode] || WEAPON_LABELS.greatsword;
    el.pauseLoad.disabled = !hasSave;
    if (intel) {
      if (intel.species) el.pauseQuest.textContent = intel.species.questName;
      el.pauseMonster.textContent = intel.monster.label;
      el.pauseWeather.textContent = intel.weather.label;
      el.pauseCharm.textContent = intel.equippedCharm ? intel.equippedCharm.name : '未攜帶';
      el.pauseSecret.textContent = intel.secret.name;
      const description = buildSequenceChips(el.pauseSecretKeys, intel.secret.sequence);
      el.pauseSecretKeys.setAttribute('aria-label', `輸入順序：${description}`);
    }
  }

  function setSaveStatus(message) {
    el.saveStatus.textContent = message;
  }

  function showResult({ victory, reason, rank, rows, recordItems, isNewBestTime = false }) {
    el.result.dataset.outcome = victory ? 'clear' : 'failed';
    el.resultSub.textContent = victory ? 'QUEST COMPLETE' : 'QUEST FAILED';
    el.resultTitle.textContent = victory ? '任務達成' : '任務失敗';
    el.resultReason.textContent = reason;
    el.resultSeal.dataset.rank = rank || 'none';
    el.resultRank.textContent = rank || '—';
    el.resultSeal.setAttribute('aria-label', rank ? `任務評價 ${rank}` : '未取得評價');
    el.resultLedger.replaceChildren(...rows.map(({ label, value, unit = '', tone = '' }) => {
      const row = document.createElement('div');
      const term = document.createElement('dt');
      term.textContent = label;
      const detail = document.createElement('dd');
      detail.textContent = value;
      if (tone) detail.dataset.tone = tone;
      if (unit) {
        const small = document.createElement('small');
        small.textContent = unit;
        detail.appendChild(small);
      }
      row.append(term, detail);
      return row;
    }));

    el.resultRecord.replaceChildren();
    recordItems.forEach((segments, idx) => {
      if (idx > 0) el.resultRecord.appendChild(document.createTextNode('　'));
      segments.forEach((seg) => {
        if (typeof seg === 'string') el.resultRecord.appendChild(document.createTextNode(seg));
        else {
          const node = document.createElement(seg.tag);
          node.textContent = seg.text;
          el.resultRecord.appendChild(node);
        }
      });
    });
    if (isNewBestTime) {
      const em = document.createElement('em');
      em.textContent = '刷新紀錄';
      el.resultRecord.appendChild(em);
    }

    showOnly('result');
  }

  el.loadingTip.textContent = LOADING_TIPS[Math.floor(Math.random() * LOADING_TIPS.length)];
  setWeaponChoice(weaponChoice);
  syncSettingsForm();
  syncLayerInteractivity();

  return {
    openScreen,
    closeScreen,
    showOnly,
    openDialog,
    confirm,
    handleKey,
    isOpen: () => Boolean(topLayer()),
    hasDialog: () => dialogStack.length > 0,
    setLoading,
    setTitleState,
    setPauseState,
    setSaveStatus,
    showResult,
    setWeaponChoice,
    setQuestIntel,
    syncSettingsForm
  };
}
