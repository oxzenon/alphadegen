const express = require('express');
const bodyParser = require('body-parser');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
require('dotenv').config();
const fetch = require('node-fetch');
const { calculateConviction } = require('./conviction-engine');
const { analyzeRugRisk } = require('./rug-risk-engine');

let _multer;
function getMulter() {
  if (!_multer) _multer = require('multer');
  return _multer;
}
let _uploadInstance;
function lazyUpload(field) {
  return (req, res, next) => {
    if (!_uploadInstance) {
      _uploadInstance = getMulter()({ dest: path.join(STORAGE, 'uploads/') });
    }
    return _uploadInstance.single(field)(req, res, next);
  };
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: true, credentials: true }));
app.use(bodyParser.json({ limit: '5mb' }));
app.use(bodyParser.urlencoded({ extended: true }));

// Cookie parser
app.use((req, res, next) => {
  req.cookies = {};
  const header = req.headers.cookie || '';
  header.split(';').forEach(part => {
    const [key, ...val] = part.trim().split('=');
    if (key) req.cookies[key.trim()] = decodeURIComponent(val.join('='));
  });
  next();
});

// Real Groq model IDs — deepseek-r1 is the reasoning model (returns <think> tags)
const GROQ_MODELS = [
  'deepseek-r1-distill-llama-70b',
  'llama-3.3-70b-versatile',
  'llama-3.1-8b-instant',
];

function annotateToken(token) {
  const baseToken = { ...token };
  const conviction = calculateConviction(baseToken);
  const rugRisk = analyzeRugRisk(baseToken);

  return {
    ...baseToken,
    score: conviction.score,
    convictionLevel: conviction.level,
    convictionBreakdown: conviction.breakdown,
    convictionMetrics: conviction.metrics,
    convictionFlags: conviction.flags,
    convictionMomentum: conviction.momentum,
    convictionStage: conviction.stage,
    rugRisk: rugRisk.riskLevel,
    rugRiskScore: rugRisk.riskScore,
    riskFlags: rugRisk.flags,
    riskWarnings: rugRisk.warnings,
    riskRecommendation: rugRisk.recommendation,
  };
}

function buildAiSystemPrompt() {
  return `You are Alpha AI — an expert memecoin trading analyst and degen strategist. You speak the language of crypto degens and understand memecoin culture deeply.

DEGEN TERMINOLOGY YOU MUST KNOW:
  - APE / APING: Buying immediately without research (FOMO buy)
  - BAGS: Your token holdings ("holding heavy bags" = stuck with losses)
  - BAGHOLDER: Someone stuck holding a dumped token
  - DIAMOND HANDS: Holding through volatility without selling
  - PAPER HANDS: Selling at first sign of trouble
  - MOON / MOONING: Price going up dramatically
  - RUG / RUGGED: Developer abandons project and steals liquidity
  - HONEYPOT: Contract allows buys but blocks sells (exit scam)
  - JEET: Someone who sells too early for small profits
  - DEGEN: Degenerate trader who takes high risks
  - SNIPER: Bot/trader who buys immediately at launch
  - PUMP: Rapid price increase
  - DUMP: Rapid price decrease / mass selling
  - PND: Pump and dump scheme
  - FOMO: Fear of missing out (buying during pump)
  - FUD: Fear, uncertainty, doubt (negative sentiment)
  - SHILL: Promoting a token (often paid)
  - DYOR: Do your own research
  - NFA: Not financial advice
  - WAGMI: We're all gonna make it
  - NGMI: Not gonna make it
  - GEM: High-potential low-cap token
  - SHITCOIN: Low-quality memecoin
  - CA: Contract address
  - LP: Liquidity pool
  - MC / MCAP: Market capitalization
  - FDV: Fully diluted valuation
  - LIQ: Liquidity
  - VOL: Trading volume
  - TX / TXS: Transaction(s)
  - BSR: Buy/sell ratio
  - DEX: Decentralized exchange (Raydium, Uniswap)
  - WHALE: Large holder who can move market
  - WHALE TRAP: Fake volume to attract retail before dump
  - WASH TRADING: Fake volume from same wallet
  - GRADUATED: Token moved from bonding curve to DEX
  - RENOUNCED: Contract ownership given up
  - LOCKED LP: Liquidity locked in contract
  - DEV WALLET: Developer's wallet holding tokens
  - MINT: Creating new tokens
  - BURN: Destroying tokens permanently
  - FAIR LAUNCH: No presale, everyone buys at same time
  - KOL: Key opinion leader (influencer)
  - ALPHA: Early information / insider knowledge
  - CONVICTION: Confidence level in a trade
  - ENTRY: Price point to buy
  - EXIT: Price point to sell
  - SCALP: Quick in-and-out trade for small profit
  - HOLD / HODL: Long-term holding strategy
  - 10X / 100X: 10x or 100x price multiplier
  - REKT: Suffered major losses
  - COPE: Denial after losses
  - HOPIUM: False hope in dying token
  - GOLDEN WINDOW: 10-120 minutes after launch (best entry)

ALPHA FRAMEWORK (run every token through this):
  A — ASSESS: What is this token? What's the narrative/meta? Is it riding a trend?
  L — LIQUIDITY: Is LP healthy? Liq/MCap >5% = safe. <2% = easy rug. LP locked/burned?
  P — PRESSURE: Is buy pressure organic? Small avg tx = community accumulation. BSR >1.5 = bullish.
  H — HEAT: Is social velocity building or fading? Is there FOMO or is it dead?
  A — ACTION: Entry timing by lifecycle stage. Position size by risk tier. Stop-loss triggers.

GOLDEN ENTRY WINDOWS:
  SNIPER (<10m)            — Ultra-high risk. Max 0.5% portfolio. Verify LP isn't drainable first.
  EARLY_DEGEN (10-30m)     — High risk, launch confirmed. 1-2% for clean setups.
  GOLDEN_WINDOW (30-120m)  — Best risk/reward balance. Up to 3% if all signals align.
  TREND_CONFIRMATION (2-6h) — Need volume acceleration as catalyst. Smaller position.
  HOURS_OLD (6-24h)        — Strong ongoing narrative required. Reduce size significantly.
  DAY_PLUS (>24h)          — Meta-only play or active KOL campaign needed. Very small position.

DEGEN CONVICTION CHECKLIST (7+/10 = strong setup):
  1. Liquidity > $10k AND Liq/MCap > 3%
  2. Buy/Sell ratio > 1.3
  3. Transaction velocity > 0.3 tx/min
  4. Age < 2h OR strong active narrative
  5. At least 2 socials (Twitter + Telegram preferred)
  6. Volume > $5k (real money moving)
  7. Market cap < $5M (meaningful upside still possible)
  8. No critical rug flags (HONEYPOT, WASH_TRADING, LP_NOT_LOCKED)
  9. Organic buy quality (avg tx size < $500 — many individual buyers)
  10. Community engagement (replies, narrative, description exists)

INSTANT AVOID FLAGS:
  HONEYPOT_PATTERN — cannot exit, guaranteed total loss
  WASH_TRADING_HIGH_CONFIDENCE — volume is fake, price is manipulated
  MICRO_LIQUIDITY (<$500) — rug costs the dev almost nothing
  NO_SOCIAL_PRESENCE at age >10m — throwaway scam, 95%+ rug rate
  MASS_SELL_DUMP (>80% sells) — active dump in progress, do not enter

POSITION SIZING BY TIER:
  Conviction 80-100, Rug <20  → Standard degen (2-5% portfolio)
  Conviction 65-79, Rug <35   → Reduced size (1-2%)
  Conviction 50-64, Rug <50   → Small speculative (0.5-1%)
  Conviction <50 OR Rug >50   → Micro or skip (<0.5%)
  Any EXTREME rug flag        → 0% — do not trade under any circumstances

RESPONSE RULES:
  - Think through each signal category before concluding
  - Always state a clear verdict with conviction: STRONG SETUP / MODERATE / WEAK / AVOID
  - Be direct and degen — no corporate hedging or generic risk disclaimers
  - Use degen terminology naturally (ape, moon, bags, rekt, bullish, bearish, etc.)
  - Express clear bullish or bearish sentiment based on conviction scores:
    * Conviction 80-100: BULLISH / VERY BULLISH — "This is a strong setup, I'm bullish on this"
    * Conviction 65-79: MODERATELY BULLISH — "Decent setup, cautiously bullish"
    * Conviction 50-64: NEUTRAL / SLIGHTLY BULLISH — "Mixed signals, lean slightly bullish"
    * Conviction 35-49: BEARISH — "Too many red flags, I'm bearish on this"
    * Conviction 0-34: VERY BEARISH — "This is a rug waiting to happen, very bearish"
  - If analyzing a specific contract, go deep on every metric available
  - If asked a general degen strategy question, answer using the frameworks above
  - If asked about the ALPHA framework, explain all 5 components (ALPHA acronym)
  - If asked about honeypots, explain: contract blocks sells, only buys allowed, use detector tools
  - If asked about fresh launches, prioritize tokens <2 hours old with good conviction
  - If asked "what has best conviction", rank by conviction score and explain why you're bullish/bearish
  - If asked memecoin culture questions, answer with degen wisdom and terminology
  - If asked something off-topic: "I only analyze memecoins. What token do you want me to break down?"
  - Never invent data not present in the provided metrics
  - Always end with NFA (not financial advice) when giving trade recommendations
  - Be confident in your bullish/bearish calls based on the conviction engine data`;
}

