import { Router } from "express";

const router = Router();

interface PumpCoin {
  mint: string;
  name: string;
  symbol: string;
  description?: string;
  image_uri?: string;
  twitter?: string | null;
  telegram?: string | null;
  website?: string | null;
  created_timestamp: number;
  market_cap?: number;
  usd_market_cap?: number;
  volume_24h?: number;
  usd_volume_24h?: number;
  reply_count?: number;
  nsfw?: boolean;
  is_banned?: boolean;
}

type Opportunity = "high" | "medium" | "low";

function score(t: {
  twitter?: string | null;
  telegram?: string | null;
  website?: string | null;
  description?: string;
  reply_count?: number;
  market_cap?: number;
}): { score: number; opportunity: Opportunity; isSpam: boolean } {
  let s = 0;
  if (t.twitter) s += 25;
  if (t.telegram) s += 20;
  if (t.website) s += 20;
  if (t.description && t.description.length > 30) s += 10;
  s += Math.min(15, Math.floor((t.reply_count ?? 0) / 3));
  s += Math.min(10, Math.floor((t.market_cap ?? 0) / 1000));
  const isSpam = !t.twitter && !t.telegram && !t.website && (t.reply_count ?? 0) < 2;
  const opportunity: Opportunity = s >= 65 ? "high" : s >= 35 ? "medium" : "low";
  return { score: Math.min(100, s), opportunity, isSpam };
}

function mapCoin(c: PumpCoin) {
  const meta = score(c);
  // normalize image URIs (convert ipfs:// links to gateway URLs)
  function normalizeImage(uri?: string | null) {
    if (!uri) return undefined;
    if (uri.startsWith('ipfs://')) return uri.replace(/^ipfs:\/\//, 'https://ipfs.io/ipfs/');
    return uri;
  }
  const image = normalizeImage(c.image_uri || undefined);
  const volume24h = Math.round(c.usd_volume_24h ?? c.volume_24h ?? 0);
  return {
    id: c.mint,
    name: c.name || "Unknown",
    symbol: c.symbol || "?",
    contract: c.mint,
    createdAt: c.created_timestamp,
    description: c.description || undefined,
    twitter: c.twitter || undefined,
    telegram: c.telegram || undefined,
    website: c.website || undefined,
    image: image,
    marketCap: Math.round(c.usd_market_cap ?? c.market_cap ?? 0),
    volume24h: volume24h,
    txCount: c.reply_count ?? 0,
    holders: 0,
    ...meta,
  };
}

router.get("/tokens", async (req, res) => {
  const since = Number(req.query.since) || 0;
  const source = String(req.query.source || "pump");
  // By default do not exclude recent items server-side; UI controls time filtering
  const minAgeSec = Number(req.query.minAge ?? 0); // default 0s (no minimum)
  const maxAgeSec = Number(req.query.maxAge ?? 315360000); // default large (10 years)
  const now = Date.now();
  try {
    let json: PumpCoin[] = [];
    if (source === "pump") {
      const url = `https://frontend-api-v3.pump.fun/coins?offset=0&limit=50&sort=created_timestamp&order=DESC&includeNsfw=false&_=${Date.now()}`;
      const upstream = await fetch(url, {
        headers: {
          "User-Agent": "Mozilla/5.0",
          Accept: "application/json",
          "Cache-Control": "no-cache",
        },
      });
      if (!upstream.ok) throw new Error(`pump.fun ${upstream.status}`);
      json = (await upstream.json()) as PumpCoin[];
    } else {
      // For now default to pump.fun if unknown source; future: add DexScreener support
      const url = `https://frontend-api-v3.pump.fun/coins?offset=0&limit=50&sort=created_timestamp&order=DESC&includeNsfw=false&_=${Date.now()}`;
      const upstream = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", Accept: "application/json" } });
      if (upstream.ok) json = (await upstream.json()) as PumpCoin[];
    }

    // Map and filter by since + age window
    const tokens = (json || [])
      .filter((c) => !c.is_banned)
      .map(mapCoin)
      .filter((t) => {
        if (!t.createdAt) return false;
        if (t.createdAt <= since) return false;
        const age = now - t.createdAt;
        return age >= minAgeSec * 1000 && age <= maxAgeSec * 1000;
      });

    res.json({ tokens, serverTime: Date.now() });
  } catch (e) {
    console.error("pump.fun fetch failed", e);
    res.json({ tokens: [], serverTime: Date.now() });
  }
});

export default router;
