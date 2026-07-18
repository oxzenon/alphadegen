// ── PnL card renderer ────────────────────────────────────────────────────────
// Renders a branded share card (PNG buffer) for a TP/SL exit event. Pure JS:
// hand-written SVG → rasterized by @resvg/resvg-js. No system libraries, no
// headless browser — safe on a constrained container.
//
// Assets (bundled under assets/pnl/, all redistributable):
//   Inter-Bold.ttf ............ OFL, headings/labels
//   JetBrainsMono-Bold.ttf .... OFL, the numbers
//   alpha-icon.png ............ AlphaDegen brand mark
//   <hex>.png ................. Twemoji 72x72 (CC-BY 4.0) — the "character"
//
// A win (TP) is green with a happy character; a loss (SL) is red with a sad one.
'use strict';

const fs = require('fs');
const path = require('path');

// @resvg/resvg-js is a NATIVE module — its .node binary is platform-specific
// (win32/darwin/linux × x64/arm, gnu/musl). If the binary for the current
// platform isn't present (e.g. node_modules built on a different OS, or an
// npm-install that skipped the optional platform dep), requiring it THROWS.
// The PnL card is a cosmetic nicety with a text fallback in the caller, so a
// missing renderer must NEVER crash boot. Load it defensively: on failure,
// Resvg stays null, pnlCardReady() returns false, and exits fall back to text.
let Resvg = null;
try {
  ({ Resvg } = require('@resvg/resvg-js'));
} catch (err) {
  console.warn('[pnlCard] @resvg/resvg-js unavailable — PnL cards disabled, exits will use text DMs:', err && err.message);
}

const ASSET_DIR = path.join(__dirname, 'assets', 'pnl');

// Read once at module load; a render call is then pure CPU (no disk I/O).
function loadAsset(name) {
  try { return fs.readFileSync(path.join(ASSET_DIR, name)); }
  catch (_) { return null; }
}
const FONT_INTER = loadAsset('Inter-Bold.ttf');
const FONT_MONO = loadAsset('JetBrainsMono-Bold.ttf');
const LOGO = loadAsset('alpha-icon.png');

// Twemoji codepoints for the characters. Two per mood so the card can vary.
const EMOJI = {
  win: ['1f680', '1f911'],   // 🚀 rocket, 🤑 money-face
  loss: ['1f62d', '1f4c9'],  // 😭 loud-cry, 📉 chart-down
};
const EMOJI_CACHE = {};
function emojiDataUri(hex) {
  if (EMOJI_CACHE[hex] !== undefined) return EMOJI_CACHE[hex];
  const buf = loadAsset(`${hex}.png`);
  const uri = buf ? `data:image/png;base64,${buf.toString('base64')}` : null;
  EMOJI_CACHE[hex] = uri;
  return uri;
}
const LOGO_URI = LOGO ? `data:image/png;base64,${LOGO.toString('base64')}` : null;

// True only when EVERYTHING needed to render is present: the native renderer
// loaded AND the fonts are bundled. Any missing piece → callers fall back to a
// text-only DM. This is what keeps a broken/absent resvg binary from ever
// reaching renderPnlCard() and throwing on a live exit.
function pnlCardReady() {
  return !!(Resvg && FONT_INTER && FONT_MONO);
}

module.exports = { renderPnlCard, pnlCardReady, _EMOJI: EMOJI };

// XML-escape text going into SVG (symbols can contain &, <, >, quotes).
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}
function fmtSol(n) {
  const v = Number(n) || 0;
  return `${v >= 0 ? '+' : ''}${v.toFixed(4)} SOL`;
}
function fmtPct(n) {
  if (n == null || !Number.isFinite(Number(n))) return '';
  const v = Number(n);
  return `${v >= 0 ? '+' : ''}${v.toFixed(0)}%`;
}
function pickEmoji(list, seedStr) {
  // Deterministic per-symbol so the same trade doesn't flip character on retry.
  let h = 0;
  for (const c of String(seedStr || '')) h = (h * 31 + c.charCodeAt(0)) | 0;
  return list[Math.abs(h) % list.length];
}