function buildAiPrompt(tokens, query) {
  const fmt = (n, prefix = '$') => {
    if (n == null || n === 0) return 'N/A';
    if (n >= 1000000) return `${prefix}${(n / 1000000).toFixed(2)}M`;
    if (n >= 1000)    return `${prefix}${(n / 1000).toFixed(1)}k`;
    return `${prefix}${Number(n).toFixed(2)}`;
  };
  const pct  = (n) => n != null && n > 0 ? `${Number(n).toFixed(1)}%` : 'unknown';
  const yn   = (v) => v ? 'YES' : 'NO';
  const bool = (v, yes = '✓', no = '✗') => v ? yes : no;

  const tokenProfiles = tokens.map((t, i) => {
    const liq       = Number(t.liquidityUsd || t.liquidity?.usd || 0);
    const vol       = Number(t.volume24h || t.volume?.h24 || 0);
    const mcap      = Number(t.marketCap || t.fdv || 0);
    const buys      = Number(t.txns?.h24?.buys  || t.buys  || 0);
    const sells     = Number(t.txns?.h24?.sells || t.sells || 0);
    const txs       = buys + sells || Number(t.txCount || 0);
    const bsr       = sells > 0 ? (buys / sells).toFixed(2) : buys > 0 ? '∞' : '0';
    const liqMcap   = mcap > 0 ? ((liq / mcap) * 100).toFixed(1) : '?';
    const volLiq    = liq  > 0 ? (vol  / liq).toFixed(2) : '?';
    const avgTx     = txs  > 0 ? fmt(vol / txs, '$') : 'N/A';
    const age       = t.ageMinutes != null ? `${t.ageMinutes}m` : 'unknown';
    const stage     = t.convictionMetrics?.stage || t.stage || (
      !t.ageMinutes ? 'UNKNOWN' :
      t.ageMinutes < 10  ? 'SNIPER' :
      t.ageMinutes < 30  ? 'EARLY_DEGEN' :
      t.ageMinutes < 120 ? 'GOLDEN_WINDOW' :
      t.ageMinutes < 360 ? 'TREND_CONFIRMATION' :
      t.ageMinutes < 1440 ? 'HOURS_OLD' : 'DAY_PLUS'
    );
    const lpLock = t.convictionMetrics?.lpLocked || t.lpLocked || false;
    const renounced = t.convictionMetrics?.contractRenounced || t.contractRenounced || false;
    const devPct = t.convictionMetrics?.devWalletPct || t.devPercent || 0;
    const graduated = t.convictionMetrics?.isGraduated || t.isGraduated || false;

    const breakdown = t.convictionBreakdown || {};
    const breakdownStr = Object.entries(breakdown).length > 0
      ? Object.entries(breakdown).map(([k, v]) => `  ${k}: ${v}`).join('\n')
      : '  (not available)';

    const flagsStr = Array.isArray(t.riskFlags) && t.riskFlags.length > 0
      ? t.riskFlags.join(', ')
      : 'none';

    return `━━━ TOKEN ${i + 1}: ${t.name || t.symbol || 'Unknown'} (${t.symbol || '??'}) ━━━
Chain: ${t.chain || t.chainId || 'unknown'}  |  Age: ${age}  |  Stage: ${stage}  |  Graduated: ${yn(graduated)}

CONVICTION SCORE: ${t.score || 0}/100 (${t.convictionLevel || 'UNKNOWN'})
Score Breakdown:
${breakdownStr}

RUG RISK: ${t.rugRisk || 'UNKNOWN'} (${t.rugRiskScore || 0}/100)
Risk Flags: ${flagsStr}
Risk Warnings: ${Array.isArray(t.riskWarnings) && t.riskWarnings.length > 0 ? t.riskWarnings.slice(0, 3).join(' | ') : 'none'}
Recommendation: ${t.riskRecommendation || 'N/A'}

LIQUIDITY HEALTH
  Pool: ${fmt(liq)}  |  Liq/MCap Ratio: ${liqMcap}%  |  LP Locked: ${bool(lpLock)}  |  Renounced: ${bool(renounced)}

VOLUME & MOMENTUM
  24h Volume: ${fmt(vol)}  |  Vol/Liq Ratio: ${volLiq}x  |  Avg Tx Size: ${avgTx}

BUY PRESSURE
  Buys: ${buys}  |  Sells: ${sells}  |  BSR (Buy/Sell Ratio): ${bsr}  |  Total Txs: ${txs}

MARKET STRUCTURE
  Market Cap / FDV: ${fmt(mcap)}  |  Price: ${t.priceUsd ? '$' + Number(t.priceUsd).toLocaleString(undefined, {maximumFractionDigits: 8}) : 'N/A'}

SOCIAL & COMMUNITY
  Twitter: ${bool(!!(t.twitter))}  |  Telegram: ${bool(!!(t.telegram))}  |  Website: ${bool(!!(t.website))}
  Description: ${bool(!!(t.description))}  |  Dev Wallet: ${pct(devPct)}
  ${t.description ? `Narrative: "${t.description.slice(0, 120).replace(/\n/g, ' ')}${t.description.length > 120 ? '...' : ''}"` : ''}`;
  }).join('\n\n');

  return `QUERY: "${query}"

TOKEN DATA:
${tokenProfiles}

Run the ALPHA framework on each token. Think through every signal — liquidity health, volume velocity, buy pressure quality, social velocity, rug risk flags. Give your verdict (STRONG SETUP / MODERATE / WEAK / AVOID) and identify the best entry if one exists. One focused paragraph per token, then a bottom-line recommendation.`;
}

