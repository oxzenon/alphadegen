// pnl-card.js — PnL flex-card image generator.
//
// Layout modeled on the big-channel style (Solana100xCall): token name huge,
// "called at $X" beneath it, a giant green percentage as the hero, and the
// multiple below. Composites onto the branded blank template
// (assets/pnl/pnl-card-blank.png — logo header, footer, frame baked in).
//
// TEXT IS RENDERED AS VECTOR PATHS, NOT <text> ELEMENTS. The first live card
// came out with microscopic text because the deploy host has no system fonts —
// librsvg silently falls back to a 0-ish metric font. text-to-svg converts
// glyphs to <path> outlines using the BUNDLED Archivo Black ttf
// (assets/pnl/fonts/), so rendering is identical on any host, fonts or none.
//
// Fails soft by design: callers fall back to the plain-text message when
// render() throws, so a card problem can never silence the PnL feed.

const path = require('path');
const fs = require('fs');

let _sharp = null;
function getSharp() {
  if (!_sharp) _sharp = require('sharp');
  return _sharp;
}

let _tts = null;
function getTts() {
  if (!_tts) {
    const TextToSVG = require('text-to-svg');
    _tts = TextToSVG.loadSync(path.join(__dirname, 'assets', 'pnl', 'fonts', 'ArchivoBlack-Regular.ttf'));
  }
  return _tts;
}

const TEMPLATE = path.join(__dirname, 'assets', 'pnl', 'pnl-card-blank.png');
const EMOJI = {
  rocket: path.join(__dirname, 'assets', 'pnl', '1f680.png'),
  money: path.join(__dirname, 'assets', 'pnl', '1f911.png'),
};

// Template is 1536×1024; data panel spans x≈810–1470, y≈240–930.
// All geometry in one place — nudging the design is numbers-only.
const LAYOUT = {
  panelCx: 1140,
  panelMaxW: 620,                                   // hard width cap for any line
  sym:     { y: 380, size: 92,  color: '#FFFFFF' },  // token name (auto-shrinks)
  called:  { y: 435, size: 30,  color: '#8A99A8' },  // "called at $14.0K MC"
  pct:     { y: 590, size: 130, color: '#39FF88' },  // hero % (auto-shrinks)
  mult:    { y: 690, size: 56,  color: '#FFFFFF' },  // "50x"
  now:     { y: 790, size: 32,  color: '#8A99A8' },  // "now $754.1K MC"
  emoji:   { size: 90 },                             // sits right of the hero %
};

