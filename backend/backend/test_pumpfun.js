// Test Pump.fun API connection
require('dotenv').config();
const fetch = require('node-fetch');

async function testPumpfunAPI() {
  console.log('=== Testing Pump.fun API Connection ===\n');
  
  const pumpPortalKey = process.env.PUMPPORTAL_API_KEY;
  const customUrl = process.env.PUMPFUN_API_URL;
  
  console.log('Configuration:');
  console.log('- PUMPPORTAL_API_KEY:', pumpPortalKey ? '✅ Set' : '❌ Not set');
  console.log('- PUMPFUN_API_URL:', customUrl ? '✅ Set' : '❌ Not set');
  console.log('');
  
  // Test 1: PumpPortal API
  if (pumpPortalKey) {
    console.log('1. Testing PumpPortal API...');
    try {
      const url = 'https://pumpportal.fun/api/data/tokens/latest';
      console.log('   URL:', url);
      
      const response = await fetch(url, {
        headers: {
          'Authorization': `Bearer ${pumpPortalKey}`
        },
        timeout: 15000
      });
      
      console.log('   Status:', response.status);
      
      if (response.ok) {
        const data = await response.json();
        console.log('   ✅ Success!');
        console.log('   Response type:', Array.isArray(data) ? 'Array' : typeof data);
        
        if (Array.isArray(data) && data.length > 0) {
          console.log('   Tokens found:', data.length);
          console.log('   First token:', data[0].symbol || data[0].name || 'Unknown');
        } else if (data.tokens && Array.isArray(data.tokens)) {
          console.log('   Tokens found:', data.tokens.length);
          console.log('   First token:', data.tokens[0].symbol || data.tokens[0].name || 'Unknown');
        }
      } else {
        console.log('   ❌ Failed:', response.statusText);
        const text = await response.text();
        console.log('   Response:', text.slice(0, 200));
      }
    } catch (err) {
      console.log('   ❌ Error:', err.message);
    }
    console.log('');
  }
  
  // Test 2: Custom URL
  if (customUrl) {
    console.log('2. Testing Custom Pump.fun URL...');
    try {
      console.log('   URL:', customUrl);
      
      const response = await fetch(customUrl, { timeout: 15000 });
      console.log('   Status:', response.status);
      console.log('   Content-Type:', response.headers.get('content-type'));
      
      if (response.ok) {
        const contentType = response.headers.get('content-type') || '';
        if (contentType.includes('application/json')) {
          const data = await response.json();
          console.log('   ✅ Success! (JSON response)');
          console.log('   Response type:', Array.isArray(data) ? 'Array' : typeof data);
        } else {
          console.log('   ⚠️  Warning: Response is not JSON');
          const text = await response.text();
          console.log('   Response:', text.slice(0, 200));
        }
      } else {
        console.log('   ❌ Failed:', response.statusText);
      }
    } catch (err) {
      console.log('   ❌ Error:', err.message);
    }
    console.log('');
  }
  
  // Test 3: DexScreener Fallback
  console.log('3. Testing DexScreener Fallback (last 10 min)...');
  try {
    const url = 'https://api.dexscreener.com/latest/dex/tokens/So11111111111111111111111111111111111111112';
    const response = await fetch(url, { timeout: 15000 });
    const data = await response.json();
    
    if (data.pairs) {
      const tenMinutesAgo = Date.now() - (10 * 60 * 1000);
      const recentPairs = data.pairs.filter(p => (p.pairCreatedAt || 0) >= tenMinutesAgo);
      
      console.log('   Total pairs:', data.pairs.length);
      console.log('   Recent pairs (last 10 min):', recentPairs.length);
      
      if (recentPairs.length > 0) {
        console.log('   ✅ Fallback working!');
        const newest = recentPairs[0];
        const age = Math.round((Date.now() - newest.pairCreatedAt) / 60000);
        console.log('   Newest token:', newest.baseToken?.symbol, `(${age} minutes ago)`);
      } else {
        console.log('   ⚠️  No tokens in last 10 minutes');
      }
    }
  } catch (err) {
    console.log('   ❌ Error:', err.message);
  }
  console.log('');
  
  // Summary
  console.log('=== Summary ===');
  if (pumpPortalKey) {
    console.log('✅ PumpPortal API configured - Will use for Pump.fun');
  } else if (customUrl) {
    console.log('✅ Custom URL configured - Will use for Pump.fun');
  } else {
    console.log('⚠️  No Pump.fun API configured - Will use DexScreener fallback');
    console.log('   To get real-time Pump.fun tokens:');
    console.log('   1. Get API key from https://pumpportal.fun/');
    console.log('   2. Create backend/.env file');
    console.log('   3. Add: PUMPPORTAL_API_KEY=your_key_here');
  }
}

testPumpfunAPI();