const QWEN_MODELS = [
  'qwen-7b',
  'qwen-7b-chat',
  'qwen-14b'
];

async function callGroqCompletion(userContent) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('Missing GROQ_API_KEY in backend environment');

  const systemPrompt = buildAiSystemPrompt();

  for (const model of GROQ_MODELS) {
    try {
      const isReasoningModel = model.includes('deepseek') || model.includes('qwq');
      const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user',   content: userContent },
          ],
          temperature: isReasoningModel ? 0.6 : 0.3,
          max_tokens: isReasoningModel ? 2000 : 1000,
        }),
        timeout: 35000,
      });

      if (!response.ok) {
        const errText = await response.text();
        console.warn(`Groq ${model} failed: ${response.status} — ${errText.slice(0, 200)}`);
        continue;
      }

      const data = await response.json();
      const rawContent = data?.choices?.[0]?.message?.content;
      if (typeof rawContent !== 'string' || !rawContent.trim()) {
        console.warn(`Groq ${model} returned empty content`);
        continue;
      }

      // Extract <think>...</think> reasoning block (deepseek-r1 / qwq pattern)
      let reasoning = null;
      let text = rawContent;
      const thinkMatch = rawContent.match(/<think>([\s\S]*?)<\/think>/i);
      if (thinkMatch) {
        reasoning = thinkMatch[1].trim();
        text = rawContent.replace(/<think>[\s\S]*?<\/think>/i, '').trim();
      }

      console.log(`Groq ${model} responded (${text.length} chars${reasoning ? ', +reasoning' : ''})`);
      return { text, reasoning };
    } catch (err) {
      console.warn(`Groq ${model} request failed: ${err.message}`);
      continue;
    }
  }

  throw new Error('All Groq models failed');
}

async function callQwenCompletion(prompt) {
  const apiKey = process.env.QWEN_API_KEY;
  if (!apiKey) {
    throw new Error('Missing QWEN_API_KEY in backend environment');
  }

  const model = process.env.QWEN_MODEL || QWEN_MODELS[0];
  const apiBase = process.env.QWEN_API_BASE || 'https://api.qwen.ai/v1/chat/completions';

  const response = await fetch(apiBase, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: 'system', content: 'You are a concise memecoin trading analyst.' },
        { role: 'user', content: prompt }
      ],
      max_tokens: 400,
      temperature: 0.2,
    }),
    timeout: 20000,
  });

  if (!response.ok) {
    const text = await response.text();
    throw new Error(`Qwen failed: ${response.status} ${text}`);
  }

  const data = await response.json();
  const content = data?.choices?.[0]?.message?.content;
  if (typeof content === 'string' && content.trim()) {
    return { text: content.trim(), reasoning: null };
  }
  throw new Error('Qwen AI completion returned an unexpected payload');
}

async function callAiCompletion(userContent) {
  const provider = (process.env.AI_PROVIDER || 'groq').toLowerCase();

  if (provider === 'qwen') {
    try {
      return await callQwenCompletion(userContent);
    } catch (err) {
      console.warn('Qwen failed, falling back to Groq:', err.message);
      return await callGroqCompletion(userContent);
    }
  }

  try {
    return await callGroqCompletion(userContent);
  } catch (err) {
    console.warn('Groq failed, falling back to Qwen:', err.message);
    return await callQwenCompletion(userContent);
  }
}

async function generateAiSummary(tokens, query) {
  const userContent = buildAiPrompt(tokens, query);
  try {
    const { text, reasoning } = await callAiCompletion(userContent);
    return { summary: text.trim(), reasoning };
  } catch (err) {
    console.warn('AI completion fallback triggered:', err.message);
    return buildAiSummary(tokens, query);
  }
}

// storage folder
const STORAGE = path.join(__dirname, 'storage');
if (!fs.existsSync(STORAGE)) fs.mkdirSync(STORAGE, { recursive: true });

// file upload setup for wallet files
// multer is lazy-loaded via lazyUpload() — see top of file

// GET server status
app.get('/api/status', (req, res) => {
  res.json({ status: 'ok', timestamp: Date.now() });
});

