// pnl-card.js — PnL flex-card image generator (Trojan-style).
//
// Composites live call numbers onto the branded blank template
// (assets/pnl/pnl-card-blank.png — the re-export with sample values masked
// out; logo, footer and frame are baked in). Layout mirrors the Trojan card
// the design was copied from: pair name, big green %, time held, then a
// two-column stat block.
//
// All geometry lives in LAYOUT so nudging text after seeing a real render is
// a numbers-only change. Fails soft by design: every caller falls back to the
// plain-text message when render() throws (missing template, sharp/runtime
// issue), so a card problem can never silence the PnL feed itself.

const path = require('path');
const fs = require('fs');

let _sharp = null;
function getSharp() {
  if (!_sharp) _sharp = require('sharp');
  return _sharp;
}

const TEMPLATE = path.join(__dirname, 'assets', 'pnl', 'pnl-card-blank.png');
// Emoji PNGs (Twemoji 72px) added alongside the template. Money-mouth for the
// monster runs, rocket for big ones — matches the caption emoji tiers.
const EMOJI = {
  rocket: path.join(__dirname, 'assets', 'pnl', '1f680.png'),
  money: path.join(__dirname, 'assets', 'pnl', '1f911.png'),
};

// Template is 1536×1024; the data panel spans x≈810–1470, y≈240–930.
// PANEL_CX centers all text between the header divider and footer.
const LAYOUT = {
  width: 1536,
  height: 1024,
  panelCx: 1140,                    // horizontal center of the data panel
  pair:   { y: 350, size: 72,  color: '#FFFFFF' },
  pct:    { y: 480, size: 118, color: '#39FF88' },
  pctBad: '#FF5C7A',                // used if a losing % is ever rendered
  held:   { y: 560, size: 38,  color: '#8A99A8' },
  cols: {
    labelY: 690, valueY: 755, subY: 805,
    leftX: 990, rightX: 1290,       // column centers
    labelSize: 30, valueSize: 44, subSize: 30,
    labelColor: '#8A99A8', leftValue: '#FFFFFF', rightValue: '#39FF88',
    subColor: '#5E6B78',
  },
  emoji:  { size: 84, yOffset: -60 }, // beside the big %, vertically centered on it
};

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtMc(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

function fmtHeld(ms) {
  const m = Math.max(1, Math.floor(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${m % 60}m`;
  const d = Math.floor(h / 24);
  return `${d}d ${h % 24}h`;
}

// Text is drawn as one SVG layer — sharp rasterizes it via the host's font
// stack. DejaVu Sans ships on effectively every Linux image (incl. the deploy
// host); Arial covers local Windows testing.
const FONT = 'DejaVu Sans, Arial, sans-serif';
function svgText({ x, y, size, color, text, weight = 'bold', spacing = 0 }) {
  return `<text x="${x}" y="${y}" font-family="${FONT}" font-size="${size}" ` +
    `font-weight="${weight}" fill="${color}" text-anchor="middle"` +
    (spacing ? ` letter-spacing="${spacing}"` : '') + `>${esc(text)}</text>`;
}

// ── Milestone card ───────────────────────────────────────────────────────────
// { symbol, multiple, pnlPct: '+154%', calledMc, currentMc, calledAtTs }
async function renderMilestoneCard({ symbol, multiple, pnlPct, calledMc, currentMc, calledAtTs }) {
  const sharp = getSharp();
  if (!fs.existsSync(TEMPLATE)) throw new Error('pnl template missing: ' + TEMPLATE);

  const L = LAYOUT;
  const held = calledAtTs ? fmtHeld(Date.now() - calledAtTs) : null;
  const pairLine = `$${String(symbol || '?').toUpperCase().slice(0, 12)}/SOL`;

  const svg = `<svg width="${L.width}" height="${L.height}" xmlns="http://www.w3.org/2000/svg">
    ${svgText({ x: L.panelCx, y: L.pair.y, size: L.pair.size, color: L.pair.color, text: pairLine })}
    ${svgText({ x: L.panelCx, y: L.pct.y, size: L.pct.size, color: L.pct.color, text: pnlPct })}
    ${held ? svgText({ x: L.panelCx, y: L.held.y, size: L.held.size, color: L.held.color, text: `${held} since call`, weight: 'normal' }) : ''}
    ${svgText({ x: L.cols.leftX, y: L.cols.labelY, size: L.cols.labelSize, color: L.cols.labelColor, text: 'CALLED AT', spacing: 2 })}
    ${svgText({ x: L.cols.rightX, y: L.cols.labelY, size: L.cols.labelSize, color: L.cols.labelColor, text: 'NOW', spacing: 2 })}
    ${svgText({ x: L.cols.leftX, y: L.cols.valueY, size: L.cols.valueSize, color: L.cols.leftValue, text: `${fmtMc(calledMc)} MC` })}
    ${svgText({ x: L.cols.rightX, y: L.cols.valueY, size: L.cols.valueSize, color: L.cols.rightValue, text: `${fmtMc(currentMc)} MC` })}
    ${svgText({ x: L.cols.rightX, y: L.cols.subY, size: L.cols.subSize, color: L.cols.rightValue, text: `${multiple}x` })}
  </svg>`;

  const composites = [{ input: Buffer.from(svg), left: 0, top: 0 }];

  // Emoji garnish beside the big % — money-mouth ≥25x, rocket ≥10x.
  const emojiPath = multiple >= 25 ? EMOJI.money : multiple >= 10 ? EMOJI.rocket : null;
  if (emojiPath && fs.existsSync(emojiPath)) {
    const em = await sharp(emojiPath).resize(L.emoji.size, L.emoji.size).png().toBuffer();
    // Right of the % text; % is centered on panelCx, so offset well clear of it.
    composites.push({ input: em, left: L.panelCx + 260, top: L.pct.y + L.emoji.yOffset - Math.round(L.emoji.size / 2) });
  }

  // JPEG q88 ≈ 200KB vs ~2MB PNG — Telegram recompresses photos to JPEG
  // anyway, so shipping PNG buys nothing but upload time.
  return sharp(TEMPLATE).composite(composites).jpeg({ quality: 88 }).toBuffer();
}

// ── Weekly recap card ────────────────────────────────────────────────────────
// Same zones, recap semantics: win rate as the hero number.
// { winRatePct: 68, wins, losses, bestSymbol, bestMultiple, weekLabel }
async function renderWeeklyCard({ winRatePct, wins, losses, bestSymbol, bestMultiple, weekLabel }) {
  const sharp = getSharp();
  if (!fs.existsSync(TEMPLATE)) throw new Error('pnl template missing: ' + TEMPLATE);

  const L = LAYOUT;
  const best = bestSymbol
    ? `$${String(bestSymbol).toUpperCase().slice(0, 12)}${bestMultiple ? ` ${bestMultiple}x` : ''}`
    : '—';

  const svg = `<svg width="${L.width}" height="${L.height}" xmlns="http://www.w3.org/2000/svg">
    ${svgText({ x: L.panelCx, y: L.pair.y, size: L.pair.size, color: L.pair.color, text: 'WEEKLY RECAP' })}
    ${svgText({ x: L.panelCx, y: L.pct.y, size: L.pct.size, color: L.pct.color, text: `${Math.round(winRatePct)}% WIN` })}
    ${weekLabel ? svgText({ x: L.panelCx, y: L.held.y, size: L.held.size, color: L.held.color, text: weekLabel, weight: 'normal' }) : ''}
    ${svgText({ x: L.cols.leftX, y: L.cols.labelY, size: L.cols.labelSize, color: L.cols.labelColor, text: 'RECORD', spacing: 2 })}
    ${svgText({ x: L.cols.rightX, y: L.cols.labelY, size: L.cols.labelSize, color: L.cols.labelColor, text: 'BEST CALL', spacing: 2 })}
    ${svgText({ x: L.cols.leftX, y: L.cols.valueY, size: L.cols.valueSize, color: L.cols.leftValue, text: `${wins}W — ${losses}L` })}
    ${svgText({ x: L.cols.rightX, y: L.cols.valueY, size: L.cols.valueSize, color: L.cols.rightValue, text: best })}
  </svg>`;

  return sharp(TEMPLATE).composite([{ input: Buffer.from(svg), left: 0, top: 0 }]).jpeg({ quality: 88 }).toBuffer();
}

module.exports = { renderMilestoneCard, renderWeeklyCard };
