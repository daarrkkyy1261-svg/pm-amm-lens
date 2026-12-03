// pm-AMM Lens math. No dependencies. Works in browser (window.PM) and Node.
(function (root) {
  const SQ2PI = Math.sqrt(2 * Math.PI);
  const phi = (z) => Math.exp(-0.5 * z * z) / SQ2PI;
  function erf(x) { // Abramowitz-Stegun 7.1.26 refined with series fallback
    const s = Math.sign(x); x = Math.abs(x);
    if (x < 3) { // Taylor series, accurate
      let sum = x, term = x, n = 0;
      while (Math.abs(term) > 1e-17 && n < 200) { n++; term *= -x * x / n; sum += term / (2 * n + 1); }
      return s * 2 / Math.sqrt(Math.PI) * sum;
    }
    return s * (1 - Math.exp(-x * x) / (x * Math.sqrt(Math.PI)) * (1 - 1 / (2 * x * x)));
  }
  const Phi = (z) => 0.5 * (1 + erf(z / Math.SQRT2));
  function PhiInv(p) {
    let lo = -9, hi = 9;
    for (let i = 0; i < 80; i++) { const m = (lo + hi) / 2; if (Phi(m) < p) lo = m; else hi = m; }
    return (lo + hi) / 2;
  }
  // ---- static pm-AMM: (y-x)Phi((y-x)/L) + L phi((y-x)/L) - y = 0 ----
  const pmFromPrice = (P, L) => { const z = PhiInv(P); const y = L * (z * P + phi(z)); return { x: y - L * z, y, L }; };
  const pmPrice = (s) => Phi((s.y - s.x) / s.L);
  const pmValue = (s) => { const P = pmPrice(s); return P * s.x + (1 - P) * s.y; };
  const pmInvariant = (s) => { const d = s.y - s.x, z = d / s.L; return d * Phi(z) + s.L * phi(z) - s.y; };
  // z solving y' = L (z Phi(z) + phi(z)); the function is increasing in z
  function zFromY(y, L) {
    const t = y / L; let lo = -12, hi = 12;
    for (let i = 0; i < 90; i++) { const m = (lo + hi) / 2; if (m * Phi(m) + phi(m) < t) lo = m; else hi = m; }
    return (lo + hi) / 2;
  }
  // Buy YES with `a` USDC: mint a YES+NO, sell the NO into the pool for YES.
  function pmBuyYes(s, a, fee = 0) {
    const net = a * (1 - fee), y2 = s.y + net, z = zFromY(y2, s.L), x2 = y2 - s.L * z;
    const out = net + (s.x - x2); return { out, state: { x: x2, y: y2, L: s.L }, avg: a / out };
  }
  // ---- constant product pool, YES price = y/(x+y) ----
  const cpFromPrice = (P, k) => ({ x: Math.sqrt(k * (1 - P) / P), y: Math.sqrt(k * P / (1 - P)), k });
  const cpPrice = (s) => s.y / (s.x + s.y);
  function cpBuyYes(s, a, fee = 0) {
    const net = a * (1 - fee), y2 = s.y + net, x2 = s.k / y2, out = net + (s.x - x2);
    return { out, state: { x: x2, y: y2, k: s.k }, avg: a / out };
  }
  // ---- LMSR with liquidity b ----
  const lmsrCost = (q1, q2, b) => b * Math.log(Math.exp(q1 / b) + Math.exp(q2 / b));
  const lmsrPrice = (q1, q2, b) => 1 / (1 + Math.exp((q2 - q1) / b));
  function lmsrFromPrice(P, b) { return { q1: b * Math.log(P / (1 - P)), q2: 0, b }; }
  function lmsrBuyYes(s, a, fee = 0) {
    const net = a * (1 - fee), c0 = lmsrCost(s.q1, s.q2, s.b);
    let lo = 0, hi = net * 50 + 1;
    for (let i = 0; i < 100; i++) { const m = (lo + hi) / 2; if (lmsrCost(s.q1 + m, s.q2, s.b) - c0 < net) lo = m; else hi = m; }
    return { out: lo, state: { q1: s.q1 + lo, q2: s.q2, b: s.b }, avg: a / lo };
  }
  // Compare the three designs with equal capital at risk at P=0.5 (V0).
  function compare(P, V0, trades) {
    const L = V0 / phi(0), pm = pmFromPrice(P, L);
    const cp = cpFromPrice(P, V0 * V0 * 1.0);          // value at 0.5 = sqrt(k)
    const b = V0 / Math.log(2), lm = lmsrFromPrice(P, b);
    return trades.map((a) => {
      const r = { size: a };
      const A = pmBuyYes(pm, a), B = cpBuyYes(cp, a), C = lmsrBuyYes(lm, a);
      r.pm = { avg: A.avg, endPrice: pmPrice(A.state), slip: A.avg / P - 1 };
      r.cp = { avg: B.avg, endPrice: cpPrice(B.state), slip: B.avg / P - 1 };
      r.lmsr = { avg: C.avg, endPrice: lmsrPrice(C.state.q1, C.state.q2, b), slip: C.avg / P - 1 };
      return r;
    });
  }
  // ---- LP wealth simulation under Gaussian score dynamics (Moallemi-Robinson model) ----
  function rng(seed) { let s = seed >>> 0; return () => { s = (s + 0x6D2B79F5) >>> 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
  function gauss(r) { return Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r()); }
  // Arbitrageurs keep pool price equal to fair price P_t = Phi(S_t / sqrt(T-t)). LP wealth is marked to market.
  function simulateLP(opts) {
    const { paths = 2000, steps = 200, V0 = 1, seed = 7 } = opts || {};
    const r = rng(seed), dt = 1 / steps;
    const L0 = V0 / phi(0), k = V0 * V0;
    const res = { static: [], dynamic: [], cp: [], sample: null };
    for (let p = 0; p < paths; p++) {
      let S = 0, withdrawn = 0, prevLd = L0; const track = p === 0 ? [] : null;
      for (let i = 1; i <= steps; i++) {
        S += Math.sqrt(dt) * gauss(r);
        const rem = Math.max(1 - i * dt, 1e-9);
        let P = Phi(S / Math.sqrt(rem)); P = Math.min(Math.max(P, 1e-12), 1 - 1e-12);
        const z = PhiInv(P), Ld = L0 * Math.sqrt(rem);
        withdrawn += (prevLd - Ld) * phi(z); prevLd = Ld;
        if (track) track.push({ t: i * dt, P, st: L0 * phi(z), dy: Ld * phi(z) + withdrawn, cp: 2 * Math.sqrt(k * P * (1 - P)) });
      }
      const rem = 1e-9; let P = Phi(S / Math.sqrt(rem));
      P = Math.min(Math.max(P, 1e-12), 1 - 1e-12); const z = PhiInv(P);
      res.static.push(L0 * phi(z) / V0);
      res.dynamic.push((prevLd * phi(z) + withdrawn) / V0);
      res.cp.push(2 * Math.sqrt(k * P * (1 - P)) / V0);
      if (track) res.sample = track;
    }
    const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
    res.mean = { static: mean(res.static), dynamic: mean(res.dynamic), cp: mean(res.cp) };
    return res;
  }
  const PM = { phi, Phi, PhiInv, pmFromPrice, pmPrice, pmValue, pmInvariant, pmBuyYes, cpFromPrice, cpBuyYes, cpPrice, lmsrFromPrice, lmsrBuyYes, lmsrPrice, compare, simulateLP };
  if (typeof module !== 'undefined') module.exports = PM; else root.PM = PM;
})(this);