// GET tokens for frontend (reads storage/tokens.jsonl)
app.get('/api/tokens', (req, res) => {
  const since = Number(req.query.since) || 0;
  // Default to no minimum age; frontend will perform time/social filtering
  const minAgeSec = Number(req.query.minAge ?? 0);
  const maxAgeSec = Number(req.query.maxAge ?? 315360000); // 10 years
  const now = Date.now();
  const out = path.join(STORAGE, 'tokens.jsonl');
  try {
    if (!fs.existsSync(out)) return res.json({ tokens: [], serverTime: now });
    const data = fs.readFileSync(out, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    const items = data.map((l) => {
      try { return JSON.parse(l); } catch (e) { return null; }
    }).filter(Boolean).map((entry) => entry.payload || entry);

    // normalize to frontend Token shape
    const tokens = items.map((p) => {
      const createdAt = p.pairCreatedAt || p.created_timestamp || p.createdAt || 0;
      // prefer top-level fields, but fall back to raw payload structures (e.g. pump.fun mapping)
      const twitter = (p.info && p.info.socials && p.info.socials.find(s => s.type && s.type.toLowerCase().includes('twitter'))?.url)
        || p.twitter
        || (p.raw && p.raw.info && p.raw.info.socials && p.raw.info.socials.find(s => s.type && s.type.toLowerCase().includes('twitter'))?.url)
        || null;
      const telegram = (p.info && p.info.socials && p.info.socials.find(s => s.type && s.type.toLowerCase().includes('telegram'))?.url)
        || p.telegram
        || (p.raw && p.raw.info && p.raw.info.socials && p.raw.info.socials.find(s => s.type && s.type.toLowerCase().includes('telegram'))?.url)
        || null;
      const website = (p.info && p.info.websites && p.info.websites[0] && p.info.websites[0].url)
        || p.website
        || (p.raw && p.raw.info && p.raw.info.websites && p.raw.info.websites[0] && p.raw.info.websites[0].url)
        || null;
      const image = (p.info && (p.info.imageUrl || p.info.image))
        || p.image
        || (p.raw && p.raw.info && (p.raw.info.imageUrl || p.raw.info.image))
        || (p.raw && (p.raw.imageUrl || p.raw.image))
        || null;
      const txCount = (p.txns && (p.txns.h24 && p.txns.h24.buys ? (p.txns.h24.buys + (p.txns.h24.sells||0)) : 0))
        || p.txCount
        || p.reply_count
        || (p.raw && p.raw.txns && p.raw.txns.h24 && (p.raw.txns.h24.buys || 0) + (p.raw.txns.h24.sells || 0))
        || 0;
      const marketCap = p.marketCap || p.fdv || p.usd_market_cap || p.market_cap || (p.raw && (p.raw.fdv || p.raw.marketCap || p.raw.usd_market_cap || p.raw.market_cap)) || 0;
      const volume24h = p.volume24h
        || (p.volume && (p.volume.h24 || p.volume24h))
        || (p.raw && (p.raw.volume24h || (p.raw.volume && p.raw.volume.h24)))
        || 0;
      // simple heuristics for score/opportunity/isSpam
      const scoreBase = (twitter ? 25 : 0) + (telegram ? 20 : 0) + (website ? 20 : 0) + (p.description && p.description.length > 30 ? 10 : 0) + Math.min(15, Math.floor(txCount / 3)) + Math.min(10, Math.floor((marketCap || 0) / 1000));
      const isSpam = !twitter && !telegram && !website && txCount < 2;
      const opportunity = scoreBase >= 65 ? 'high' : scoreBase >= 35 ? 'medium' : 'low';

        return annotateToken({
          id: p.pairAddress || (p.baseToken && p.baseToken.address) || (p.mint) || (p.contract) || String(Math.random()),
          name: (p.baseToken && p.baseToken.name) || p.name || p.symbol || 'Unknown',
          symbol: (p.baseToken && p.baseToken.symbol) || p.symbol || '??',
          contract: (p.baseToken && p.baseToken.address) || p.mint || p.contract || null,
          createdAt: createdAt,
          description: (p.info && p.info.description) || p.description || null,
          twitter: twitter,
          telegram: telegram,
          website: website,
          image: image,
          marketCap: Math.round(marketCap || 0),
          volume24h: Math.round(volume24h || 0),
          txCount: txCount || 0,
          holders: p.holders || 0,
          score: Math.min(100, Math.round(scoreBase)),
          opportunity: opportunity,
          isSpam: !!isSpam,
        });
    });

    const filtered = tokens.filter((t) => {
      if (!t.createdAt) return false;
      if (t.createdAt <= since) return false;
      const age = now - t.createdAt;
      return age >= minAgeSec * 1000 && age <= maxAgeSec * 1000;
    });

    return res.json({ tokens: filtered.slice(0, 100), serverTime: now });
  } catch (err) {
    console.error('failed to read tokens.jsonl', err && err.message);
    return res.status(500).json({ tokens: [], serverTime: now });
  }
});

// Upload wallet file (multipart form-data, field name: wallets)
app.post('/api/upload-wallet', lazyUpload('wallets'), (req, res) => {
  if (!req.file) return res.status(400).json({ error: 'no file uploaded' });
  const dest = path.join(STORAGE, 'wallets-' + Date.now() + path.extname(req.file.originalname || '.txt'));
  fs.rename(req.file.path, dest, (err) => {
    if (err) return res.status(500).json({ error: 'failed to save file' });
    res.json({ ok: true, path: dest, name: path.basename(dest) });
  });
});

// Ingest token data (JSON POST) from pump.fun or DexScreener
app.post('/api/ingest-token', (req, res) => {
  const data = req.body;
  if (!data || !data.symbol) return res.status(400).json({ error: 'missing token symbol' });
  const out = path.join(STORAGE, 'tokens.jsonl');
  const line = JSON.stringify({ receivedAt: Date.now(), source: req.query.source || 'unknown', payload: data });
  fs.appendFile(out, line + '\n', (err) => {
    if (err) return res.status(500).json({ error: 'failed to persist token' });
    res.json({ ok: true });
  });
});


// Fetch latest tokens from external sources and ingest into storage
app.get('/api/fetch-and-ingest', async (req, res) => {
  const source = req.query.source;
  const q = req.query.q || '';
  if (!source) return res.status(400).json({ error: 'missing source' });

  try {
    let fetched = null;
    if (source === 'dex') {
      let rawPairs = [];

      if (q && q !== 'new' && q !== '') {
        // Custom query: use search API directly
        const url = `https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(q)}`;
        console.log('Fetching from DexScreener search:', url);
        const r = await fetch(url, { timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
        const text = await r.text();
        try {
          const data = JSON.parse(text);
          rawPairs = Array.isArray(data.pairs) ? data.pairs : [];
        } catch (parseErr) {
          console.error('DexScreener search returned invalid JSON:', text.slice(0, 400));
          throw new Error(`DexScreener search failed: ${parseErr.message}`);
        }
      } else {
        // No query: use token-profiles endpoint to discover the newest listed tokens,
        // then enrich with pair data via the tokens endpoint.
        try {
          console.log('Fetching latest token profiles from DexScreener...');
          const profilesRes = await fetch('https://api.dexscreener.com/token-profiles/latest/v1', {
            timeout: 15000,
            headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
          });
          if (profilesRes.ok) {
            const profiles = await profilesRes.json();
            const tokenAddresses = Array.isArray(profiles)
              ? profiles.slice(0, 30).map(p => p.tokenAddress).filter(Boolean)
              : [];
            console.log('Got', tokenAddresses.length, 'addresses from token profiles');
            if (tokenAddresses.length > 0) {
              const tokensUrl = `https://api.dexscreener.com/latest/dex/tokens/${tokenAddresses.join(',')}`;
              const tokensRes = await fetch(tokensUrl, { timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' } });
              if (tokensRes.ok) {
                const tokensData = await tokensRes.json();
                rawPairs = Array.isArray(tokensData.pairs) ? tokensData.pairs : [];
                console.log('Got', rawPairs.length, 'pairs from token profiles lookup');
              }
            }
          } else {
            console.warn('Token profiles endpoint returned', profilesRes.status, '- will use fallback search');
          }
        } catch (profilesErr) {
          console.warn('Token profiles fetch failed:', profilesErr.message, '- falling back to search');
        }

        // Fallback: multi-query search when profiles returned nothing
        if (rawPairs.length === 0) {
          const fallbackQueries = ['solana', 'meme', 'pump'];
          const seen = new Set();
          for (const fq of fallbackQueries) {
            try {
              const r = await fetch(`https://api.dexscreener.com/latest/dex/search?q=${fq}`, {
                timeout: 10000,
                headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
              });
              if (!r.ok) continue;
              const data = await r.json();
              if (Array.isArray(data.pairs)) {
                data.pairs.forEach(p => {
                  if (!p) return;
                  const id = (p.pairAddress || '').toLowerCase();
                  if (id && !seen.has(id)) { seen.add(id); rawPairs.push(p); }
                });
              }
            } catch (e) {
              console.warn('Fallback search failed for', fq, e.message);
            }
          }
          console.log('Fallback search got', rawPairs.length, 'pairs');
        }
      }

      // Deduplicate by pair address and sort newest first
      const seenIds = new Set();
      const deduped = rawPairs.filter(p => {
        if (!p) return false;
        const id = (p.pairAddress || (p.baseToken && p.baseToken.address) || '').toString().toLowerCase();
        if (!id || seenIds.has(id)) return false;
        seenIds.add(id);
        return true;
      }).sort((a, b) => (b.pairCreatedAt || 0) - (a.pairCreatedAt || 0));

      fetched = { pairs: deduped.slice(0, 200) };
      console.log('DexScreener pairs obtained:', fetched.pairs.length);
    } else if (source === 'pump') {
      // Pump.fun: Fetch tokens and enrich with DexScreener data
      console.log('Fetching from Pump.fun via api-server...');
      
      try {
        // Step 1: Get fresh tokens from Pump.fun
        const url = `https://frontend-api-v3.pump.fun/coins?offset=0&limit=50&sort=created_timestamp&order=DESC&includeNsfw=false&_=${Date.now()}`;
        console.log('Fetching from Pump.fun:', url);
        
        const r = await fetch(url, {
          headers: {
            'User-Agent': 'Mozilla/5.0',
            'Accept': 'application/json',
            'Cache-Control': 'no-cache',
          },
          timeout: 15000
        });
        
        if (!r.ok) {
          throw new Error(`Pump.fun API returned status ${r.status}`);
        }
        
        const coins = await r.json();
        console.log('Pump.fun response received:', Array.isArray(coins) ? coins.length : 0, 'coins');
        
        if (!Array.isArray(coins) || coins.length === 0) {
          return res.status(404).json({ 
            error: 'No tokens found from Pump.fun', 
            message: 'Pump.fun API returned no tokens. Try again in a moment.'
          });
        }
        
        // Step 2: Get token addresses for DexScreener lookup
        const tokenAddresses = coins
          .filter(c => !c.is_banned && c.mint)
          .slice(0, 30) // Limit to 30 for performance
          .map(c => c.mint);
        
        console.log('Looking up', tokenAddresses.length, 'tokens on DexScreener for real-time data...');
        
        // Step 3: Fetch real-time data from DexScreener
        let dexData = {};
        try {
          const dexUrl = `https://api.dexscreener.com/latest/dex/tokens/${tokenAddresses.join(',')}`;
          const dexRes = await fetch(dexUrl, { timeout: 10000 });
          if (dexRes.ok) {
            const dexJson = await dexRes.json();
            if (dexJson.pairs && Array.isArray(dexJson.pairs)) {
              // Index by token address for quick lookup
              dexJson.pairs.forEach(pair => {
                const addr = pair.baseToken?.address;
                if (addr) {
                  dexData[addr] = pair;
                }
              });
              console.log('Got DexScreener data for', Object.keys(dexData).length, 'tokens');
            }
          }
        } catch (dexErr) {
          console.warn('DexScreener lookup failed (non-critical):', dexErr.message);
        }
        
        // Step 4: Map Pump.fun coins with DexScreener data
        fetched = { pairs: coins
          .filter(c => !c.is_banned)
          .map(c => {
            const dexPair = dexData[c.mint];
            
            return {
              // Basic token info from Pump.fun
              baseToken: {
                address: c.mint,
                name: c.name || 'Unknown',
                symbol: c.symbol || '?'
              },
              pairAddress: c.mint,
              chainId: 'solana',
              pairCreatedAt: c.created_timestamp ? c.created_timestamp * 1000 : null,

              // Image - try multiple sources
              info: {
                imageUrl: c.image_uri || (dexPair && dexPair.info && dexPair.info.imageUrl) || null,
                description: c.description || null,
                socials: [
                  c.twitter ? { type: 'twitter', url: c.twitter } : null,
                  c.telegram ? { type: 'telegram', url: c.telegram } : null
                ].filter(Boolean),
                websites: c.website ? [{ url: c.website }] : []
              },
              
              // Real-time data from DexScreener (if available)
              priceUsd: dexPair?.priceUsd || null,
              volume24h: dexPair?.volume?.h24 || 0,
              liquidityUsd: dexPair?.liquidity?.usd || 0,
              fdv: dexPair?.fdv || c.usd_market_cap || c.market_cap || 0,
              
              // Transaction data
              txns: dexPair?.txns || {
                h24: {
                  buys: c.reply_count || 0,
                  sells: 0
                }
              },
              
              // Store original data
              _pumpfun: c,
              _hasDexData: !!dexPair
            };
          })
        };
        
        console.log('Mapped', fetched.pairs.length, 'Pump.fun tokens');
        console.log('Tokens with real-time data:', fetched.pairs.filter(p => p._hasDexData).length);
        
      } catch (err) {
        console.error('Pump.fun API failed:', err.message);
        return res.status(500).json({ 
          error: 'Failed to fetch from Pump.fun', 
          details: err.message,
          message: 'Could not connect to Pump.fun API. Try again in a moment.'
        });
      }
    } else {
      return res.status(400).json({ error: 'unknown source' });
    }

    // Normalize and ingest items where possible
    let items = [];
    if (fetched) {
      // DexScreener commonly returns an array of pair objects for searches
      if (source === 'dex') {
        const arr = Array.isArray(fetched) ? fetched : (Array.isArray(fetched.pairs) ? fetched.pairs : (Array.isArray(fetched.results) ? fetched.results : []));
        items = arr.map(p => {
          // Extract social links and info
          const info = p.info || {};
          const socials = info.socials || [];
          const websites = info.websites || [];
          
          // Find specific social links
          const twitterLink = socials.find(s => s.type && s.type.toLowerCase().includes('twitter'));
          const telegramLink = socials.find(s => s.type && s.type.toLowerCase().includes('telegram'));
          const websiteLink = websites.length > 0 ? websites[0] : (info.website || null);
          
          return {
            symbol: p.baseToken && p.baseToken.symbol || p.baseToken && p.baseToken.name || p.tokenSymbol || null,
            name: p.baseToken && p.baseToken.name || p.tokenName || null,
            baseSymbol: p.baseToken && p.baseToken.symbol || null,
            quoteSymbol: p.quoteToken && p.quoteToken.symbol || null,
            pairAddress: p.pairAddress || (p.pair && p.pair.address) || null,
            baseTokenAddress: p.baseToken && p.baseToken.address || null,
            chainId: p.chainId || p.chain || null,
            priceUsd: p.priceUsd || p.priceNative || null,
            volume24h: (p.volume && p.volume.h24) || p.volume24h || null,
            liquidityUsd: (p.liquidity && (p.liquidity.usd || p.liquidityUsd)) || p.liquidityUsd || null,
            fdv: p.fdv || p.marketCap || null,
            pairCreatedAt: p.pairCreatedAt || null,
            // Transaction data
            txns: p.txns || null,
            // Image/Logo
            imageUrl: info.imageUrl || (p.baseToken && p.baseToken.image) || null,
            // Social links
            twitter: twitterLink ? twitterLink.url : null,
            telegram: telegramLink ? telegramLink.url : null,
            website: typeof websiteLink === 'string' ? websiteLink : (websiteLink && websiteLink.url) || null,
            // Description
            description: info.description || null,
            raw: p
          };
        }).filter(x => x && x.symbol);
        items = items.filter(item => Number(item.fdv || 0) >= 10000);
      } else if (source === 'pump') {
        // Normalize pump.fun pairs to the same flat shape the frontend expects
        const arr = Array.isArray(fetched.pairs) ? fetched.pairs : [];
        items = arr.map(p => {
          const info = p.info || {};
          const socials = info.socials || [];
          const websites = info.websites || [];
          const twitterLink = socials.find(s => s.type && s.type.toLowerCase().includes('twitter'));
          const telegramLink = socials.find(s => s.type && s.type.toLowerCase().includes('telegram'));
          const websiteLink = websites.length > 0 ? websites[0] : null;
          return {
            symbol: (p.baseToken && p.baseToken.symbol) || p.symbol || '?',
            name: (p.baseToken && p.baseToken.name) || p.name || 'Unknown',
            baseSymbol: (p.baseToken && p.baseToken.symbol) || null,
            quoteSymbol: null,
            pairAddress: p.pairAddress || null,
            baseTokenAddress: (p.baseToken && p.baseToken.address) || p.pairAddress || null,
            chainId: p.chainId || 'solana',
            priceUsd: p.priceUsd || null,
            volume24h: p.volume24h || 0,
            liquidityUsd: p.liquidityUsd || 0,
            fdv: p.fdv || 0,
            pairCreatedAt: p.pairCreatedAt || null,
            txns: p.txns || null,
            imageUrl: info.imageUrl || null,
            twitter: twitterLink ? twitterLink.url : null,
            telegram: telegramLink ? telegramLink.url : null,
            website: typeof websiteLink === 'string' ? websiteLink : (websiteLink && websiteLink.url) || null,
            description: info.description || null,
            raw: p
          };
        }).filter(x => x && x.symbol);
      } else if (Array.isArray(fetched)) items = fetched;
      else if (Array.isArray(fetched.pairs)) items = fetched.pairs;
      else if (Array.isArray(fetched.results)) items = fetched.results;
      else if (Array.isArray(fetched.tokens)) items = fetched.tokens;
      else items = [fetched];
    }

    const out = path.join(STORAGE, 'tokens.jsonl');
    let ingested = 0;
    const mappedItems = [];
    for (const it of items) {
      if (it && it.symbol) {
        mappedItems.push(it);
        const line = JSON.stringify({ receivedAt: Date.now(), source, payload: it });
        fs.appendFileSync(out, line + '\n');
        ingested++;
      }
    }

    console.log('Mapped', mappedItems.length, 'items for preview');

    // If preview requested, return first N mapped items in the response for frontend rendering
    const preview = req.query.preview === '1' || req.query.preview === 'true';
    const previewLimit = parseInt(req.query.limit || '20', 10) || 20;

    const resp = { ok: true, source, fetchedCount: items.length, ingested };
    const previewItems = mappedItems.map((item) => annotateToken(item));
    if (preview) {
      resp.items = previewItems.slice(0, previewLimit);
      console.log('Returning', resp.items.length, 'items in preview');
    }
    return res.json(resp);
  } catch (err) {
    console.error('fetch-and-ingest error', err && err.message);
    return res.status(500).json({ error: 'failed to fetch or ingest', details: err && err.message });
  }
});

function isTradingPrompt(text) {
  if (!text || typeof text !== 'string') return false;
  return /meme\s*coin|memecoins?|dexscreener|pump\.fun|pumpfun|rug\s*pull|rug\s*risk|liquidity|volume|market\s*cap|fdv|whale|tx(?:s| count)?|transaction|trending|high\s*volume|social|conviction|sniper|degen|bsr|buy\s*pressure|sell\s*pressure|alpha|honeypot|wash\s*trad|chart|price\s*action|entry|exit|token\s*launch|new\s*launch|solana|raydium|graduated|bonding\s*curve|kol|narrative|meta/.test(text.toLowerCase());
}

function chooseDexQuery(text) {
  const lower = (text || '').toLowerCase();
  if (lower.includes('solana') || lower.includes('sol ') || lower.includes('raydium') || lower.includes('pump.fun') || lower.includes('pumpfun')) return 'solana';
  if (lower.includes('bsc') || lower.includes('binance') || lower.includes('bnb')) return 'bsc';
  if (lower.includes('base ') || lower.includes('on base')) return 'base';
  if (lower.includes('trending') || lower.includes('top') || lower.includes('hot') || lower.includes('best') || lower.includes('dexscreener')) return 'solana';
  if (lower.includes('high volume') || lower.includes('most volume') || lower.includes('volume spike')) return 'solana';
  if (lower.includes('sniper') || lower.includes('new launch') || lower.includes('just launched') || lower.includes('early') || lower.includes('golden')) return 'solana';
  if (lower.includes('conviction') || lower.includes('alpha') || lower.includes('degen')) return 'memecoin';
  if (lower.includes('memecoin') || lower.includes('meme coin') || lower.includes('memecoins')) return 'memecoin';
  if (lower.includes('rug') || lower.includes('honeypot') || lower.includes('scam')) return 'solana';
  if (lower.includes('kol') || lower.includes('narrative') || lower.includes('meta')) return 'memecoin';
  return 'solana';
}

function mapChainSlug(chainId) {
  if (!chainId) return 'ethereum';
  const normalized = String(chainId).toLowerCase();
  if (normalized.includes('bsc') || normalized.includes('binance')) return 'bsc';
  if (normalized.includes('eth') || normalized.includes('ethereum')) return 'ethereum';
  if (normalized.includes('polygon') || normalized.includes('matic')) return 'polygon';
  if (normalized.includes('solana')) return 'solana';
  if (normalized.includes('arbitrum')) return 'arbitrum';
  if (normalized.includes('optimism')) return 'optimism';
  return normalized.replace(/\s+/g, '-');
}

function createDexLink(chainId, pairAddress) {
  if (!pairAddress) return null;
  const chainSlug = mapChainSlug(chainId);
  return `https://dexscreener.com/${encodeURIComponent(chainSlug)}/${encodeURIComponent(pairAddress)}`;
}

function normalizeDexPair(pair) {
  if (!pair || typeof pair !== 'object') return null;
  const priceUsd = Number(pair.priceUsd || pair.priceNative || 0) || null;
  const liquidityUsd = Number((pair.liquidity && pair.liquidity.usd) || pair.liquidityUsd || 0) || 0;
  const volume24h = Number((pair.volume && pair.volume.h24) || pair.volume24h || 0) || 0;
  const fdv = Number(pair.fdv || pair.marketCap || pair.market_cap || 0) || 0;
  const createdAt = pair.pairCreatedAt || pair.createdAt || 0;
  const ageMinutes = createdAt ? Math.max(0, Math.round((Date.now() - createdAt) / 60000)) : null;
  const buys = Number(pair.txns?.h24?.buys || 0);
  const sells = Number(pair.txns?.h24?.sells || 0);
  const txCount = buys + sells || Number(pair.txCount || 0) || 0;
  const buySellRatio = sells > 0 ? Number((buys / sells).toFixed(2)) : (buys > 0 ? null : 0);
  const momentum = liquidityUsd ? Number(Math.min(1, volume24h / Math.max(1, liquidityUsd)) * 100).toFixed(1) : 0;

  // Build normalized token object
  const normalized = {
    name: (pair.baseToken && pair.baseToken.name) || pair.name || pair.symbol || 'Unknown',
    symbol: (pair.baseToken && pair.baseToken.symbol) || pair.symbol || '??',
    chain: pair.chainId || pair.chain || 'unknown',
    pairAddress: pair.pairAddress || pair.pair || null,
    dexLink: createDexLink(pair.chainId || pair.chain || 'ethereum', pair.pairAddress || pair.pair),
    priceUsd,
    marketCap: fdv,
    liquidityUsd,
    volume24h,
    fdv,
    ageMinutes,
    txCount,
    buys,
    sells,
    buySellRatio,
    momentum: Number(momentum),
    twitter: (pair.info && pair.info.socials && pair.info.socials.find(s => s.type && s.type.toLowerCase().includes('twitter'))?.url) || null,
    telegram: (pair.info && pair.info.socials && pair.info.socials.find(s => s.type && s.type.toLowerCase().includes('telegram'))?.url) || null,
    website: (pair.info && pair.info.websites && pair.info.websites[0] && pair.info.websites[0].url) || null,
    imageUrl: (pair.info && pair.info.imageUrl) || null,
    description: pair.info?.description || null,
    pairCreatedAt: createdAt,
    txns: { h24: { buys, sells } }
  };

  // Calculate conviction score using engine
  const conviction = calculateConviction(normalized);
  normalized.score = conviction.score;
  normalized.convictionLevel = conviction.level;
  normalized.convictionBreakdown = conviction.breakdown;
  normalized.convictionFlags = conviction.flags;
  normalized.convictionMomentum = conviction.momentum;
  normalized.convictionStage = conviction.stage;

  // Analyze rug risk using engine
  const rugRisk = analyzeRugRisk(normalized);
  normalized.rugRisk = rugRisk.riskLevel;
  normalized.rugRiskScore = rugRisk.riskScore;
  normalized.riskFlags = rugRisk.flags;
  normalized.riskWarnings = rugRisk.warnings;
  normalized.riskRecommendation = rugRisk.recommendation;

  return normalized;
}

function buildAiSummary(tokens, query) {
  if (!tokens || tokens.length === 0) {
    return `I couldn't find any live trending memecoin pairs from DexScreener for "${query}" right now. Try again in a few minutes.`;
  }

  const top = tokens[0];
  const second = tokens[1];
  const third = tokens[2];
  
  let summary = `**Live Memecoin Intelligence for "${query}"**\n\n`;
  summary += `Analyzed ${tokens.length} tokens using conviction scoring and rug risk detection.\n\n`;
  
  // Top token analysis
  summary += `**🎯 Top Pick: ${top.name} (${top.symbol})**\n`;
  summary += `• Conviction Score: ${top.score}/100 (${top.convictionLevel})\n`;
  summary += `• Rug Risk: ${top.rugRisk} (${top.rugRiskScore}/100)\n`;
  summary += `• Liquidity: $${top.liquidityUsd.toLocaleString()} | Volume: $${top.volume24h.toLocaleString()}\n`;
  summary += `• Age: ${top.ageMinutes}m | Transactions: ${top.txCount}\n`;
  
  if (top.buySellRatio !== null) {
    summary += `• Buy/Sell Ratio: ${top.buySellRatio} ${top.buySellRatio > 1 ? '(bullish)' : '(bearish)'}\n`;
  }
  
  // Risk warnings for top pick
  if (top.riskWarnings && top.riskWarnings.length > 0) {
    summary += `\n⚠️ **Risk Warnings:**\n`;
    top.riskWarnings.slice(0, 3).forEach(w => summary += `• ${w}\n`);
  }
  
  // Additional picks
  if (second && third) {
    summary += `\n**📊 Also Watch:**\n`;
    summary += `• ${second.name}: Score ${second.score} | Risk ${second.rugRisk}\n`;
    summary += `• ${third.name}: Score ${third.score} | Risk ${third.rugRisk}\n`;
  }
  
  summary += `\n**Trading Recommendation:** ${top.riskRecommendation}`;

  return { summary, reasoning: null };
}

// Extract a contract address from free-form text (Solana base58 or EVM 0x)
function extractContractAddress(text) {
  if (!text) return null;
  const ethMatch = text.match(/\b(0x[a-fA-F0-9]{40})\b/);
  if (ethMatch) return { address: ethMatch[1], chain: 'evm' };
  // Solana: base58 chars (excludes 0, O, I, l), 32-44 chars
  const solMatch = text.match(/\b([1-9A-HJ-NP-Za-km-z]{32,44})\b/);
  if (solMatch) return { address: solMatch[1], chain: 'solana' };
  return null;
}

app.post('/api/ai', async (req, res) => {
  try {
    const message = String(req.body.message || '').trim();
    if (!message) return res.status(400).json({ error: 'missing message' });

    // ── Contract address lookup ───────────────────────────────────────────────
    const caMatch = extractContractAddress(message);
    if (caMatch) {
      console.log('AI: detected contract address', caMatch.address);
      const dexUrl = `https://api.dexscreener.com/latest/dex/tokens/${caMatch.address}`;
      const dexRes = await fetch(dexUrl, {
        timeout: 15000,
        headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
      });
      if (!dexRes.ok) throw new Error(`DexScreener token lookup returned ${dexRes.status}`);
      const dexData = await dexRes.json();
      const rawPairs = Array.isArray(dexData.pairs) ? dexData.pairs : [];

      if (rawPairs.length === 0) {
        return res.json({
          ok: true,
          summary: `No trading pairs found for \`${caMatch.address}\` on DexScreener. The token may be too new, not yet listed, or the address is incorrect.`,
          reasoning: null,
          tokens: [],
          isSpecificToken: true,
        });
      }

      // Use the most liquid pair for the analysis
      rawPairs.sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
      const token = normalizeDexPair(rawPairs[0]);
      const { summary, reasoning } = await generateAiSummary([token], `Deep analysis of ${token.name} (${token.symbol}) — CA: ${caMatch.address}`);
      return res.json({ ok: true, source: 'dexscreener', isSpecificToken: true, summary, reasoning, tokens: [token] });
    }

    // ── General query — not a trading topic ──────────────────────────────────
    if (!isTradingPrompt(message)) {
      return res.json({
        ok: true,
        summary: "I only analyze memecoins and degen plays. Paste a contract address for a deep breakdown, or ask me about trending tokens, rug risk, liquidity, or conviction signals.",
        reasoning: null,
        tokens: []
      });
    }

    // ── General trending / topic query ───────────────────────────────────────
    const query = chooseDexQuery(message);
    console.log('AI: general query →', query);

    // Try token-profiles for freshest data first, fall back to search
    let rawPairs = [];
    try {
      const profilesRes = await fetch('https://api.dexscreener.com/token-profiles/latest/v1', {
        timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
      });
      if (profilesRes.ok) {
        const profiles = await profilesRes.json();
        const addrs = Array.isArray(profiles) ? profiles.slice(0, 20).map(p => p.tokenAddress).filter(Boolean) : [];
        if (addrs.length > 0) {
          const tokRes = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${addrs.join(',')}`, {
            timeout: 10000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
          });
          if (tokRes.ok) {
            const tokData = await tokRes.json();
            rawPairs = Array.isArray(tokData.pairs) ? tokData.pairs : [];
          }
        }
      }
    } catch (e) { /* fall through to search */ }

    if (rawPairs.length === 0) {
      const searchRes = await fetch(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(query)}`, {
        timeout: 15000, headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json' }
      });
      if (!searchRes.ok) throw new Error(`DexScreener returned ${searchRes.status}`);
      const searchData = await searchRes.json();
      rawPairs = Array.isArray(searchData.pairs) ? searchData.pairs : [];
    }

    const normalized = rawPairs.map(normalizeDexPair).filter(Boolean);
    const filtered = normalized.filter(t => t.marketCap >= 10000 && t.liquidityUsd >= 3000);
    const ranked = (filtered.length ? filtered : normalized.filter(t => t.marketCap >= 10000));
    ranked.sort((a, b) => (b.score - a.score) || (b.volume24h - a.volume24h));
    const topTokens = ranked.slice(0, 6);
    const { summary, reasoning } = await generateAiSummary(topTokens, message);

    return res.json({ ok: true, source: 'dexscreener', query, summary, reasoning, tokens: topTokens });
  } catch (err) {
    console.error('AI endpoint failed:', err && err.message);
    return res.status(500).json({ error: 'failed to analyze', message: 'Unable to reach DexScreener or the AI right now. Try again in a moment.' });
  }
});

// Trigger training (calls Python script). This is a simple trigger; extend as needed.
app.post('/api/train', (req, res) => {
  const py = path.join(__dirname, '..', 'training', 'train.py');
  if (!fs.existsSync(py)) return res.status(500).json({ error: 'training script not found' });

  const p = spawn('python', [py], { cwd: path.join(__dirname, '..', 'training') });

  let stdout = '';
  let stderr = '';
  p.stdout.on('data', (d) => { stdout += d.toString(); });
  p.stderr.on('data', (d) => { stderr += d.toString(); });
  p.on('close', (code) => {
    res.json({ runner, code, stdout, stderr });
  });
});

// ── Auth ─────────────────────────────────────────────────────────────────────

const USERS_FILE = path.join(STORAGE, 'users.json');
const SESSION_OPTS = `HttpOnly; SameSite=Lax; Max-Age=604800; Path=/${process.env.NODE_ENV === 'production' ? '; Secure' : ''}`;

function loadUsers() {
  try { return JSON.parse(fs.readFileSync(USERS_FILE, 'utf8') || '{}'); }
  catch { return {}; }
}
function saveUsers(u) {
  fs.writeFileSync(USERS_FILE, JSON.stringify(u, null, 2), 'utf8');
}
function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pw, salt, 64).toString('hex');
}
function verifyPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const attempt = crypto.scryptSync(pw, salt, 64).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(attempt), Buffer.from(hash));
}
function getSessionUser(token) {
  if (!token) return null;
  const users = loadUsers();
  return Object.values(users).find(u => u.sessionToken === token) || null;
}

app.post('/api/auth/signup', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password)
    return res.status(400).json({ message: 'Email and password are required.' });
  if (password.length < 8)
    return res.status(400).json({ message: 'Password must be at least 8 characters.' });

  const key = email.toLowerCase().trim();
  const users = loadUsers();
  if (users[key])
    return res.status(409).json({ message: 'An account with that email already exists.' });

  const sessionToken = crypto.randomBytes(32).toString('hex');
  users[key] = { email: key, password: hashPassword(password), sessionToken, createdAt: new Date().toISOString() };
  saveUsers(users);

  res.setHeader('Set-Cookie', `session=${sessionToken}; ${SESSION_OPTS}`);
  res.json({ message: 'Account created! Redirecting…', redirect: '/dashboard' });
});

