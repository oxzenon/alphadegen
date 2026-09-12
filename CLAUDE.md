# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

AlphaDegen is a Solana memecoin (pump.fun) intelligence product. It scores tokens for trade conviction with an AI analysis pipeline, runs an autonomous Telegram "caller" bot that posts picks to public/private channels, and tracks the resulting calls on a public win-rate leaderboard. A secondary "Jobber" feature layers web3 job scanning, dev-research, and pitch generation onto the same backend and auth.

Nearly all server logic lives in **one ~7,000-line file**: `backend/backend/server.js`. Treat it as the spine — routes, the AI provider chain, all background schedulers, and most business logic are there. The smaller sibling modules (`conviction-engine.js`, `rug-risk-engine.js`) are the exceptions worth knowing.

### Product split — two very different Telegram surfaces

- **Telegram public** — raw trending pump.fun tokens, 0-60 second timeframe (`pump.fire`-style feed). **No AI grading.** This is just "what's moving right now."
- **Telegram premium** — AI-graded conviction calls only. Each post includes the conviction score, a narrative explaining *why* the token could 2x/3x/5x, social/wallet tracker mentions, and an insider-wallet/holdings breakdown (who holds how much, concentration risk). This is the paid differentiator — don't conflate it with the public feed's logic when working on either.
- Website dashboard surfaces the same AI grading (conviction + rug-risk) for any token a user looks up, independent of the Telegram bot.

## Founder context — read before suggesting "best practice" rewrites

- Solo builder, **frontend background only** — comfortable with UI, learning backend (env vars, Express/Node fundamentals) *through* building this project. When explaining backend changes, don't assume prior Express/Node fluency; spell out *why*, not just *what*.
- **Bootstrapped on free tiers** — no budget yet for Groq's paid Dev tier, no Resend.com (a Railway-hosted Resend integration was returning a 404/not-found, so transactional email goes through Gmail OAuth2 (`mailer.js`) instead as a workaround). Don't suggest paid-tier-only fixes (e.g. "just upgrade Groq") as the primary solution — frame them as the eventual fix once there's revenue, with a free-tier mitigation first.
- **Currently in private beta** — testing with ~5 users across the website and both Telegram channels before public launch. Production stability for this small group matters more right now than scaling for load.
- Building since late May 2026; launch has slipped roughly a week past target, primarily due to the AI offline-mode issue below. Be mindful that performance/reliability fixes are the current priority over new features.
- **Preserve deliberate, hard-won decisions.** Several things in this codebase look "non-standard" but exist for specific reasons discovered in production (the no-keepalive fetch wrapper, the `hasDexData` gating in the rug-risk engine, the `mcAtPost`-not-`entryMc` grading logic). Don't genericize or "clean up" this logic without first surfacing the reasoning comment to the founder — these choices are part of what differentiates this product, not technical debt.

## Commands

Run from the **repo root**:

```bash
npm run dev          # start-dev.js: spawns backend on a random port + a frontend
                     # static server that proxies /api and /auth to it; opens a browser
npm start            # production mode (NODE_ENV=production): single process, PORT env
npm run backend:dev  # nodemon directly on backend/backend/server.js (backend only)
```

There is **no test runner and no linter**. "Tests" are standalone scripts you run by hand from `backend/backend/`:

```bash
node test-engines.js       # exercises conviction-engine + rug-risk-engine
node test-openrouter.js    # checks the OpenRouter fallback path
node test-mail.js          # verifies Gmail OAuth2 transport
node test-leaderboard.js   # asserts the /api/leaderboard payload contract (no DB/network/Telegram)
node analyze-demo.js       # runs the AI analysis path on sample tokens
```

The auto-trade harnesses need `pg-mem` (a `devDependency` of `backend/backend`, injected into `require.cache` as `pg` so nothing dials a real database):

```bash
node test-autotrade-paper.js   # paper buy → TP/SL monitor → simulated exit
node test-autotrade-live.js    # live buy/sell via a faked Jupiter + pending-row reconciliation
node test-tgcmd-settings.js    # /settings, /paper, /wallet against malformed input
node test-tgcmd-withdraw.js    # /withdraw two-step confirm + balance guards
node test-tgcmd-redeem.js      # invite codes: /redeem + /gencode, single-use, race, rollback
node test-tgcmd-link.js        # /link founder bootstrap: admin-only, self-closing, authorizes≠arms
node test-tgcmd-buttons.js     # inline tap menus: callback routing + "buttons never move money"
node test-tgcmd-report.js      # daily/weekly reports: paper≠live, window edges, seed-then-send, pin swap
node test-autotrade-quote.js   # pool-pinned pricing: the inflated-PnL regression (1 SOL in → +5 SOL out)
```

