#!/usr/bin/env node
/**
 * repair-pnl.js — quarantine P&L produced by the pre-fix per-mint pricing bug.
 *
 * WHAT WENT WRONG
 * ---------------
 * Before the pool-pinning fix, the trade path priced a position with
 * fetchTokenLive(): "sort every DexScreener pair by liquidity, take the richest"
 * — once at entry, again at exit, recording NOTHING about which pool it picked.
 * A Solana mint does not have "a price", it has one price PER POOL, and they are
 * not close (measured on production data: FRIES 15 pools spanning 101.6x; the
 * ticker "CTO" resolving to 18 pools across 11 distinct mints, spanning 985x).
 * When the deepest pool changed between those two calls, entry and exit were
 * readings of two DIFFERENT markets and the gap was booked as profit. A 1 SOL
 * paper position reported +926.98 SOL (CTO) and +174,590.99 SOL (FRIES).
 *
 * The code is fixed (positions.pair_address pins the entry pool). This script
 * deals with the rows the bug already wrote.
 *
 * WHY IT FLAGS INSTEAD OF NULLING
 * -------------------------------
 * Setting pnl_sol = NULL is not enough AND is worse than it looks:
 *   - Not enough: buildTradeReport does `Number(r.pnl_sol) || 0`, so a NULL
 *     reads as 0.0 and the trade still counts toward trades/volume and lands in
 *     the "flat" bucket — quietly dragging ROI down instead of being excluded.
 *   - Worse: it's one-way. The claimed number is the evidence of the bug.
 * So the marker is positions.pnl_suspect, and every reader (buildTradeReport,
 * buildAdminReportBlock, /positions) skips flagged rows and shows a count
 * instead. The original value stays for forensics. --unflag reverses it.
 *
 * LIVE TRADES ARE NEVER TOUCHED
 * -----------------------------
 * Live P&L comes from `lamportsToSol(Number(quote.outAmount))` — the SOL the
 * Jupiter swap ACTUALLY returned on-chain. That is ground truth and cannot be
 * corrupted by a price-feed misread. Every query below hard-filters
 * `paper = TRUE`. A live row is not eligible for repair under any flag.
 *
 * USAGE
 *   node repair-pnl.js                      # dry run — prints, writes nothing
 *   node repair-pnl.js --apply              # flag suspect rows + fix balances
 *   node repair-pnl.js --user 3             # scope to one user
 *   node repair-pnl.js --overshoot 5        # tighter/looser rule B (default 10)
 *   node repair-pnl.js --apply --keep-balance        # flag only, don't rewrite balance
 *   node repair-pnl.js --apply --reset-paper-balance # ignore replay, set to 100 SOL
 *   node repair-pnl.js --apply --unflag 12,14        # undo a false positive
 *
 * Needs DATABASE_URL (read from backend/backend/.env like everything else).
 */

require('dotenv').config();
const pool = require('./db');

// ── Constants mirrored from server.js ────────────────────────────────────────
// Kept as literals rather than imported: requiring server.js boots schedulers,
// and this script must be safe to run against production from a laptop.
const PAPER_STARTING_SOL = 100;
const MAX_TICK_GAIN_X = 100;   // the guard the fixed code now applies per tick

