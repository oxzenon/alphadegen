// 3D smart-money network graph — shared engine for the network-section
// concepts. Canvas 2D with manual perspective projection: no WebGL, no
// libraries, no glossy materials — flat glowing dots, 1px edges, mono
// labels. Reads as a data viz inside a terminal, not a 3D render.
//
// Honesty note: node labels are illustrative ambient data (shorthand
// addresses + familiar tickers), same treatment as the hero wall's
// ghosted ticker cells — not claimed live positions.
//
// Degradation ladder:
//   prefers-reduced-motion  → one static frame, no loop, no pulses
//   low-end / narrow screen → fewer nodes, DPR capped at 1
//   scrolled out of view    → rAF loop fully paused (IntersectionObserver)
function initNetGraph(canvas, opts) {
  opts = opts || {};
  const ctx = canvas.getContext('2d');
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const lowEnd = (navigator.deviceMemory && navigator.deviceMemory <= 4)
    || window.matchMedia('(max-width: 768px)').matches;

  const GREEN = { r: 57, g: 255, b: 136 };   // wallets
  const CYAN  = { r: 0,  g: 209, b: 255 };   // tokens
  const TOKEN_LABELS = opts.tokenLabels || ['$PEPE', '$BONK', '$WIF', '$MOODENG', '$FWOG', '$PONKE', '$GIGA', '$SNEK'];
  const NTOK = Math.min(TOKEN_LABELS.length, opts.tokens != null ? opts.tokens : (lowEnd ? 5 : 8));
  const NWAL = opts.wallets != null ? opts.wallets : (lowEnd ? 16 : 30);
  const ROT_SPEED = opts.rotSpeed != null ? opts.rotSpeed : 0.00009; // rad/ms
  const TILT = 0.42;

  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  function walletLabel() {
    let a = '', b = '';
    for (let i = 0; i < 4; i++) a += B58[Math.floor(Math.random() * B58.length)];
    for (let i = 0; i < 4; i++) b += B58[Math.floor(Math.random() * B58.length)];
    return a + '…' + b;
  }
  function spherePoint(rMin, rMax) {
    const u = Math.random() * 2 - 1;
    const th = Math.random() * Math.PI * 2;
    const r = rMin + Math.random() * (rMax - rMin);
    const s = Math.sqrt(1 - u * u);
    return { x: r * s * Math.cos(th), y: r * u * 0.72, z: r * s * Math.sin(th) };
  }

  // ── build graph: tokens central, wallets orbiting, edges = fund flow ──
  const nodes = [];
  for (let i = 0; i < NTOK; i++) {
    const p = spherePoint(0.12, 0.5);
    nodes.push({ ...p, type: 'token', label: TOKEN_LABELS[i], base: lowEnd ? 3.2 : 3.8,
      ph: Math.random() * Math.PI * 2 });
  }
  for (let i = 0; i < NWAL; i++) {
    const p = spherePoint(0.55, 1.0);
    nodes.push({ ...p, type: 'wallet', label: (i % 4 === 0) ? walletLabel() : null,
      base: lowEnd ? 1.9 : 2.3, ph: Math.random() * Math.PI * 2 });
  }
  const edges = [];
  for (let i = NTOK; i < nodes.length; i++) {
    const links = 1 + (Math.random() < 0.35 ? 1 : 0);
    const used = new Set();
    for (let l = 0; l < links; l++) {
      const t = Math.floor(Math.random() * NTOK);
      if (used.has(t)) continue;
      used.add(t);
      edges.push({ a: i, b: t });
    }
  }

  // pre-rendered glow sprites (radial gradient) — cheap vs per-frame shadowBlur
  function makeSprite(c) {
    const s = document.createElement('canvas');
    s.width = s.height = 64;
    const g = s.getContext('2d');
    const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, 'rgba(255,255,255,0.95)');
    grad.addColorStop(0.18, `rgba(${c.r},${c.g},${c.b},0.9)`);
    grad.addColorStop(0.45, `rgba(${c.r},${c.g},${c.b},0.22)`);
    grad.addColorStop(1, `rgba(${c.r},${c.g},${c.b},0)`);
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
    return s;
  }
  const spriteWallet = makeSprite(GREEN);
  const spriteToken = makeSprite(CYAN);

  // ── layout / projection ──
  let W = 0, H = 0, R = 0, cx = 0, cy = 0;
  function resize() {
    const dpr = lowEnd ? 1 : Math.min(window.devicePixelRatio || 1, 1.75);
    W = canvas.clientWidth; H = canvas.clientHeight;
    canvas.width = W * dpr; canvas.height = H * dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    R = Math.min(W, H) * (opts.radius || 0.42);
    cx = W * (opts.cx != null ? opts.cx : 0.5);
    cy = H * (opts.cy != null ? opts.cy : 0.5);
  }
  const cosT = Math.cos(TILT), sinT = Math.sin(TILT);
  const FOV = 2.6;
  function project(n, cosY, sinY, t) {
    // gentle per-node drift so the cloud feels alive even mid-rotation
    const dx = Math.sin(t * 0.0005 + n.ph) * 0.02;
    const dy = Math.cos(t * 0.0004 + n.ph * 1.3) * 0.02;
    const x0 = n.x + dx, y0 = n.y + dy, z0 = n.z;
    const x = x0 * cosY + z0 * sinY;
    const z = -x0 * sinY + z0 * cosY;
    const y2 = y0 * cosT - z * sinT;
    const z2 = y0 * sinT + z * cosT;
    const s = FOV / (FOV + z2);
    return { x: cx + x * R * s, y: cy + y2 * R * s, s, z: z2 };
  }

  // ── transaction pulses ──
  const pulses = [];
  let nextPulseAt = 0;
  function spawnPulse(now) {
    if (pulses.length >= (lowEnd ? 2 : 4)) return;
    pulses.push({ e: edges[Math.floor(Math.random() * edges.length)], t0: now, dur: 650 + Math.random() * 450 });
  }

  // ── draw one frame ──
  function draw(now, rotY) {
    ctx.clearRect(0, 0, W, H);
    const cosY = Math.cos(rotY), sinY = Math.sin(rotY);
    const proj = nodes.map((n) => project(n, cosY, sinY, now));

    // edges (far-dimmed 1px lines)
    ctx.lineWidth = 1;
    for (const e of edges) {
      const a = proj[e.a], b = proj[e.b];
      const depth = (a.s + b.s) / 2 - 0.72; // ~0..0.55
      ctx.strokeStyle = `rgba(57,255,136,${Math.max(0.03, depth * 0.22).toFixed(3)})`;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
    }

    // active pulses: brightened edge + traveling packet
    for (let i = pulses.length - 1; i >= 0; i--) {
      const p = pulses[i];
      const u = (now - p.t0) / p.dur;
      if (u >= 1) { pulses.splice(i, 1); continue; }
      const a = proj[p.e.a], b = proj[p.e.b];
      const env = Math.sin(Math.PI * u); // ease in-out brightness envelope
      ctx.strokeStyle = `rgba(57,255,136,${(0.10 + env * 0.38).toFixed(3)})`;
      ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      const px = a.x + (b.x - a.x) * u, py = a.y + (b.y - a.y) * u;
      const ps = 10 + env * 6;
      ctx.drawImage(spriteWallet, px - ps / 2, py - ps / 2, ps, ps);
    }

    // nodes far→near, then labels
    const order = proj.map((p, i) => i).sort((i, j) => proj[j].z - proj[i].z);
    ctx.font = '10px "JetBrains Mono", Menlo, monospace';
    ctx.textBaseline = 'middle';
    for (const i of order) {
      const n = nodes[i], p = proj[i];
      const depth = Math.max(0, Math.min(1, (p.s - 0.72) / 0.55));
      const size = n.base * (2.4 + depth * 3.2) * 2;
      ctx.globalAlpha = 0.35 + depth * 0.65;
      ctx.drawImage(n.type === 'token' ? spriteToken : spriteWallet,
        p.x - size / 2, p.y - size / 2, size, size);
      if (n.label && depth > 0.38) {
        ctx.globalAlpha = (depth - 0.38) * 1.4;
        ctx.fillStyle = n.type === 'token' ? 'rgba(160,228,248,0.9)' : 'rgba(150,200,170,0.85)';
        ctx.fillText(n.label, p.x + size / 2 + 3, p.y);
      }
    }
    ctx.globalAlpha = 1;
  }

  // ── loop with visibility pause ──
  let rafId = null, visible = true, t0 = performance.now();
  function frame(now) {
    rafId = null;
    if (!visible) return;
    if (now >= nextPulseAt) {
      spawnPulse(now);
      nextPulseAt = now + 350 + Math.random() * 850;
    }
    draw(now, (now - t0) * ROT_SPEED);
    rafId = requestAnimationFrame(frame);
  }

  resize();
  window.addEventListener('resize', () => { resize(); if (reduced) draw(t0, 0.6); });

  if (reduced) {
    // static frame: fixed rotation + two pre-lit edges so it still explains
    pulses.push({ e: edges[2], t0: t0 - 300, dur: 1000 }, { e: edges[7 % edges.length], t0: t0 - 500, dur: 1000 });
    draw(t0, 0.6);
    pulses.length = 0;
    return;
  }
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      visible = entries[0].isIntersecting;
      if (visible && rafId === null) rafId = requestAnimationFrame(frame);
    }, { threshold: 0.05 }).observe(canvas);
  }
  rafId = requestAnimationFrame(frame);
}
window.initNetGraph = initNetGraph;
