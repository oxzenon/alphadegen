// Quick OpenRouter key + model check. Run: node test-openrouter.js
// Verifies: (1) your OPENROUTER_API_KEY is valid, (2) which of the configured
// :free models actually respond, (3) a sample completion comes back clean.
// Uses the SAME endpoint/headers/body shape as callOpenRouterCompletion().
require('dotenv').config();

const KEY = (process.env.OPENROUTER_API_KEY || '').trim();
const MODELS = (process.env.OPENROUTER_MODELS || '')
  .split(',').map(s => s.trim()).filter(Boolean);
// Wide probe of current :free models. Popular ones (llama-3.3-70b) are heavily
// saturated and 429 under load; less-popular ones often respond fine. This finds
// which actually work for YOUR key right now so we can set OPENROUTER_MODELS to them.
const PROBE_MODELS = [
  'meta-llama/llama-3.3-70b-instruct:free',
  'qwen/qwen3-next-80b-a3b-instruct:free',
  'qwen/qwen3-coder:free',
  'nousresearch/hermes-3-llama-3.1-405b:free',
  'google/gemma-4-31b-it:free',
  'google/gemma-4-26b-a4b-it:free',
  'nvidia/nemotron-3-super-120b-a12b:free',
  'nvidia/nemotron-3-ultra-550b-a55b:free',
  'cognitivecomputations/dolphin-mistral-24b-venice-edition:free',
  'meta-llama/llama-3.2-3b-instruct:free',
];
const list = MODELS.length ? MODELS : PROBE_MODELS;

async function main() {
  if (!KEY || /^your_/i.test(KEY)) {
    console.error('❌ OPENROUTER_API_KEY is not set in backend/backend/.env');
    process.exit(1);
  }
  console.log(`🔑 key present (len=${KEY.length}, prefix=${KEY.slice(0, 8)})`);

  // 1) Key validity + credit status via the auth endpoint.
  try {
    const r = await fetch('https://openrouter.ai/api/v1/key', {
      headers: { Authorization: `Bearer ${KEY}` },
    });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) { console.error(`❌ key check HTTP ${r.status}:`, JSON.stringify(d).slice(0, 200)); process.exit(1); }
    const data = d.data || {};
    console.log(`✅ key valid — usage $${data.usage ?? '?'} | limit ${data.limit == null ? 'none (pay-as-you-go / free)' : '$' + data.limit} | free-tier: ${data.is_free_tier}`);
  } catch (e) {
    console.error('❌ key check failed:', e.message); process.exit(1);
  }

  // 2) Real completion against each configured model.
  console.log(`\nTesting ${list.length} model(s):`);
  let anyOk = false;
  for (const model of list) {
    const t0 = Date.now();
    try {
      const r = await fetch('https://openrouter.ai/api/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${KEY}`,
          'HTTP-Referer': process.env.OPENROUTER_REFERER || 'https://alphadegen.app',
          'X-Title': 'AlphaDegen',
        },
        body: JSON.stringify({
          model,
          messages: [
            { role: 'system', content: 'You are a terse memecoin analyst.' },
            { role: 'user', content: 'Reply with exactly: OK' },
          ],
          temperature: 0.3,
          max_tokens: 20,
        }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) { console.log(`  ✗ ${model} — HTTP ${r.status}: ${(d.error?.message || JSON.stringify(d)).slice(0, 120)}`); continue; }
      const txt = (d.choices?.[0]?.message?.content || '').trim();
      console.log(`  ✓ ${model} — ${Date.now() - t0}ms — "${txt.slice(0, 40)}"`);
      anyOk = true;
    } catch (e) {
      console.log(`  ✗ ${model} — ${e.message}`);
    }
  }

  console.log(anyOk
    ? '\n✅ OpenRouter is wired and working. Groq stays primary; this is the overflow.'
    : '\n⚠ No model responded. If models 400, set OPENROUTER_MODELS to current :free IDs from https://openrouter.ai/models');
  process.exit(anyOk ? 0 : 1);
}
main();