// ── Args ─────────────────────────────────────────────────────────────────────
// Parsed inside main() rather than at module load so a harness can drive the
// script with a synthetic argv — test-repair-pnl.js calls main(['--apply']).
const has = (argv, f) => argv.includes(f);
const val = (argv, f, d) => {
  const i = argv.indexOf(f);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

// Tolerance, as a multiple of the trigger that actually fired. 10 is chosen to
// sit in the empty space between the two populations seen in production: a
// correct exit lands at ~1.0x (ZECBALL: +4.9998 SOL on a +500% trigger) while
// the corrupted ones landed at 185x (CTO) and 34,918x (FRIES). It is high enough
// that a real gap-up through a level — memecoins do go 0 → +800% between polls —
// is not quarantined, since wrongly withdrawing a genuine win is the failure
// mode that flatters nothing and just loses history.
const DEFAULT_OVERSHOOT = 10;

// ── Helpers ──────────────────────────────────────────────────────────────────
const n = (v) => { const x = Number(v); return Number.isFinite(x) ? x : 0; };
const fmt = (x, d = 4) => (x >= 0 ? '+' : '') + x.toFixed(d);

// tp_levels / tp_levels_hit are JSONB — pg parses them to arrays, but a row
// written by an older path can hold a JSON string. Accept both.
function asLevels(v) {
  if (Array.isArray(v)) return v.map(Number).filter(Number.isFinite);
  if (typeof v === 'string') {
    try { return asLevels(JSON.parse(v)); } catch { return []; }
  }
  return [];
}

function truthy(v) { return v === true || v === 'true' || v === 't' || v === 1; }

// Build a parameterized IN list: ([1,2,3], 0) → { clause: '$1, $2, $3', params }.
// Deliberately NOT `id = ANY($1::int[])`, which real Postgres accepts but the
// pg-mem harness does not — and an untested write path on a script that edits a
// money ledger is worth more than the tidier syntax. Ids are Number()'d and
// integer-checked first, so nothing unvalidated reaches the SQL either way.
function inList(ids, offset = 0) {
  const clean = ids.map(Number).filter(Number.isInteger);
  return { clause: clean.map((_, i) => `$${i + 1 + offset}`).join(', '), params: clean };
}

// ── Detection ────────────────────────────────────────────────────────────────
/**
 * Three independent rules. Each returns a reason string or null.
 *
 * The load-bearing quantity is the EFFECTIVE GAIN: pnl_sol / basis_sol * 100.
 * Because paper P&L is (tokens * exit - tokens * entry) / solPrice and the basis
 * is tokens * entry / solPrice, that ratio IS the price move the row implies —
 * derived purely from pnl_sol and amount_sol, needing no price columns at all
 * (which matters: the price columns were written by the same broken read, so
 * checking pnl against them is circular and proves nothing).
 *
 * It is then compared against tp_levels_hit — the trigger the monitor actually
 * compared a live quote against when it decided to sell. That is the one number
 * on the row the pricing bug could not fabricate.
 */
function classify(row, settingsLevels, overshoot = DEFAULT_OVERSHOOT) {
  const reasons = [];
  const amount = n(row.amount_sol);
  const pnl = row.pnl_sol === null || row.pnl_sol === undefined ? null : n(row.pnl_sol);
  const hit = asLevels(row.tp_levels_hit);
  const open = row.status === 'open';

  if (pnl === null) return { reasons, effGainPct: null, trigger: null, ratio: null };
  if (amount <= 0) return { reasons, effGainPct: null, trigger: null, ratio: null };

  // Basis actually SOLD so far. A closed row sold all of it; an open row with
  // partial TPs sold hit.length/levels of it, and its pnl_sol only covers those.
  const levels = settingsLevels.length || 1;
  const soldFrac = open ? Math.min(1, hit.length / levels) : 1;
  const soldBasis = amount * soldFrac;
  if (soldBasis <= 0) return { reasons, effGainPct: null, trigger: null, ratio: null };

  const effGainPct = (pnl / soldBasis) * 100;

  // ── Rule A — physically impossible ────────────────────────────────────────
  // You cannot lose more than you staked (price floors at zero), and the fixed
  // code refuses any tick above MAX_TICK_GAIN_X as a bad read. A row outside
  // either bound is not a trade result, it is a broken number. No tolerance
  // applies to these: they're wrong by definition, not by degree.
  if (pnl < -soldBasis * 1.001) {
    reasons.push(`impossible: lost ${fmt(pnl)} SOL on a ${soldBasis.toFixed(4)} SOL basis (max loss is the stake)`);
  }
  if (effGainPct >= MAX_TICK_GAIN_X * 100) {
    reasons.push(`impossible: +${effGainPct.toFixed(0)}% is beyond the ${MAX_TICK_GAIN_X}x tick guard`);
  }

  // ── Rule B — contradicts the trigger that fired ───────────────────────────
  // A TP exit at +500% cannot realize 185x that. Some overshoot is legitimate
  // (the monitor polls, so price can gap well past a level between ticks) —
  // hence a tolerance rather than an equality check.
  let trigger = null, ratio = null;
  if (row.exit_reason === 'tp' || (open && hit.length)) {
    const levelsHit = hit.length ? hit : settingsLevels;
    if (levelsHit.length) {
      trigger = Math.max(...levelsHit);
      if (trigger > 0 && effGainPct > 0) {
        ratio = effGainPct / trigger;
        if (ratio > overshoot) {
          reasons.push(`overshoot: realized +${effGainPct.toFixed(0)}% on a +${trigger}% trigger (${ratio.toFixed(1)}x expected)`);
        }
      }
    }
  } else if (row.exit_reason === 'sl') {
    // A stop-loss that made money is a contradiction. The reverse (a loss deeper
    // than the stop) is NOT flagged: a real rug gaps through the stop between
    // ticks, and quarantining genuine losses would flatter the track record —
    // the exact failure mode this whole exercise exists to remove.
    if (pnl > 0) reasons.push(`contradiction: exit_reason='sl' but P&L is ${fmt(pnl)} SOL`);
  }

  // ── Rule C — SOL price unit error ─────────────────────────────────────────
  // getSolPrice() used to be able to fall back to priceNative (SOL-denominated)
  // where priceUsd (USD-denominated) was expected — a ~200x unit error that
  // scales every token quantity and every P&L. Recover the SOL price the row was
  // written with: tokens * entryUsd / amountSol. Bounds are deliberately wide
  // (SOL has never traded outside $20–$2000) so only a unit error trips this.
  const tokens = n(row.amount_tokens);
  const entryUsd = n(row.entry_price_usd);
  if (tokens > 0 && entryUsd > 0 && amount > 0) {
    const impliedSol = (tokens * entryUsd) / amount;
    if (impliedSol < 20 || impliedSol > 2000) {
      reasons.push(`unit error: entry implies SOL = $${impliedSol.toFixed(2)} (outside $20–$2000)`);
    }
  }

  return { reasons, effGainPct, trigger, ratio };
}

// ── Main ─────────────────────────────────────────────────────────────────────
async function main(argvIn) {
  const argv = argvIn || process.argv.slice(2);
  const APPLY         = has(argv, '--apply');
  const KEEP_BALANCE  = has(argv, '--keep-balance');
  const RESET_BALANCE = has(argv, '--reset-paper-balance');
  const ONLY_USER     = val(argv, '--user', null);
  const OVERSHOOT     = Number(val(argv, '--overshoot', DEFAULT_OVERSHOOT));
  const UNFLAG_IDS    = String(val(argv, '--unflag', '')).split(',').map(s => s.trim()).filter(Boolean);

  if (!Number.isFinite(OVERSHOOT) || OVERSHOOT <= 1) {
    throw new Error('--overshoot must be a number > 1 (it is a tolerance multiple, not a percent)');
  }

  console.log('');
  console.log('  P&L repair — pool-mismatch quarantine');
  console.log('  ' + '─'.repeat(70));
  console.log(`  mode:      ${APPLY ? 'APPLY (writes)' : 'DRY RUN (writes nothing)'}`);
  console.log(`  overshoot: ${OVERSHOOT}x above the trigger that fired`);
  if (ONLY_USER) console.log(`  scope:     user ${ONLY_USER} only`);
  console.log('');

  // Does the marker column exist yet? Checked rather than assumed so a dry run
  // is genuinely read-only — it must not CREATE anything just to report.
  const { rows: colRows } = await pool.query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_name = 'positions' AND column_name = 'pnl_suspect'`);
  const hasCol = colRows.length > 0;
  if (!hasCol) {
    if (!APPLY) {
      console.log('  note: positions.pnl_suspect does not exist yet — it will be added on --apply.');
      console.log('        (server.js also adds it on boot; this is the same idempotent ALTER.)');
      console.log('');
    } else {
      await pool.query(
        `ALTER TABLE positions ADD COLUMN IF NOT EXISTS pnl_suspect BOOLEAN NOT NULL DEFAULT FALSE`);
      console.log('  + added positions.pnl_suspect');
      console.log('');
    }
  }

  // ── --unflag: reverse a false positive, then stop ──────────────────────────
  if (UNFLAG_IDS.length) {
    if (!APPLY) {
      console.log(`  would clear pnl_suspect on position id(s): ${UNFLAG_IDS.join(', ')}`);
      console.log('  re-run with --apply to write.');
      console.log('');
      return;
    }
    const unflag = inList(UNFLAG_IDS);
    if (!unflag.params.length) {
      console.log('  --unflag got no valid integer ids. Nothing to do.');
      console.log('');
      return;
    }
    const { rowCount } = await pool.query(
      `UPDATE positions SET pnl_suspect = FALSE
        WHERE id IN (${unflag.clause}) AND paper = TRUE`, unflag.params);
    console.log(`  cleared pnl_suspect on ${rowCount} row(s). Re-run without --unflag to recompute balances.`);
    console.log('');
    return;
  }

  // ── Load candidates. paper = TRUE is not negotiable. ──────────────────────
  const params = [];
  let where = `paper = TRUE AND status IN ('open', 'closed')`;
  if (ONLY_USER) { params.push(Number(ONLY_USER)); where += ` AND user_id = $${params.length}`; }

  const { rows } = await pool.query(
    `SELECT id, user_id, token_symbol, token_address, status, amount_sol, amount_tokens,
            entry_price_usd, exit_price_usd, pnl_sol, tp_levels_hit, exit_reason,
            pair_address, opened_at, closed_at
            ${hasCol ? ', COALESCE(pnl_suspect, FALSE) AS pnl_suspect' : ''}
       FROM positions
      WHERE ${where}
      ORDER BY user_id, COALESCE(closed_at, opened_at) ASC`, params);

  const { rows: liveCount } = await pool.query(
    `SELECT COUNT(*) AS c FROM positions WHERE paper = FALSE`);

  if (!rows.length) {
    console.log('  No paper positions found. Nothing to repair.');
    console.log('');
    return;
  }

  // Per-user TP levels, needed to size an open position's sold fraction.
  const { rows: setRows } = await pool.query(
    `SELECT user_id, tp_levels, paper_balance_sol FROM bot_settings`);
  const settings = new Map(setRows.map(r => [String(r.user_id), r]));

  // ── Classify ──────────────────────────────────────────────────────────────
  const flagged = [];
  const byUser = new Map();

  for (const r of rows) {
    const s = settings.get(String(r.user_id));
    const levels = asLevels(s && s.tp_levels);
    const { reasons, effGainPct, trigger, ratio } = classify(r, levels, OVERSHOOT);
    const rec = { row: r, reasons, effGainPct, trigger, ratio, levels };
    if (!byUser.has(r.user_id)) byUser.set(r.user_id, []);
    byUser.get(r.user_id).push(rec);
    if (reasons.length) flagged.push(rec);
  }

  // ── Report: every row, sorted by how far off it is ────────────────────────
  // The whole table prints, not just the hits, so the gap between "normal" and
  // "fabricated" is visible and the threshold can be judged rather than trusted.
  console.log('  All paper positions, worst ratio first');
  console.log('  ' + '─'.repeat(70));
  console.log('   flag  id     symbol        basis      pnl_sol        eff%     trig   ratio');

  const all = [...byUser.values()].flat()
    .sort((a, b) => (b.ratio || 0) - (a.ratio || 0) || Math.abs(n(b.row.pnl_sol)) - Math.abs(n(a.row.pnl_sol)));

  for (const rec of all) {
    const r = rec.row;
    const mark = rec.reasons.length ? ' ⚠️  ' : '     ';
    const sym = String(r.token_symbol || '?').slice(0, 12).padEnd(12);
    const already = hasCol && truthy(r.pnl_suspect) ? ' (already flagged)' : '';
    console.log(
      `  ${mark}${String(r.id).padEnd(6)} ${sym} ` +
      `${n(r.amount_sol).toFixed(3).padStart(8)} ` +
      `${(r.pnl_sol === null ? '—' : fmt(n(r.pnl_sol))).padStart(14)} ` +
      `${(rec.effGainPct === null ? '—' : rec.effGainPct.toFixed(0)).padStart(10)} ` +
      `${(rec.trigger === null ? '—' : '+' + rec.trigger).padStart(7)} ` +
      `${(rec.ratio === null ? '—' : rec.ratio.toFixed(1) + 'x').padStart(8)}` +
      `${r.status === 'open' ? '  [open]' : ''}${already}`
    );
  }
  console.log('');

  if (flagged.length) {
    console.log(`  ${flagged.length} row(s) flagged — why:`);
    console.log('  ' + '─'.repeat(70));
    for (const rec of flagged) {
      console.log(`   #${rec.row.id} ${rec.row.token_symbol || '?'}`);
      for (const why of rec.reasons) console.log(`      • ${why}`);
    }
    console.log('');
  } else {
    console.log('  No rows tripped any rule. Nothing to quarantine.');
    console.log('');
  }

  // ── Balance replay ────────────────────────────────────────────────────────
  // Mirrors the real bankroll mechanics exactly: a buy debits amount_sol, an
  // exit credits GROSS proceeds (that tranche's basis + its P&L). So a fully
  // closed position's net effect on the balance is exactly its pnl_sol, and an
  // open position sits at (realized so far) − (basis still deployed).
  console.log('  Paper balance replay');
  console.log('  ' + '─'.repeat(70));

  const balancePlan = [];
  for (const [userId, recs] of byUser) {
    const s = settings.get(String(userId));
    if (!s) continue;
    const current = n(s.paper_balance_sol);
    const levels = asLevels(s.tp_levels);
    const nLevels = levels.length || 1;

    let closedPnl = 0, openEffect = 0, dropped = 0, openN = 0;
    for (const rec of recs) {
      const r = rec.row;
      const suspect = rec.reasons.length || (hasCol && truthy(r.pnl_suspect));
      if (r.status === 'closed') {
        if (suspect) { dropped++; continue; }
        closedPnl += n(r.pnl_sol);
      } else {
        openN++;
        const hit = asLevels(r.tp_levels_hit);
        const deployed = n(r.amount_sol) * ((nLevels - Math.min(hit.length, nLevels)) / nLevels);
        const realized = suspect ? 0 : n(r.pnl_sol);
        openEffect += realized - deployed;
      }
    }
    const suggested = PAPER_STARTING_SOL + closedPnl + openEffect;
    balancePlan.push({ userId, current, suggested, dropped, openN });

    console.log(`   user ${userId}:`);
    console.log(`      current    ${current.toFixed(4)} SOL`);
    console.log(`      replayed   ${suggested.toFixed(4)} SOL   ` +
                `(${PAPER_STARTING_SOL} start ${fmt(closedPnl)} closed ${fmt(openEffect)} open)`);
    console.log(`      excluded   ${dropped} closed row(s), ${openN} still open`);
  }
  console.log('');
  console.log('  NOTE: the replay assumes /paper reset was never used — it rewrites');
  console.log('  paper_balance_sol without leaving a record, so a past reset cannot be');
  console.log('  replayed. If the number looks wrong, --reset-paper-balance sets a clean');
  console.log(`  ${PAPER_STARTING_SOL} SOL instead.`);
  console.log('');

  // ── Write ─────────────────────────────────────────────────────────────────
  if (!APPLY) {
    console.log('  ' + '─'.repeat(70));
    console.log('  DRY RUN — nothing was written.');
    console.log(`  Re-run with --apply to flag ${flagged.length} row(s)` +
                `${KEEP_BALANCE ? '' : ' and rewrite paper balances'}.`);
    console.log('');
    return;
  }

  let flaggedN = 0;
  if (flagged.length) {
    const ids = inList(flagged.map(r => r.row.id));
    // paper = TRUE repeated in the UPDATE itself, not just the SELECT that
    // produced these ids. A live row must be unreachable from this script even
    // if a future edit to the query above lets one through.
    const { rowCount } = await pool.query(
      `UPDATE positions SET pnl_suspect = TRUE
        WHERE id IN (${ids.clause}) AND paper = TRUE`, ids.params);
    flaggedN = rowCount;
    console.log(`  ✓ flagged ${rowCount} row(s) as pnl_suspect`);
  }

  if (!KEEP_BALANCE) {
    for (const p of balancePlan) {
      const target = RESET_BALANCE ? PAPER_STARTING_SOL : p.suggested;
      await pool.query(
        `UPDATE bot_settings SET paper_balance_sol = $1, updated_at = NOW() WHERE user_id = $2`,
        [target, p.userId]);
      console.log(`  ✓ user ${p.userId}: paper balance ${p.current.toFixed(4)} → ${target.toFixed(4)} SOL`);
    }
  } else {
    console.log('  · balances left alone (--keep-balance)');
  }

  console.log('');
  console.log(`  Done. ${flaggedN} quarantined. Live rows touched: 0 of ${n(liveCount[0].c)}.`);
  console.log('  Reports, /positions and the admin roll-up now exclude flagged rows.');
  console.log('  Undo a false positive with:  node repair-pnl.js --apply --unflag <id>');
  console.log('');
}

// Only self-executes when run directly. `require`ing it (test-repair-pnl.js)
// gets the functions without dialing a database or ending the pool.
if (require.main === module) {
  main()
    .then(() => pool.end())
    .catch(err => {
      console.error('\n  repair failed:', err && err.message);
      console.error('  Nothing partial was committed beyond what printed above.\n');
      pool.end();
      process.exit(1);
    });
}

module.exports = { main, classify, asLevels, DEFAULT_OVERSHOOT, PAPER_STARTING_SOL };
