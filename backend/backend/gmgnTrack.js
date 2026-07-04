// GMGN smart-money client. Wraps the gmgn-cli subprocess so server.js can ask
// "what did GMGN's globally-classified smart-money wallets just buy?" without
// caring about CLI cold-start, argv shape, or JSON parse hazards.
//
// Why subprocess and not direct HTTPS: GMGN's API requires Ed25519 request
// signing on every call. Their CLI handles the signing for us. If we ever need
// raw speed we can swap this file out for an HTTPS implementation — callers
// only see fetchSmartmoneyBuys().

const { spawn } = require('child_process');
const path = require('path');

const CLI_TIMEOUT_MS = 15000;
// Resolve gmgn-cli from node_modules so we don't pay the npx --yes cold-start
// (~2-3s) on every poll. Falls back to PATH if the package isn't installed yet.
function resolveCliPath() {
  try {
    const pkgMain = require.resolve('gmgn-cli/package.json');
    const pkgDir = path.dirname(pkgMain);
    const pkg = require(pkgMain);
    const bin = pkg && pkg.bin;
    if (typeof bin === 'string') return path.resolve(pkgDir, bin);
    if (bin && typeof bin === 'object') {
      const entry = bin['gmgn-cli'] || Object.values(bin)[0];
      if (entry) return path.resolve(pkgDir, entry);
    }
  } catch (_) {}
  return null;
}
const RESOLVED_CLI = resolveCliPath();

function runCli(args) {
  return new Promise((resolve, reject) => {
    const useNode = !!RESOLVED_CLI;
    const cmd = useNode ? process.execPath : (process.platform === 'win32' ? 'npx.cmd' : 'npx');
    const argv = useNode ? [RESOLVED_CLI, ...args] : ['--yes', 'gmgn-cli', ...args];
    const child = spawn(cmd, argv, {
      env: process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      finish(new Error(`gmgn-cli timeout after ${CLI_TIMEOUT_MS}ms`));
    }, CLI_TIMEOUT_MS);
    child.stdout.on('data', (b) => { stdout += b.toString('utf8'); });
    child.stderr.on('data', (b) => { stderr += b.toString('utf8'); });
    child.on('error', (err) => finish(err));
    child.on('close', (code) => {
      if (code !== 0) {
        const tail = (stderr || stdout || '').slice(-300).trim();
        return finish(new Error(`gmgn-cli exit ${code}: ${tail}`));
      }
      finish(null, stdout);
    });
  });
}

// Find the first `{` ... matching `}` block in the CLI output. The CLI may
// print non-JSON banner text before the payload depending on version.
function extractJsonObject(text) {
  if (!text) return null;
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (escape) { escape = false; continue; }
    if (c === '\\') { escape = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

// Fetch the smart-money feed ONCE and return every trade regardless of side.
// The CLI's `--side` is a client-side filter (it fetches all, then filters), so
// asking for buys and sells separately is two identical network calls. We omit
// it and split on each record's `side` field in the caller instead — one fetch,
// both directions, which also means whale SELLS arrive on the same poll as buys
// (matters for fast whale-mirror exits).
async function fetchSmartmoneyTrades(opts = {}) {
  if (!process.env.GMGN_API_KEY) {
    throw new Error('GMGN_API_KEY not set');
  }
  const chain = opts.chain || 'sol';
  const limit = Number(opts.limit) > 0 ? Number(opts.limit) : 30;
  const raw = await runCli(['track', 'smartmoney', '--chain', chain, '--limit', String(limit), '--raw']);
  const json = extractJsonObject(raw);
  if (!json) throw new Error('gmgn-cli returned non-JSON output');
  let parsed;
  try { parsed = JSON.parse(json); }
  catch (err) { throw new Error('gmgn-cli JSON parse failed: ' + err.message); }
  return Array.isArray(parsed && parsed.list) ? parsed.list : [];
}

// Back-compat wrapper — buy-only view over the single fetch above.
async function fetchSmartmoneyBuys(opts = {}) {
  const list = await fetchSmartmoneyTrades(opts);
  return list.filter(t => ((t && t.side) || 'buy') === 'buy');
}

module.exports = { fetchSmartmoneyBuys, fetchSmartmoneyTrades };