/**
 * Render a PnL card to a PNG Buffer.
 * @param {object} o
 * @param {'tp'|'sl'} o.reason        exit reason
 * @param {string}    o.symbol        token symbol (no leading $)
 * @param {number}    o.pnlSol        realized P&L in SOL (signed)
 * @param {number}   [o.gainPct]      percent move at exit (signed)
 * @param {boolean}  [o.partial]      true for a partial TP tranche
 * @param {string}   [o.subline]      optional small caption (e.g. "+40% tranche")
 * @returns {Buffer} PNG bytes
 */
function renderPnlCard(o = {}) {
  if (!pnlCardReady()) throw new Error('pnlCard: assets not loaded');
  const isWin = o.reason !== 'sl' && (Number(o.pnlSol) || 0) >= 0;
  const accent = isWin ? '#39FF88' : '#FF4D6D';
  const accentDim = isWin ? '#123D27' : '#3D1220';
  const heading = o.reason === 'sl'
    ? 'STOP-LOSS'
    : (o.partial ? 'TAKE-PROFIT · PARTIAL' : 'TAKE-PROFIT');
  const emojiHex = pickEmoji(isWin ? EMOJI.win : EMOJI.loss, o.symbol);
  const emojiUri = emojiDataUri(emojiHex);
  const W = 800, H = 420;

  const pnlText = esc(fmtSol(o.pnlSol));
  const pctText = esc(fmtPct(o.gainPct));
  const sym = esc(`$${(o.symbol || '?').toUpperCase()}`);
  const subline = esc(o.subline || (isWin ? 'Locked in. On to the next.' : 'Cut. Capital protected.'));

  // Layout: brand strip top-left, character top-right, big symbol, huge PnL,
  // percentage chip, subline. Hairline border + subtle accent glow ring.
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#0B1622"/>
      <stop offset="1" stop-color="#071018"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.78" cy="0.22" r="0.6">
      <stop offset="0" stop-color="${accent}" stop-opacity="0.16"/>
      <stop offset="1" stop-color="${accent}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="${W}" height="${H}" rx="24" fill="url(#bg)"/>
  <rect width="${W}" height="${H}" rx="24" fill="url(#glow)"/>
  <rect x="6" y="6" width="${W - 12}" height="${H - 12}" rx="20" fill="none" stroke="#163040" stroke-width="2"/>
  <rect x="0" y="0" width="10" height="${H}" rx="5" fill="${accent}"/>

  ${LOGO_URI ? `<image x="44" y="40" width="46" height="46" href="${LOGO_URI}"/>` : ''}
  <text x="${LOGO_URI ? 104 : 44}" y="60" font-family="Inter" font-weight="bold" font-size="22" fill="#FFFFFF">Alpha<tspan fill="${accent}">Degen</tspan></text>
  <text x="${LOGO_URI ? 104 : 44}" y="82" font-family="Inter" font-weight="bold" font-size="12" letter-spacing="2" fill="#5E6B78">AUTO-TRADE</text>

  ${emojiUri ? `<image x="${W - 168}" y="36" width="128" height="128" href="${emojiUri}"/>` : ''}

  <text x="44" y="172" font-family="Inter" font-weight="bold" font-size="20" letter-spacing="3" fill="${accent}">${esc(heading)}</text>
  <text x="44" y="224" font-family="Inter" font-weight="bold" font-size="40" fill="#FFFFFF">${sym}</text>

  <text x="44" y="312" font-family="JetBrains Mono" font-weight="bold" font-size="76" fill="${accent}">${pnlText}</text>

  ${pctText ? `<rect x="44" y="340" width="${18 + pctText.length * 22}" height="46" rx="10" fill="${accentDim}"/>
  <text x="${44 + (18 + pctText.length * 22) / 2}" y="372" font-family="JetBrains Mono" font-weight="bold" font-size="28" fill="${accent}" text-anchor="middle">${pctText}</text>` : ''}

  <text x="${pctText ? 80 + pctText.length * 22 : 44}" y="371" font-family="Inter" font-size="20" fill="#8A99A8">${subline}</text>
</svg>`;

  const resvg = new Resvg(svg, {
    font: { fontBuffers: [FONT_INTER, FONT_MONO], defaultFontFamily: 'Inter', loadSystemFonts: false },
    background: 'rgba(0,0,0,0)',
  });
  return resvg.render().asPng();
}
