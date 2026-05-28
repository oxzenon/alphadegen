const fetch = require('node-fetch');

async function run(){
  const url = 'https://api.dexscreener.com/latest/dex/search?q=new';
  const r = await fetch(url, { timeout: 15000 });
  const fetched = await r.json();
  const arr = Array.isArray(fetched) ? fetched : (Array.isArray(fetched.pairs) ? fetched.pairs : (Array.isArray(fetched.results) ? fetched.results : []));
  const items = arr.map(p => ({
    symbol: (p.baseToken && p.baseToken.symbol) || (p.baseToken && p.baseToken.name) || p.tokenSymbol || null,
    baseSymbol: p.baseToken && p.baseToken.symbol || null,
    quoteSymbol: p.quoteToken && p.quoteToken.symbol || null,
    pairAddress: p.pairAddress || (p.pair && p.pair.address) || null,
    chainId: p.chainId || p.chain || null,
    priceUsd: p.priceUsd || p.priceNative || null,
    volume24h: (p.volume && p.volume.h24) || p.volume24h || null,
    liquidityUsd: (p.liquidity && (p.liquidity.usd || p.liquidityUsd)) || p.liquidityUsd || null,
    fdv: p.fdv || p.marketCap || null
  })).filter(x => x && x.symbol);

  console.log('mapped items count:', items.length);
  console.log('first 5 items:', JSON.stringify(items.slice(0,5), null, 2));
}

run().catch(e=>{console.error('error', e && e.message); process.exit(1)});