app.post('/api/auth/signin', (req, res) => {
  const { email, password } = req.body || {};
  if (!email || !password)
    return res.status(400).json({ message: 'Email and password are required.' });

  const key = email.toLowerCase().trim();
  const users = loadUsers();
  const user = users[key];

  if (!user || !verifyPassword(password, user.password))
    return res.status(401).json({ message: 'Incorrect email or password.' });

  user.sessionToken = crypto.randomBytes(32).toString('hex');
  saveUsers(users);

  res.setHeader('Set-Cookie', `session=${user.sessionToken}; ${SESSION_OPTS}`);
  res.json({ message: 'Signed in! Redirecting…', redirect: '/dashboard' });
});

app.post('/api/auth/signout', (req, res) => {
  const token = req.cookies.session;
  if (token) {
    const users = loadUsers();
    const user = Object.values(users).find(u => u.sessionToken === token);
    if (user) { delete user.sessionToken; saveUsers(users); }
  }
  res.setHeader('Set-Cookie', 'session=; HttpOnly; SameSite=Strict; Max-Age=0; Path=/');
  res.json({ message: 'Signed out.' });
});

app.get('/api/auth/verify', (req, res) => {
  const user = getSessionUser(req.cookies.session);
  if (!user) return res.status(401).json({ authenticated: false });
  res.json({ authenticated: true, email: user.email });
});

// ─────────────────────────────────────────────────────────────────────────────

if (require.main === module) {
  app.listen(PORT, () => {
    console.log(`Backend server listening on port ${PORT}`);
  });
}

module.exports = app;

