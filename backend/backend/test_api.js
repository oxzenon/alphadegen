// Quick test script to verify DexScreener API
const fetch = require('node-fetch');

async function testDexScreener() {
  console.log('Testing DexScreener API...\n');
  
  try {
    // Test 1: Search endpoint
    console.log('1. Testing search endpoint...');
    const searchUrl = 'https://api.dexscreener.com/latest/dex/search?q=SOL';
    const searchRes = await fetch(searchUrl);
    const searchData = await searchRes.json();
    console.log('   Status:', searchRes.status);
    console.log('   Pairs found:', searchData.pairs ? searchData.pairs.length : 0);
    if (searchData.pairs && searchData.pairs[0]) {
      console.log('   Sample token:', searchData.pairs[0].baseToken?.symbol);
    }
    
    // Test 2: Token endpoint (Solana)
    console.log('\n2. Testing Solana tokens endpoint...');
    const tokenUrl = 'https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112';
    const tokenRes = await fetch(tokenUrl);
    const tokenData = await tokenRes.json();
    console.log('   Status:', tokenRes.status);
    console.log('   Pairs found:', tokenData.pairs ? tokenData.pairs.length : 0);
    
    console.log('\n✅ DexScreener API is working!');
  } catch (err) {
    console.error('❌ Error:', err.message);
  }
}

testDexScreener();
