/**
 * Test script for Conviction and Rug Risk engines
 * Run with: node test-engines.js
 */

const { calculateConviction } = require('./conviction-engine');
const { analyzeRugRisk } = require('./rug-risk-engine');

console.log('🧪 Testing AlphaDegen Intelligence Engines\n');
console.log('='.repeat(60));

// Test Case 1: High Quality Token
console.log('\n📊 TEST 1: High Quality Token (Good Liquidity, Volume, Socials)');
console.log('-'.repeat(60));

const highQualityToken = {
  name: 'Bonk',
  symbol: 'BONK',
  liquidityUsd: 250000,
  volume24h: 150000,
  txns: { h24: { buys: 800, sells: 400 } },
  pairCreatedAt: Date.now() - (24 * 60 * 60 * 1000), // 24 hours ago
  twitter: 'https://twitter.com/bonk',
  telegram: 'https://t.me/bonk',
  website: 'https://bonk.com',
  description: 'The first Solana dog coin for the people, by the people.',
  fdv: 1500000
};

const conviction1 = calculateConviction(highQualityToken);
const rugRisk1 = analyzeRugRisk(highQualityToken);

console.log('\n✅ CONVICTION SCORE:', conviction1.score, '/', 100);
console.log('   Level:', conviction1.level);
console.log('   Breakdown:', JSON.stringify(conviction1.breakdown, null, 2));

console.log('\n🛡️ RUG RISK SCORE:', rugRisk1.riskScore, '/', 100);
console.log('   Level:', rugRisk1.riskLevel);
console.log('   Flags:', rugRisk1.flags);
console.log('   Warnings:', rugRisk1.warnings);
console.log('   Recommendation:', rugRisk1.recommendation);

// Test Case 2: Suspicious Token
console.log('\n\n📊 TEST 2: Suspicious Token (Low Liquidity, No Socials, New)');
console.log('-'.repeat(60));

const suspiciousToken = {
  name: 'ScamCoin',
  symbol: 'SCAM',
  liquidityUsd: 800,
  volume24h: 200,
  txns: { h24: { buys: 5, sells: 15 } },
  pairCreatedAt: Date.now() - (3 * 60 * 1000), // 3 minutes ago
  twitter: null,
  telegram: null,
  website: null,
  description: null,
  fdv: 3000
};

const conviction2 = calculateConviction(suspiciousToken);
const rugRisk2 = analyzeRugRisk(suspiciousToken);

console.log('\n✅ CONVICTION SCORE:', conviction2.score, '/', 100);
console.log('   Level:', conviction2.level);
console.log('   Breakdown:', JSON.stringify(conviction2.breakdown, null, 2));

console.log('\n🛡️ RUG RISK SCORE:', rugRisk2.riskScore, '/', 100);
console.log('   Level:', rugRisk2.riskLevel);
console.log('   Flags:', rugRisk2.flags);
console.log('   Warnings:', rugRisk2.warnings);
console.log('   Recommendation:', rugRisk2.recommendation);

// Test Case 3: Medium Quality Token
console.log('\n\n📊 TEST 3: Medium Quality Token (Moderate Stats)');
console.log('-'.repeat(60));

const mediumToken = {
  name: 'MediumCoin',
  symbol: 'MED',
  liquidityUsd: 25000,
  volume24h: 15000,
  txns: { h24: { buys: 120, sells: 100 } },
  pairCreatedAt: Date.now() - (6 * 60 * 60 * 1000), // 6 hours ago
  twitter: 'https://twitter.com/medium',
  telegram: null,
  website: 'https://medium.com',
  description: 'A medium quality memecoin',
  fdv: 150000
};

const conviction3 = calculateConviction(mediumToken);
const rugRisk3 = analyzeRugRisk(mediumToken);

console.log('\n✅ CONVICTION SCORE:', conviction3.score, '/', 100);
console.log('   Level:', conviction3.level);
console.log('   Breakdown:', JSON.stringify(conviction3.breakdown, null, 2));

console.log('\n🛡️ RUG RISK SCORE:', rugRisk3.riskScore, '/', 100);
console.log('   Level:', rugRisk3.riskLevel);
console.log('   Flags:', rugRisk3.flags);
console.log('   Warnings:', rugRisk3.warnings);
console.log('   Recommendation:', rugRisk3.recommendation);

// Summary
console.log('\n\n' + '='.repeat(60));
console.log('📈 SUMMARY');
console.log('='.repeat(60));
console.log('\nToken 1 (High Quality):');
console.log(`  Conviction: ${conviction1.score} (${conviction1.level}) | Rug Risk: ${rugRisk1.riskScore} (${rugRisk1.riskLevel})`);
console.log('\nToken 2 (Suspicious):');
console.log(`  Conviction: ${conviction2.score} (${conviction2.level}) | Rug Risk: ${rugRisk2.riskScore} (${rugRisk2.riskLevel})`);
console.log('\nToken 3 (Medium):');
console.log(`  Conviction: ${conviction3.score} (${conviction3.level}) | Rug Risk: ${rugRisk3.riskScore} (${rugRisk3.riskLevel})`);

console.log('\n✅ All tests completed successfully!\n');