function fmtMc(n) {
  const v = Number(n);
  if (!Number.isFinite(v) || v <= 0) return '—';
  if (v >= 1e9) return `$${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `$${(v / 1e3).toFixed(1)}K`;
  return `$${v.toFixed(0)}`;
}

// One centered line of path-outlined text. Auto-shrinks until it fits maxW so a
// 12-char ticker or "+123,456%" can never overflow the panel.
function pathLine({ text, y, size, color, maxW }) {
  const tts = getTts();
  let fs2 = size;
  let w = tts.getMetrics(text, { fontSize: fs2 }).width;
  while (w > maxW && fs2 > 18) {
    fs2 -= 4;
    w = tts.getMetrics(text, { fontSize: fs2 }).width;
  }
  const d = tts.getD(text, { x: LAYOUT.panelCx, y, fontSize: fs2, anchor: 'center baseline' });
  return { svg: `<path d="${d}" fill="${color}"/>`, width: w, fontSize: fs2 };
}

// ── Milestone card ───────────────────────────────────────────────────────────
// { symbol, multiple, pnlPct: '+5,296%', calledMc, currentMc }
async function renderMilestoneCard({ symbol, multiple, pnlPct, calledMc, currentMc }) {
  const sharp = getSharp();
  if (!fs.existsSync(TEMPLATE)) throw new Error('pnl template missing: ' + TEMPLATE);

  const L = LAYOUT;
  const sym = pathLine({ text: `$${String(symbol || '?').toUpperCase().slice(0, 14)}`, y: L.sym.y, size: L.sym.size, color: L.sym.color, maxW: L.panelMaxW });
  const called = pathLine({ text: `called at ${fmtMc(calledMc)} MC`, y: L.called.y, size: L.called.size, color: L.called.color, maxW: L.panelMaxW });
  const pct = pathLine({ text: pnlPct, y: L.pct.y, size: L.pct.size, color: L.pct.color, maxW: L.panelMaxW - 40 });
  const mult = pathLine({ text: `${multiple}x`, y: L.mult.y, size: L.mult.size, color: L.mult.color, maxW: L.panelMaxW });
  const now = pathLine({ text: `now ${fmtMc(currentMc)} MC`, y: L.now.y, size: L.now.size, color: L.now.color, maxW: L.panelMaxW });

  const svg = `<svg width="1536" height="1024" xmlns="http://www.w3.org/2000/svg">
    ${sym.svg}${called.svg}${pct.svg}${mult.svg}${now.svg}
  </svg>`;

  const composites = [{ input: Buffer.from(svg), left: 0, top: 0 }];

  // Emoji garnish right of the hero % — money-mouth ≥25x, rocket ≥10x. Only
  // when there's real clearance beside the number; a wide % (e.g. +5,296%)
  // fills the panel and the emoji would overlap the glyphs, so we skip it.
  const emojiPath = multiple >= 25 ? EMOJI.money : multiple >= 10 ? EMOJI.rocket : null;
  const emojiLeft = L.panelCx + Math.round(pct.width / 2) + 24;
  if (emojiPath && fs.existsSync(emojiPath) && emojiLeft + L.emoji.size <= 1460) {
    const em = await sharp(emojiPath).resize(L.emoji.size, L.emoji.size).png().toBuffer();
    composites.push({
      input: em,
      left: emojiLeft,
      top: L.pct.y - Math.round(pct.fontSize * 0.55) - Math.round(L.emoji.size / 2) + 10,
    });
  }

  // JPEG q88 ≈ 200KB vs ~2MB PNG — Telegram recompresses to JPEG anyway.
  return sharp(TEMPLATE).composite(composites).jpeg({ quality: 88 }).toBuffer();
}

// ── Weekly recap card ────────────────────────────────────────────────────────
// { winRatePct, wins, losses, bestSymbol, bestMultiple, weekLabel }
async function renderWeeklyCard({ winRatePct, wins, losses, bestSymbol, bestMultiple, weekLabel }) {
  const sharp = getSharp();
  if (!fs.existsSync(TEMPLATE)) throw new Error('pnl template missing: ' + TEMPLATE);

  const L = LAYOUT;
  const title = pathLine({ text: 'WEEKLY RECAP', y: L.sym.y, size: 64, color: '#FFFFFF', maxW: L.panelMaxW });
  const week = weekLabel ? pathLine({ text: weekLabel, y: L.called.y, size: 26, color: L.called.color, maxW: L.panelMaxW }) : null;
  const hero = pathLine({ text: `${Math.round(winRatePct)}% WIN`, y: L.pct.y, size: 110, color: L.pct.color, maxW: L.panelMaxW });
  const record = pathLine({ text: `${wins}W — ${losses}L`, y: L.mult.y, size: 50, color: '#FFFFFF', maxW: L.panelMaxW });
  const best = bestSymbol
    ? pathLine({ text: `best $${String(bestSymbol).toUpperCase().slice(0, 12)} ${bestMultiple ? bestMultiple + 'x' : ''}`.trim(), y: L.now.y, size: 32, color: '#39FF88', maxW: L.panelMaxW })
    : null;

  const svg = `<svg width="1536" height="1024" xmlns="http://www.w3.org/2000/svg">
    ${title.svg}${week ? week.svg : ''}${hero.svg}${record.svg}${best ? best.svg : ''}
  </svg>`;

  return sharp(TEMPLATE).composite([{ input: Buffer.from(svg), left: 0, top: 0 }]).jpeg({ quality: 88 }).toBuffer();
}

module.exports = { renderMilestoneCard, renderWeeklyCard };