`test-autotrade-quote.js` is the only auto-trade harness that is **fully offline** — it stubs `undici` so DexScreener is a lookup table, which is what lets it assert an *exact* PnL (the others force a gain % off a real live price and can only bound it). Prices in a fixture are exact by construction, so `+5 SOL` means +5 SOL.

`test-autotrade-paper.js`, `test-autotrade-live.js` and `test-tgcmd-buttons.js` make a **real DexScreener call** — they price a WSOL stand-in token to force a chosen gain % (buttons uses it to render a token preview). That call goes through the no-keepalive fetch wrapper, so it fails intermittently (the documented "premature close" issue). `no live SOL price for the WSOL stand-in token` is that flake, not a regression: re-run before investigating. The buttons harness degrades to a SKIP line instead of failing.

Note for any harness that requires `server.js`: `delete process.env.X` is **not** enough to keep a scheduler dark, because `server.js` calls `dotenv.config()` at require time and dotenv re-injects any key that is absent from `process.env` straight out of `.env` — re-arming the real scanner and GMGN poller mid-test. dotenv never overwrites a key that already *exists*, so set each one to `''` instead (falsy but present). See the `DARK` list at the top of `test-leaderboard.js`.

Database setup / maintenance (root):

```bash
psql "$DATABASE_URL" -f backend/backend/schema.sql   # init/upgrade tables (idempotent)
node migrate-db.js                                   # one-shot copy between two Postgres URLs (prompts interactively)
```

`server.js` also exports `module.exports._test = { generateAiSummary, buildAiPrompt, ... }` so harnesses can drive the AI path without booting the HTTP server or schedulers.

## Architecture

### Two entry points — know which is which

- `backend/backend/server.js` is the **real** application: Express app, all `/api` + `/auth` routes, schedulers, and `module.exports = app`.
- Root `start-dev.js` is the launcher. In dev it runs the backend as a child process and a thin static/proxy server in front of it. In production (`NODE_ENV=production`) it `require()`s the backend app, appends static-file middleware *after* the API routes, and listens on a single `PORT` — this is what `railpack.json` deploys.
- Root `server.js` is a minimal legacy static server and is **not** the production entry — don't confuse it with the backend one.

Static frontend is plain HTML/CSS/JS (no build step): `landing/` is marketing pages, `app/` is the authenticated dashboard. `app/script.js` (~115 KB) is the entire dashboard client in one file.

### AI provider chain (the core of the product)

`callAiCompletion()` is the single entry; everything routes through it. Order is set by `AI_PROVIDER` (default `groq`):

- **Groq** is primary, with a model fallback chain (`GROQ_MODELS`: `llama-3.3-70b-versatile` → `openai/gpt-oss-120b` → `openai/gpt-oss-20b`), primary→backup API-key rotation on 401/403/429, and a rolling per-minute **TPM throttle** (`GROQ_TPM_BUDGET`, default 10,000) that sleeps before calls to stay under the hard cap. Groq rate limits are **per-org**, so a backup key from the same account won't help on 429.
- **OpenRouter** is the real overflow pool (separate quota). When Groq is exhausted the chain falls over to it so the AI surface keeps working instead of degrading to a non-AI summary.
- **Confirmed root cause of the "offline mode" fallback seen in production**: all 3 configured Groq API keys belong to the same Groq organization. Since Groq rate limits are per-org (not per-key), rotating between them does nothing once the org-wide TPM/RPM budget is hit — the chain falls all the way through to a non-AI offline summary instead of getting real headroom. A genuinely separate Groq account/org (or the OpenRouter overflow actually engaging correctly) is the real fix, not adding more same-org keys.

The analysis pipeline includes an **adversarial refute pass** — a second AI call tries to break the bullish thesis before a call is published. Scoring comes from `conviction-engine.js` (9-factor conviction) and `rug-risk-engine.js`, which are pure, synchronous, no-network-call modules (hence directly unit-testable via `test-engines.js`, and effectively free in latency terms — see Known Issues, these are NOT the bottleneck).

### Calls, grading, and the leaderboard

`callsIndex` (an in-memory `Map`, id → mutable call record) is the live source of truth, with a secondary `callsByCA` index (CA → Set<id>) for O(1) lookups (used by the GMGN whale poller). The deploy host's `storage/` is **ephemeral and wiped on every redeploy**, so the durable mirror is the Postgres `calls` table (full record as JSONB in `data`, plus indexed columns). Every new call and every grade update upserts via `persistCall()`; on boot the server **hydrates `callsIndex` from Postgres** (falling back to the local JSONL only when the DB is empty). A background grader sweep (every 5 min) re-checks open calls; a loss requires `LOSS_CONFIRM_STRIKES` (2) consecutive sweeps below the invalidation MC before it's locked, so a recoverable wick isn't graded as a permanent loss.

