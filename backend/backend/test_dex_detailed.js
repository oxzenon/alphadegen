// Detailed test of DexScreener API to debug "token not found" issue
const fetch = require('node-fetch');

async function testDexScreenerDetailed() {
  console.log('=== Testing DexScreener API ===\n');
  
  try {
    // Test the SOL token endpoint
    const url = 'https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112';
    console.log('1. Fetching from:', url);
    console.log('   (This gets all pairs with SOL as base or quote token)\n');
    
    const response = await fetch(url);
    console.log('2. Response status:', response.status);
    console.log('   Response headers:', response.headers.get('content-type'));
    
    const data = await response.json();
    console.log('\n3. Response structure:');
    console.log('   - Has pairs?', !!data.pairs);
    console.log('   - Pairs count:', data.pairs ? data.pairs.length : 0);
    
    if (data.pairs && data.pairs.length > 0) {
      console.log('\n4. First pair sample:');
      const first = data.pairs[0];
      console.log('   - Chain:', first.chainId);
      console.log('   - Base Token:', first.baseToken?.symbol);
      console.log('   - Quote Token:', first.quoteToken?.symbol);
      console.log('   - Pair Address:', first.pairAddress);
      console.log('   - Created At:', first.pairCreatedAt ? new Date(first.pairCreatedAt).toLocaleString() : 'N/A');
      console.log('   - Volume 24h:', first.volume?.h24);
      console.log('   - Has Image?', !!first.info?.imageUrl);
      console.log('   - Has Socials?', first.info?.socials?.length || 0);
      
      // Sort by creation time
      const sorted = [...data.pairs].sort((a, b) => {
        return (b.pairCreatedAt || 0) - (a.pairCreatedAt || 0);
      });
      
      console.log('\n5. Newest token (after sorting):');
      const newest = sorted[0];
      console.log('   - Symbol:', newest.baseToken?.symbol);
      console.log('   - Created:', newest.pairCreatedAt ? new Date(newest.pairCreatedAt).toLocaleString() : 'N/A');
      console.log('   - Age:', newest.pairCreatedAt ? Math.round((Date.now() - newest.pairCreatedAt) / 60000) + ' minutes ago' : 'N/A');
      
      console.log('\n6. Oldest token (after sorting):');
      const oldest = sorted[sorted.length - 1];
      console.log('   - Symbol:', oldest.baseToken?.symbol);
      console.log('   - Created:', oldest.pairCreatedAt ? new Date(oldest.pairCreatedAt).toLocaleString() : 'N/A');
      
      console.log('\n✅ API is working correctly!');
      console.log('   Backend should be able to fetch and display tokens.');
    } else {
      console.log('\n❌ No pairs found in response');
      console.log('   Full response:', JSON.stringify(data, null, 2).slice(0, 500));
    }
    
  } catch (err) {
    console.error('\n❌ Error:', err.message);
    console.error('   Stack:', err.stack);
  }
}

testDexScreenerDetailed();
