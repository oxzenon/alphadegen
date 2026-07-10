// Live micro-readouts for the feature cards/modules.
// Each [data-live] element cycles through plausible output lines so every
// feature reads as a running process, not an icon + blurb. Honest framing:
// these are illustrative samples of what each module outputs, clearly
// ambient — no fabricated "we called X" claims.
(function () {
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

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

  const GEN = {
    wallet() {
      return `<span class="w">${rnd(WALLETS)}</span> ↗ entered <span class="w">${rnd(TOKENS)}</span> · <span class="gs">+$${ri(8, 90)}K</span>`;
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
      return `<span class="${buy ? 'g' : 'r'}">${buy ? '▲' : '▼'} $${ri(40, 340)}K ${buy ? 'buy' : 'sell'}</span> → <span class="w">${rnd(TOKENS)}</span> · ${ri(2, 40)}s ago`;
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
      return `$ alphadegen --live <span class="cursor"></span>`;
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
})();