The public landing-page leaderboard mirrors the `tg-public` trending stream (`LEADERBOARD_SOURCE`, env-overridable), not the premium conviction feed. It was pointed at `tg-private` between Jun 28 and Aug 24 to showcase the paid product's higher graded win rate, and was moved back because private `t.me/c/` message URLs don't resolve for non-members — the payload had to strip them, so every row became an unverifiable claim on a card whose entire job is receipts. The premium stream's win rate is still measured, privately, via `/api/debug/win-rate` + `buildPrivateStats()`. Calls are graded against `mcAtPost` (the real, observable MC when posted), not the AI's aspirational `entryMc` trigger price, since a never-filled entry shouldn't count as a win/loss — and `buildLeaderboardPayload` computes its *displayed* multiples off that same `mcAtPost` base, so the table can't print a multiple that contradicts the WIN/LOSS badge next to it.

On the public stream the two HIT RATE tiles read "all calls" (WIN = 2x) and "5x+ runners" (share of decided calls that kept running). Splitting by verdict the way the premium board does would leave the second tile permanently empty — every trending record carries the same synthetic `TRENDING` verdict, so `RUNNER CANDIDATE` never appears there. The payload returns a `track` field and `landing/script.js` relabels the tiles + footnote from it, so flipping `LEADERBOARD_SOURCE` can't leave the UI describing the wrong stream. `node test-leaderboard.js` (in `backend/backend/`) asserts the whole payload contract against a synthetic `callsIndex`.

### Background schedulers

At the bottom of `server.js`, several `setInterval`/`setTimeout` loops start at module load. **Every one is gated on an env var and disables gracefully when its key is missing** (no crash):

- **TG scanner** (`scanAndPost`) — feeds the **public** trending channel (no AI grading). Needs `TELEGRAM_BOT_TOKEN`.
- **Conviction pass** (`scanConvictionAndPost`, armed only with `TG_CONVICTION_ENABLED=true`) — feeds the **premium** AI-graded channel. **Fires continuously and competes for the same global Groq TPM budget as user-facing website requests — see Known Issues.**
- **Grader sweep** — re-grades open calls every 5 min.
- **GMGN whale poller** — smart-money buy confirmations (`GMGN_API_KEY`).
- **Weekly PnL report** + **liveness/win-rate heartbeat** — the heartbeat pushes a Telegram alert when the scan loop stalls or measured win rate drifts below target.
- **Daily + weekly trade reports** (`maybeSendTradeReports`, `TG_REPORTS_ENABLED`, defaults on with `TELEGRAM_BOT_TOKEN`) — per-user auto-trade PnL, DM'd then pinned. See below.

All loops are `.unref()`'d. There are deliberate process-level crash guards: `unhandledRejection` is logged and **kept alive** (a stalled scanner on a sleep-prone host might never restart), while `uncaughtException` exits non-zero for a clean restart.

### Data layer & auth

- `db.js` exports a single `pg` Pool and **auto-detects SSL** from the `DATABASE_URL` (managed hosts need it; some internal hosts reject it). Override with `DATABASE_SSL=true|false`. Schema lives in `schema.sql` with idempotent `ALTER TABLE ... IF NOT EXISTS` migrations appended at the bottom — add new columns there, never assume a fresh DB.
- Session auth: a `session_token` stored on the `users` row, checked by the `requireAuth` middleware. Google sign-in goes through `middleware/googleAuth.js`. Internal ingestion is gated by `requireInternalSecret` (`INTERNAL_INGEST_SECRET`).
- Email (password reset, etc.) goes through Gmail OAuth2 via `mailer.js`, **not** a transactional email service — this is a deliberate budget/Railway-routing workaround, not an oversight.

### External network calls — the custom `fetch`

`server.js` defines its own `fetch` wrapper (top of file) over installed `undici`, not global fetch. It exists to fight "premature close" errors against Cloudflare-fronted hosts (DexScreener, pump.fun) on the deploy host: **no keep-alive pooling** (`keepAliveTimeout: 1` — effectively a fresh TCP+TLS handshake per external call), forced `Accept-Encoding: identity`, IPv4 auto-select, and v2-style `timeout` → `AbortSignal` translation. **Use this `fetch` for external calls** rather than reaching for global fetch or node-fetch directly, and preserve its options shape. This is a deliberate reliability/latency tradeoff — see Known Issues.

