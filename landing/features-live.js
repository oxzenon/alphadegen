// Live micro-readouts for the features section + statbar counters.
//
// [data-live] elements cycle through plausible output lines so every feature
// card ends in something that reads as a running process, not an icon + blurb.
// Honest framing: these are illustrative ambient samples of what each module
// outputs — no fabricated "we called X" claims (real receipts live in the
// leaderboard section, which is fed by the actual graded-calls API).
//
// [data-count]/[data-fmt] spans in the statbar count up when scrolled into
// view. The unit (+ / % / /) sits in a separate .u span in the markup, so it
// keeps its green styling — the old data-target counter overwrote the whole
// node's textContent, which is why the unit used to be baked into the number.
(function () {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // ── feature card readouts ─────────────────────────────────────────────
  const TOKENS = ['$FROG', '$MOCHI', '$PONKE', '$FWOG', '$GIGA', '$MOODENG', '$PEPEAI', '$SNEK', '$CHONK', '$WIF'];
  const WALLETS = ['7xC…b9e', '3xA…9f2', 'Bq4…e71', '9dF…c03', 'Hs2…77a', 'Kp9…41d'];
  const rnd = (a) => a[Math.floor(Math.random() * a.length)];
  const ri = (lo, hi) => lo + Math.floor(Math.random() * (hi - lo));

  function sparkbars(n) {
    const B = '▁▂▃▄▅▆▇';
    let s = '', v = ri(0, 3);
    for (let i = 0; i < n; i++) {
      v = Math.max(0, Math.min(6, v + ri(-1, 3)));
      s += B[v];
    }
    return s;
  }

  // When script.js's DexScreener fetch has populated alphaState, prefer real
  // symbols over the seed list so the readouts match the rest of the page.
  function liveToken() {
    const pairs = (typeof alphaState !== 'undefined' && alphaState.tokens) || [];
    if (pairs.length) {
      const p = pairs[Math.floor(Math.random() * pairs.length)];
      const sym = p.baseToken && p.baseToken.symbol;
      if (sym) return '$' + sym;
    }
    return rnd(TOKENS);
  }

  const GEN = {
    wallet() {
      return `<span class="w">${rnd(WALLETS)}</span> ↗ entered <span class="w">${liveToken()}</span> · <span class="gs">+$${ri(8, 90)}K</span>`;
    },
    scan: (function () {
      let n = 24382;
      return function () {
        n += ri(1, 5);
        return `<span class="w">${n.toLocaleString()}</span> scanned · <span class="gs">+${ri(1, 5)}</span> in last 2s`;
      };
    })(),
    whale() {
      const buy = Math.random() > 0.3;
      return `<span class="${buy ? 'g' : 'r'}">${buy ? '▲' : '▼'} $${ri(40, 340)}K ${buy ? 'buy' : 'sell'}</span> → <span class="w">${liveToken()}</span> · ${ri(2, 40)}s ago`;
    },
    rug() {
      if (Math.random() > 0.45) {
        return `LP locked <span class="g">✓</span> · mint revoked <span class="g">✓</span> · <span class="g">PASS</span>`;
      }
      return `insider hold <span class="a">${ri(28, 62)}%</span> <span class="a">⚠</span> · <span class="a">SKIPPED</span>`;
    },
    sentiment() {
      return `X hype <span class="bars">${sparkbars(8)}</span> <span class="gs">+${ri(40, 320)}%/hr</span>`;
    },
    ai() {
      const score = ri(58, 96);
      const call = score >= 75;
      return `conviction <span class="${call ? 'g' : 'a'}">${score}/100</span> · refute pass <span class="g">✓</span> · <span class="${call ? 'g' : 'a'}">${call ? 'CALL' : 'HOLD'}</span>`;
    },
    narrative: (function () {
      const N = ['ai-agents', 'animals', 'celeb', 'politifi', 'food', 'retro'];
      return function () {
        const picks = N.slice().sort(() => Math.random() - 0.5).slice(0, 3);
        const arrows = ['<span class="g">↑</span>', '<span class="r">↓</span>', '─'];
        return picks.map((p, i) => `#${i + 1} <span class="w">${p}</span> ${arrows[ri(0, 3)]}`).join(' · ');
      };
    })(),
    terminal() {
      return `$ alphadegen --live <span class="fcursor"></span>`;
    },
  };

  document.querySelectorAll('[data-live]').forEach((el, i) => {
    const gen = GEN[el.dataset.live];
    if (!gen) return;
    el.innerHTML = gen();
    if (reduced || el.dataset.live === 'terminal') return; // terminal just blinks
    // stagger the swap timers so the grid doesn't tick in lockstep
    setTimeout(function loop() {
      el.classList.add('swap');
      setTimeout(() => {
        el.innerHTML = gen();
        el.classList.remove('swap');
      }, 300);
      setTimeout(loop, 2600 + Math.random() * 2400);
    }, 600 + i * 420);
  });

  // ── statbar counters ──────────────────────────────────────────────────
  function fmt(v, f) {
    if (f === 'M') return (v / 1e6).toFixed(1) + 'M';
    if (f === 'K') return Math.floor(v / 1e3) + 'K';
    return v.toFixed(1);
  }
  const countEls = document.querySelectorAll('[data-count]');
  if (countEls.length) {
    if (reduced || !('IntersectionObserver' in window)) {
      countEls.forEach((el) => { el.textContent = fmt(parseFloat(el.dataset.count), el.dataset.fmt); });
    } else {
      const obs = new IntersectionObserver((entries) => {
        entries.forEach((entry) => {
          if (!entry.isIntersecting) return;
          const el = entry.target;
          obs.unobserve(el);
          const target = parseFloat(el.dataset.count), f = el.dataset.fmt;
          const t0 = performance.now(), dur = 1600;
          (function step(now) {
            const t = Math.min((now - t0) / dur, 1);
            el.textContent = fmt(target * (1 - Math.pow(1 - t, 3)), f);
            if (t < 1) requestAnimationFrame(step);
          })(performance.now());
        });
      }, { threshold: 0.5 });
      countEls.forEach((el) => obs.observe(el));
    }
  }

  // ── top movers table (social-proof section) ───────────────────────────
  // Real pairs from script.js's alphaState, sorted by 24h change. Shows the
  // honest "connecting…" empty state until the DexScreener fetch lands —
  // never placeholder numbers. Re-renders every 10s.
  const moversBody = document.querySelector('[data-sp-movers]');
  if (moversBody) {
    function fmtUsd(v) {
      if (v == null || !isFinite(v)) return '—';
      if (v >= 1e6) return '$' + (v / 1e6).toFixed(1) + 'M';
      if (v >= 1e3) return '$' + Math.round(v / 1e3) + 'K';
      return '$' + v.toFixed(0);
    }
    function fmtPrice(v) {
      if (!v || !isFinite(v)) return '—';
      if (v >= 1) return '$' + v.toFixed(2);
      return '$' + v.toPrecision(3);
    }
    function renderMovers() {
      const pairs = (typeof alphaState !== 'undefined' && alphaState.tokens) || [];
      if (!pairs.length) return; // keep the "connecting…" empty state
      const top = pairs
        .filter((p) => p.baseToken && p.baseToken.symbol)
        .slice()
        .sort((a, b) => ((b.priceChange && b.priceChange.h24) || 0) - ((a.priceChange && a.priceChange.h24) || 0))
        .slice(0, 6);
      if (!top.length) return;
      moversBody.innerHTML = top.map((p) => {
        const chg = (p.priceChange && p.priceChange.h24) || 0;
        const up = chg >= 0;
        return `<tr class="sp-mover-row" data-url="https://dexscreener.com/solana/${p.pairAddress || ''}">
          <td class="lb-ticker">$${p.baseToken.symbol}</td>
          <td class="lb-num">${fmtPrice(parseFloat(p.priceUsd))}</td>
          <td class="lb-num ${up ? 'sp-up' : 'sp-dn'}">${up ? '+' : '−'}${Math.abs(chg).toFixed(1)}%</td>
          <td class="lb-num sp-vol">${fmtUsd(p.volume && p.volume.h24)}</td>
        </tr>`;
      }).join('');
      moversBody.querySelectorAll('.sp-mover-row[data-url]').forEach((row) => {
        row.addEventListener('click', () => window.open(row.dataset.url, '_blank', 'noopener'));
      });
    }
    renderMovers();
    setInterval(renderMovers, 10000);
  }

  // ── 3D depth pass (fine-pointer devices only) ─────────────────────────
  // (Hero-wall parallax removed at the founder's request — cards only.)
  const finePointer = window.matchMedia('(hover: hover) and (pointer: fine)').matches;

  // feature cards: pointer-following tilt + glow position
  if (finePointer && !reduced) {
    document.querySelectorAll('.fcard').forEach((card) => {
      card.addEventListener('mouseenter', () => {
        card.style.transition = 'transform 0.08s ease-out';
      });
      card.addEventListener('mousemove', (e) => {
        const r = card.getBoundingClientRect();
        const px = (e.clientX - r.left) / r.width;
        const py = (e.clientY - r.top) / r.height;
        card.style.transform =
          'perspective(700px) rotateX(' + ((0.5 - py) * 6).toFixed(2) + 'deg)' +
          ' rotateY(' + ((px - 0.5) * 8).toFixed(2) + 'deg) translateY(-2px)';
        card.style.setProperty('--mx', (px * 100).toFixed(1) + '%');
        card.style.setProperty('--my', (py * 100).toFixed(1) + '%');
      });
      card.addEventListener('mouseleave', () => {
        card.style.transition = '';
        card.style.transform = ''; // fall back to the CSS hover/rest state
      });
    });
  }
})();
