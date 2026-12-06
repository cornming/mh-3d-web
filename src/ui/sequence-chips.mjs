import { TOKEN_KEYS } from '../combat-moves.mjs';

/* ==============================================================
   秘傳奧義的輸入順序晶片：HUD 與任務看板共用。
   鍵盤模式顯示按鍵，觸控模式顯示動作鍵圖示（由 CSS 依 data-input 切換）。
   ============================================================== */

const SVG_NS = 'http://www.w3.org/2000/svg';
const TOKEN_ICONS = { slash: '#i-slash', charge: '#i-charge', dodge: '#i-dodge' };

function tokenIcon(href) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('class', 'icon seq__icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(SVG_NS, 'use');
  use.setAttribute('href', href);
  svg.appendChild(use);
  return svg;
}

/** 依序填入每一步的晶片（li），回傳可讀的文字說明。 */
export function buildSequenceChips(list, sequence) {
  list.replaceChildren();
  sequence.forEach((token, index) => {
    const info = TOKEN_KEYS[token];
    if (!info) return;
    const item = document.createElement('li');
    item.className = 'seq__step';
    item.dataset.token = token;
    item.title = info.label;
    const key = document.createElement('kbd');
    key.className = `keycap seq__key${info.key.length > 1 ? ' keycap--wide' : ''}`;
    key.textContent = info.key;
    item.appendChild(key);
    item.appendChild(tokenIcon(TOKEN_ICONS[info.touch] || TOKEN_ICONS.slash));
    const label = document.createElement('span');
    label.className = 'seq__label';
    label.textContent = info.label;
    item.appendChild(label);
    if (index < sequence.length - 1) item.dataset.next = 'true';
    list.appendChild(item);
  });
  return describeSequence(sequence);
}

export function describeSequence(sequence) {
  return sequence.map((token) => TOKEN_KEYS[token]?.label).filter(Boolean).join('→');
}