There's also a DexScreener ingest layer with single-flight caching (`ingestCache`/`ingestInflight`, 20s fresh / 5min stale-fallback window) and a circuit breaker that opens for 30s after 2 consecutive 429s, so concurrent dashboard polls collapse into one upstream call.

## Known issues — AI latency (confirmed from reading `callAiCompletion()` directly)

These are code-verified, not hypotheses. In rough priority order of impact:

1. **`groqThrottle()` burns its token-budget estimate before the HTTP call happens, and never corrects it on failure.** In `groqThrottle(estTokens)`, the estimated tokens are pushed into `groqCallLog` immediately after the wait loop clears — before `callGroqCompletion`/`callOpenRouterCompletion` even attempt the request. A 429, an all-models-exhausted failure, a timeout — none of these roll back that reservation. Under load (scanner + conviction pass + user requests + the adversarial refute pass, all sharing one queue), failed attempts eat real budget, which starves the next caller, which times out, which eats more budget. This is a compounding spiral, not flat contention — fix by only recording actual token usage on success, or rolling back the estimate on failure.
2. **The system prompt itself is ~1,200-1,500+ tokens, sent fresh on every call.** `buildAiSystemPrompt()` carries the full dual-track scoring rules, the 15-item contradiction logic, both gate checklists, and the position-sizing table. Combined with the reserved `maxTokens` (1,000 default, up to 6,000 for multi-token queries) counted regardless of actual output length, a single call's estimate can be 2,500-4,000+ tokens against a `GROQ_TPM_BUDGET` of 10,000/60s — meaning only 2-4 calls fit per minute before throttling kicks in, before any real user load. A trimmed/cached system prompt or a more accurate per-model token count would meaningfully raise effective throughput on the free tier.
3. **OpenRouter shares Groq's exact throttle queue, despite being a separate quota pool.** `callOpenRouterCompletion()` also calls `groqThrottle()`. So when Groq is exhausted and the chain falls over to OpenRouter — the fallback meant to provide relief — it queues behind Groq's own backlog first instead of running independently. OpenRouter should have its own throttle (or none, given its separate RPM limit).
4. **Per-attempt timeouts are generous, and there are several attempts per call.** Groq: 28s timeout × up to 3 models × up to 2 keys. OpenRouter: 45s × up to 3 models. Worst case before falling to the non-AI `buildAiSummary()` offline fallback is genuinely minutes. Confirmed root cause of the website AI surface intermittently degrading to offline mode in production, compounded by finding #5 (all 3 Groq keys share one org, so key rotation buys nothing on a 429).
5. **The quality-retry in `generateAiSummary()` can trigger a full second chain attempt.** If `detectAnalysisIssues()` flags a parroted template phrase or a missing KOL link, it retries the *entire* `callAiCompletion()` chain once more for single-token analyses — doubling worst-case latency on exactly the calls already most likely to be slow.
6. **In `/api/ai`'s contract-address lookup path, `enrichToken()` and `enrichTokenNarrative()` run sequentially despite no data dependency between them** (`enrichTokenNarrative` only reads fields from the original DexScreener payload, not Rugcheck/Jupiter's output). Wrapping both in `Promise.all` would cut this portion of the latency roughly in half — a low-risk, high-value fix.
7. **All 3 Groq keys share one org** (confirmed by founder) — rate limits are per-org, so rotation does nothing on a 429; only the TPM throttle (issue #1/#2 above) or a key from a genuinely separate Groq account actually helps.

Suggested fix order: #1 and #2 are the cheapest, highest-leverage changes (stop burning budget on failures; shrink/cache the system prompt) and would likely fix most of the perceived slowness on their own. #3 and #6 are small, safe wins. #4/#5/#7 matter more once #1-#2 are addressed.

## Other known issues

- The custom fetch wrapper's `keepAliveTimeout: 1` means zero connection reuse for any external call (DexScreener, pump.fun, Rugcheck) — each pays a fresh handshake. This was a deliberate fix for "premature close" errors, so don't revert it without addressing the underlying Cloudflare/pxxl egress issue it works around; just be aware it's a latency cost, not a bug.
- Live URL is **https://alphadegen.pxxl.run** — note the spelling. `alphadgen.pxxl.run` (no `e`) is a plausible typo that returns a real 404 from pxxl's router rather than a DNS failure, so it looks exactly like an outage. It was recorded that way here for a while and cost real debugging time; the host was up the whole time. `PROD_ORIGIN` in `server.js` and `link-me.sh` both use the correct spelling — trust those over any URL typed from memory, and curl `/api/status` before concluding the site is down.
- Deploys are pxxl-side and can fail for reasons that have nothing to do with this repo. A failure in ~2s with the artifact still `Pending` never reached your code — it died before dependency install. One seen in production: `regional runtime discovery failed: ... lookup server.pxxl-test.consul on 10.89.5.1:53: no such host` — that's pxxl's own Consul service registry, on their private DNS, and no change here can affect it. Retry first; if it repeats, it's an outage to report to them, not a bug to fix. Verify the commit boots locally with `npm start` (the real production entry) before assuming the code is at fault.

## Conventions

- Env config is extensively documented in `backend/backend/.env.example` — read it before adding a new key; copy it to `backend/backend/.env`. Many features (Telegram, GMGN, OpenRouter, mailer, jobs APIs) are optional and self-disable when their keys are absent.
- Long block comments in `server.js` capture hard-won production lessons (TPM math, SSL detection, fetch quirks, ephemeral-storage rationale). When changing that code, keep the reasoning comments accurate rather than deleting them.
- `CHANGES.md` and `backend/backend/WIN_RATE_GUIDE.md` document the AI quality-gate tuning (score floors, win-rate targets) — consult them before changing scoring thresholds.

## Feature in progress: GMGN Smart-Money Auto-Trade Bot

### What this is

A copy-trading layer on top of the existing GMGN whale poller (see "Background schedulers" above). Currently GMGN buy confirmations only feed the whale-mention data used in AI grading/leaderboard. This feature adds: per-user custodial Solana wallets, user-configured buy size / TP levels / SL threshold, automatic trade execution via Jupiter when a qualifying smart-wallet signal fires, and automatic exit at TP/SL. This is **not** part of the public or premium Telegram channels — those remain human-readable calls with conviction score + narrative. This is a third, separate surface: opt-in automated execution.

### Founder priority for this feature

Fast working prototype first, minimal safeguards beyond the non-negotiable ones listed below. This is pre-revenue, pre-launch, solo-builder — don't over-engineer custody infra before the core loop (signal → buy → monitor → sell) is proven to work end-to-end.

### Custody model — custodial (deliberate, not a placeholder)

Each user gets a bot-generated Solana keypair on signup/opt-in. Private key encrypted at rest (never plaintext in DB or logs). Users deposit SOL into this address; the bot trades directly from it. This is the same model as BonkBot/Trojan-style Telegram trading bots — accepted industry pattern, but the encryption-at-rest and hard balance-cap safeguards below are not optional even in "fast prototype" mode, because this handles real user funds from day one.

### Testing strategy — devnet will NOT work for this, use paper mode instead

Solana devnet has no real Jupiter/Raydium liquidity for memecoins — there is nothing to actually swap into, so devnet "trades" won't validate real execution behavior. Correct testing order:

1. **Paper-trading mode** (`bot_settings.paper_mode = true`): full pipeline runs on real GMGN signals + real Jupiter price quotes, but no transaction is ever signed or sent. Log simulated fills, TP/SL triggers, and P&L as if real. This validates signal → decision → exit logic without touching funds.
2. **Mainnet, tiny real amounts** (0.01–0.05 SOL per trade) once paper mode looks correct — the only way to test real slippage and Jupiter routing behavior.

Do not attempt devnet swap testing for this feature — it will produce false negatives (nothing to buy) or false confidence (test-only pools that don't reflect mainnet liquidity/slippage).

### New schema (append to `schema.sql`, idempotent `ALTER TABLE ... IF NOT EXISTS` per existing convention)

- `user_wallets` — `user_id`, `encrypted_privkey`, `public_key`, `sol_balance_cached`, `created_at`
- `bot_settings` — `user_id`, `buy_amount_sol`, `tp_levels` (jsonb array, e.g. `[40, 50, 100]` = percent gain targets), `sl_percent` (e.g. `20` = percent loss trigger), `auto_trade_enabled`, `paper_mode`
- `positions` — `user_id`, `token_address`, `entry_price`, `entry_mc`, `amount_bought_sol`, `status` (`open`/`closed`), `tp_levels_hit` (jsonb array tracking partial exits if TP is tiered), `exit_reason` (`tp`/`sl`/`manual`), `opened_at`, `closed_at`, plus `pair_address` + `entry_price_native` (**the entry pool — see "Pricing" below; without it a mint's many pools produce phantom PnL**)

### Execution flow

1. GMGN whale poller (existing) detects a smart-wallet buy → existing pipeline already has this signal.
2. New: **Signal Evaluator** checks it against a minimum bar (reuse existing conviction/rug-risk engine scoring where sensible — don't build a second scoring system from scratch) before it's eligible for auto-trade, separate from whether it gets posted to the premium channel.
3. For each user with `auto_trade_enabled = true` and sufficient `sol_balance_cached`: **Trade Executor** buys via Jupiter swap API using `buy_amount_sol`. One open position per user per token — reject duplicate buys on repeat signals for a token already in an open position.
4. **Position Monitor** — polling loop (reuse the custom `fetch` wrapper and existing DexScreener ingest/cache layer, not a second polling system) checks each open position's price against its `tp_levels` and `sl_percent`.
5. On TP or SL hit: **Sell Executor** exits via Jupiter, updates `positions`, notifies user (new Telegram DM path, separate from the public/premium channel posting logic).

### Non-negotiable safeguards even in fast-prototype mode

- Private keys encrypted at rest, never logged, never returned in any API response.
- Hard cap: a trade can never attempt to spend more than `sol_balance_cached` allows — check balance immediately before signing, not just at settings-save time.
- One open position per token per user — no duplicate buys on repeat GMGN signals for the same token.
- Kill switch: `auto_trade_enabled` can be flipped off per-user (and there should be a global env-gated kill switch, following the existing pattern where all schedulers self-disable gracefully when their key is absent — same idea here) in case the execution loop misfires.

### Telegram commands (new bot surface, not the existing public/premium posting bot)

`/wallet` (show deposit address + balance), `/settings` (set buy amount, TP levels, SL), `/positions` (list open/closed), `/pause` and `/resume` (toggle `auto_trade_enabled`), `/paper on|off` (toggle paper mode), `/buy` and `/sell` (manual trades), `/withdraw` (send SOL out), `/report [week]` (PnL + trade count on demand — see "Trade reports" below).

### Inline tap menus + paste-a-CA

Maestro/Trojan-style button grid, attached to `/start`, `/help` and `/menu` (`TG_MENU_MAIN`), with a settings submenu and a per-token keyboard. **Every button is navigation only** — the load-bearing invariant. A callback either runs the same read-only handler its typed command runs, or replies with the command to type. Nothing that moves real SOL is reachable in one tap: live buys, live sells, `/withdraw` and leaving paper mode all still require their existing typed confirm, because a mis-tap on a phone must never spend someone's money. The Buy button on a token preview is a *prompt* that echoes `/buy <mint> <size>`, not an execution.

Two consequences worth not "simplifying" away:

- **`nav:resume` is refused when the user is out of paper mode AND live-authorized**, deferring to typed `/resume`. Re-arming entries for a funded live account is a real-money decision; in paper mode the same tap goes through immediately. `nav:pause` is always one tap — moving toward safety never needs a confirm.
- **The key-ack gate applies to callbacks too**, or the grid would be a way around the nudge the typed commands respect.

`callback_data` is `nav:`-namespaced (so it can't collide with the older `ackkey`) and Telegram hard-caps it at **64 bytes** — token-scoped actions carry a 32–44 char mint, which fits but leaves little room, so don't add fields to those.

Pasting a bare Solana mint into the DM scores it and replies with conviction/rug + whether it clears *that user's* gates. This required dropping the old `if (!msgText.startsWith('/')) continue;` filter in `tgCommandLoop`, so the loop now inspects non-slash text — `looksLikeSolanaMint()` is the guard: a base58 shape test (cheap, rejects ordinary chat without loading web3.js) then the real `isValidAddress` from `jupiter.js`. Anything else is still ignored exactly as before. Note the documented limit: the predicate proves a *structurally valid address*, not that a token exists at it — `tgCmdToken` handles the price miss.

### Access control — invite codes, not env vars

Onboarding a beta tester used to mean the founder curling the `INTERNAL_INGEST_SECRET`-gated `/api/debug/link-tg` by hand (`link-me.sh`) for every person. That is now the escape hatch, not the path. The path is invite codes:

- **`/gencode [count] [note]`** (founder only) mints single-use codes into the `access_codes` table and DMs them back. **`/codes`** lists the last 25 with redeemed/unused/expired state. Both are authorized by joining the chat's linked account against `ADMIN_EMAILS` — that's why `tgCmdUserFor` selects `u.email`. Neither is registered in `setMyCommands`, since that menu is visible to every tester.
- **`/redeem <CODE> <email>`** is the **only** command an unlinked chat may run — it's dispatched *before* the link gate in `handleTgCommand`, because an unredeemed tester has no `bot_settings` row by definition. It matches the email to an existing `users` row (deliberately does **not** create one: `bot_settings.user_id` is a NOT NULL FK, and minting a placeholder user per Telegram id would fork identity from the dashboard and admin stats), then links the chat, creates the encrypted wallet, and stamps `live_authorized_at`.
- Codes are `ALPHA-XXXX-XXXX` over an alphabet with **no I, L, O, 0 or 1** — these get read aloud and typed on phones. `normalizeAccessCode` tolerates lowercase, missing dashes and a missing prefix but deliberately does **not** substitute excluded characters: remapping a typo into a different valid-shaped code is worse than rejecting it.
- The claim is a **guarded `UPDATE ... WHERE redeemed_by_user_id IS NULL`** taken *before* wallet creation, so two chats racing one code admit exactly one. Anything failing after the claim **releases** the code (`test-tgcmd-redeem.js` asserts this), because a tester locked out holding a code that merely looks used is the worse failure.

**Real-money authorization is per-user now.** `liveTradingAuthorized(user)` is the single gate for live *buys*, and it passes when the user has `live_authorized_at` (from a redeemed code) **or** `AUTO_TRADE_LIVE_ENABLED === 'true'` — kept only as a global override for the founder's pre-code account and the harnesses, which seed `bot_settings` rows directly. Leave that env var `false` and hand out codes instead.

Authorized is **not** armed: `paper_mode` stays `TRUE` on redemption and only `/paper off confirm` flips it, so a fresh code can never spend SOL on its own. `AUTO_TRADE_ENABLED` remains the master kill switch above everything, and live **exits** stay ungated on authorization on purpose — a flag that stops new risk must never strand money already in a position.

**Bootstrap — `/link <admin-email>`.** `/gencode` authorizes through chat → `bot_settings` → `users.email`, so the founder must already be linked to mint anyone's code, and on a fresh database nobody is. `/link` breaks that cycle from the phone: it is dispatched before the link gate (like `/redeem`), accepted **only** for an address in `ADMIN_EMAILS` (an allowlist in source, in a private repo), and it **self-closes** — once that account has a chat linked, `/link` from any other chat is refused and the existing link is left untouched, so the allowlist leaking later buys nothing. Any other email gets the same private-beta brush-off a stranger gets, so this is not a self-serve door. It shares `/redeem`'s rate limiter (no email enumeration), sets `live_authorized_at` but leaves `paper_mode` TRUE, and names the precondition that failed — missing account *on the database this deploy is actually pointed at*, chat already linked, or `WALLET_ENCRYPTION_KEY` unset. That last part is the point: `link-me.sh` reported all three as an opaque curl failure with the reason only in server logs. `link-me.sh` remains the fallback escape hatch (and the only way to *move* an existing link). `node test-tgcmd-link.js` asserts all of it.

### Trade reports — daily + weekly, DM'd then pinned

Answers "is the bot actually making money, and is it doing it *consistently*?" `maybeSendTradeReports()` ticks hourly (`TG_REPORTS_ENABLED`, on by default whenever `TELEGRAM_BOT_TOKEN` is set — these are DMs, so no channel id is needed) and DMs each linked user their own numbers, then pins the message. `/report` and `/report week` render the same thing on demand, plus two read-only buttons on `TG_MENU_MAIN`.

The decisions worth not "simplifying" away:

- **Paper and live are counted separately and never summed.** Adding 100 SOL of simulated PnL to 0.05 SOL of real PnL produces a number that describes nothing, and in beta almost everything is paper. A track with no trades and nothing open renders as `''`, so a paper-only tester never reads a wall of zeroed live stats.
- **Only CLOSED trades count, keyed on `closed_at`.** An open position's paper markup is a quote, not a result — counting unrealized gains is the exact thing that makes a losing strategy look consistent. Open positions surface as a separate count so they aren't silently dropped.
- **PnL is folded in JS, not SQL,** because the weekly report needs a per-day breakdown off the same rows. Every `NUMERIC` is `Number()`'d on the way in — pg returns them as **strings**, and summing unconverted concatenates (`"0.5" + "0.3"` = `"0.50.3"`).
- **First sight seeds the marker instead of sending.** Markers live in `app_state` (durable across the redeploy that wipes `storage/`), keyed per user per kind, so onboarding someone mid-week can't hand them a backfill blast and a restart mid-sweep resumes instead of re-sending. The marker advances even on a *failed* send — retrying hourly for a user who blocked the bot would hammer Telegram all day.
- **An idle daily report is skipped; an idle weekly one still sends.** "We traded nothing" is the signal on a week, and it's the heartbeat that proves the scheduler is alive. A dead day is just noise.
- **Pinning replaces.** The previous pin of the same kind is unpinned *before* the new one goes up, or the chat accumulates a pin per day and the pin bar stops being a "current state" surface — the only reason to pin at all. Pins are silent (`disable_notification`), since the report itself already pinged them. A manual `/report` deliberately does **not** pin: a mid-day run would clobber the pinned end-of-day summary with a partial one.
- Recipients are every **linked** user, not `getAutoTradeUsers()` — someone who hit `/pause` still traded yesterday, and suppressing their report the moment they pause hides exactly the period most worth reading. An `ADMIN_EMAILS` chat gets an all-testers roll-up appended, the only view that shows whether the bot works across accounts rather than on one lucky one.

`node test-tgcmd-report.js` asserts all of the above. It stubs **undici in `require.cache`** as well as `./telegramBot`, because `tgBotApi` (which issues `pinChatMessage`/`unpinChatMessage`) goes through the module-local fetch wrapper and has no `telegramBot.js` seam.

### Pricing — a position is priced in the POOL IT BOUGHT IN

The load-bearing invariant behind every PnL number. **A Solana mint does not have "a price" — it has one price per pool, and they are not close.** Measured on production data while diagnosing this: FRIES had 15 pools spanning **101.6x**; the ticker "CTO" resolved to 18 pools across **11 distinct mints**, spanning 985x.

The original trade path called `fetchTokenLive()` — *sort every pair by liquidity, take the richest* — once at entry and again at exit, **recording nothing about which pool it picked**. When the winner changed between those two calls, entry and exit were readings of two different markets and the gap was credited to the paper bankroll as profit. A 1 SOL position reported **+926.98 SOL** (CTO) and **+174,590.99 SOL** (FRIES), inflating a 85 SOL paper balance to 175,602 SOL, while a ZECBALL trade whose pools sat within 1.9x reported the correct **+4.9998 SOL**. The pool spread, not the position size, predicted the error.

The fix, and why each part must stay:

- **`positions.pair_address` is the entry pool**, persisted by all three write paths (paper buy, live reservation, live settlement via `COALESCE` so a reconciled fill can't clobber it). `monitorPositions` passes it back as `fetchTradingQuote(mint, preferPair)`, so entry and exit are two readings of **one** market.
- **`fetchTradingQuote()` is deliberately separate from `fetchTokenLive()`.** `fetchTokenLive` still sorts by liquidity and takes `pairs[0]` — the right instinct for a *dashboard lookup*, where "the headline price" is what a human wants. It is wrong for a P&L calculation. Don't merge them.
- It **never falls back to `priceNative`**. That field is SOL-denominated while `priceUsd` is USD-denominated, so reading one as the other is a ~200x unit error — and `normalizeDexPair`'s `priceUsd || priceNative` fallback was writing it into `entry_price_usd`. That fallback is **left alone** for the dashboard (other surfaces depend on it); only the trade path got the strict resolver. `getSolPrice()` was rerouted through it too, because that single number scales every token quantity and every P&L in the system.
- It **requires `baseToken.address === mint`**, so a symbol collision can't price a position off someone else's token, and **skips `$0`-liquidity pools** — a ghost pool can't be sold into, so its printed price is not a price.
- **The monitor's price map is keyed by `(mint, pool)`, not mint.** Two users can hold the same token from different pools; collapsing them onto one price recreates the bug for the second user. Network cost stays flat because `dexPairsForMint` caches per mint, and `fetchTokenLive` now shares that cache (scoring calls both, on the identical URL — and the fetch wrapper runs with no keep-alive by design, so a duplicate call is a full extra handshake). It `.slice()`s before sorting: the old in-place `pairs.sort()` would corrupt the shared cache.
- **`MAX_TICK_GAIN_X` (100x) is belt-and-braces, not the fix.** A move that large between ticks is a bad read, so the tick is skipped, the position stays open for a later sane read, and the user gets one DM per position per boot pointing at manual `/sell`. It is deliberately symmetric (`1/100x` floor) but **must not swallow real losses** — a -50% move still fires the stop-loss. Note that the guard alone would *not* have caught this bug: a 50x pool spread inflates PnL tenfold while sitting comfortably inside the tolerance, which is why the pinning is what actually fixes it.
- **Legacy rows have `pair_address = NULL`** and are priced off the deepest pool with `pinned === false`, exactly as before. A fix that froze already-open positions would be worse than the bug it repairs.

`node test-autotrade-quote.js` asserts all of the above, including the two fixtures that matter most: a 900x decoy pool with 50x the liquidity sitting next to the real one, and a 50x decoy that slips *under* the plausibility guard so only the pin can stop it. Both were verified to **fail** against the pre-fix per-mint pricing (the 50x fixture books +49 SOL where +5 is correct) — a regression test that doesn't fail against the old code proves nothing.

### Build order

1. Schema + encrypted wallet generation/storage
2. Paper-trading mode end-to-end (signal → simulated buy → position monitor → simulated sell → Telegram notify)
3. Telegram command surface for settings/wallet/positions
4. Real Jupiter integration gated behind `paper_mode = false`, tested with tiny mainnet amounts only
5. Safeguards audit pass before enabling for any real user beyond the founder's own test account