// Market-maker lab backtest: replays an informed arbitrageur against four binary-market AMMs on real 5-minute candles.
// Each window is one "price > strike at expiry" market. Pool starts at some price, then an arbitrageur who knows the fair
// probability (from the spot price and trailing 7d volatility) moves the pool to that price every 5 minutes.
// LP return = value paid out to the LP at settlement / starting capital - 1. Fees are off (pure adverse selection).
const fs = require('fs'), path = require('path');
const { capitalPhi: Phi, phi, phiInv } = require('@pm-amm/sdk/math');
const clamp = (p) => Math.min(0.995, Math.max(0.005, p));

// --- AMMs: each returns reserve state as a function of price; LP capital D = marked value at the start price
// pm-AMM: x = L(u*Phi(u)+phi(u)-u), y = L(u*Phi(u)+phi(u)), u = PhiInv(p); pool value p*x+(1-p)*y = L*phi(u)
const pmRes = (p, L) => { const u = phiInv(p), b = u * Phi(u) + phi(u); return [L * (b - u), L * b]; };
function simPm(path, p0, dynamic) {           // path: fair probabilities p_0..p_N (p_N is 0/1), N steps
  const N = path.length - 1, u0 = phiInv(p0);
  const D = 1; const Lstep = (i) => dynamic ? Math.sqrt(N - i) : 1; // dynamic: L_eff = L0*sqrt(T-t)
  const Lscale = D / (phi(u0) * (dynamic ? Math.sqrt(N) : 1));
  let [x, y] = pmRes(p0, Lscale * Lstep(0)); let relX = 0, relY = 0;
  for (let i = 1; i <= N; i++) {
    const Ln = Lscale * Lstep(i), Lo = Lscale * Lstep(i - 1);
    if (dynamic) { const s = Ln / Lo; relX += x * (1 - s); relY += y * (1 - s); x *= s; y *= s; } // released tokens go to LPs
    if (i < N) [x, y] = pmRes(clamp(path[i]), Ln);   // arbitrageur moves the price along the curve
  }
  const yes = path[N] === 1;
  return ((yes ? relX + x : relY + y) / D) - 1;
}
function simCp(path, p0) {                    // constant product YES*NO=k, price = NO/(YES+NO)
  const N = path.length - 1, D = 1, s0 = D / (2 * p0 * (1 - p0)); let s = s0; let yes = path[N] === 1;
  let k = p0 * (1 - p0) * s0 * s0; let x = (1 - p0) * s0, y = p0 * s0;
  for (let i = 1; i < N; i++) { const p = clamp(path[i]); const S = Math.sqrt(k / (p * (1 - p))); x = (1 - p) * S; y = p * S; }
  return ((yes ? x : y) / D) - 1;
}
function simLmsr(path, p0) {                  // LMSR, capital = max loss = b*ln2 -> b = 1/ln2
  const N = path.length - 1, b = 1 / Math.log(2); let yes = path[N] === 1;
  const q = (p) => b * Math.log(p / (1 - p));   // qY - qN
  const C = (d) => b * Math.log(Math.exp(d / b) + 1); // cost with qN = 0, qY = d
  const d0 = q(p0), dT = q(clamp(path[N - 1]));
  const collected = C(dT) - C(d0), payout = yes ? dT - d0 : 0;
  const cap = Math.max(C(d0), C(d0) - d0);      // worst-case loss of the maker = its capital
  return (collected - payout) / cap;
}
const stats = (a) => { const n = a.length, m = a.reduce((s, v) => s + v, 0) / n, sd = Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / n); const s = [...a].sort((x, y) => x - y); return { n, mean: m, sd, p05: s[Math.floor(n * 0.05)], median: s[n >> 1], lossGt50: a.filter((v) => v < -0.5).length / n }; };

const out = { generated: new Date().toISOString(), rows: [], calibration: [], notes: {} };
const HOR = [12, 72, 288];                    // 1h, 6h, 24h in 5-minute steps
const VOLW = 2016;                            // 7 days of 5-minute returns
const OFF = [-0.5, 0, 0.5];
const robBrier = { std: 0, rob: 0, n: 0 }; const robCal = Array.from({ length: 10 }, () => ({ n: 0, pSum: 0, hit: 0 }));
const cal = Array.from({ length: 10 }, () => ({ n: 0, pSum: 0, hit: 0 })); let brierFair = 0, brier50 = 0, nB = 0;
for (const a of ['BTC', 'ETH', 'SOL']) {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', a + '.json')));
  const S = d.closes.map((c) => c[1]), n = S.length;
  const r = [0]; for (let i = 1; i < n; i++) r.push(Math.log(S[i] / S[i - 1]));
  const c1 = [0], c2 = [0]; for (let i = 1; i < n; i++) { c1.push(c1[i - 1] + r[i]); c2.push(c2[i - 1] + r[i] * r[i]); }
  const med = (arr) => { const q = [...arr].sort((x, y) => x - y); return q[q.length >> 1]; };
  const sigRob = (t0) => { const w = r.slice(t0 - VOLW + 1, t0 + 1); const m = med(w); return 1.4826 * med(w.map((v) => Math.abs(v - m))); };
  const res = {};
  for (const H of HOR) {
    for (let t0 = VOLW + 1; t0 + H < n; t0 += Math.max(6, H >> 1)) {
      const m = (c1[t0] - c1[t0 - VOLW]) / VOLW, v = (c2[t0] - c2[t0 - VOLW]) / VOLW - m * m, sig = Math.sqrt(v); // per-step stdev
      for (const off of OFF) {
        const K = S[t0] * Math.exp(off * sig * Math.sqrt(H));
        const fairAt = (i) => { const left = H - i; if (left <= 0) return S[t0 + H] > K ? 1 : 0; return Phi((Math.log(S[t0 + i] / K) - 0.5 * sig * sig * left) / (sig * Math.sqrt(left))); };
        const path_ = []; for (let i = 0; i <= H; i++) path_.push(fairAt(i));
        const pFair = clamp(path_[0]);
        const o = path_[H];
        { const sr = sigRob(t0), Kr = K; const pr = clamp(Phi((Math.log(S[t0] / Kr) - 0.5 * sr * sr * H) / (sr * Math.sqrt(H)))); const o2 = S[t0 + H] > K ? 1 : 0;
          robBrier.std += (pFair - o2) ** 2; robBrier.rob += (pr - o2) ** 2; robBrier.n++; const b2 = Math.min(9, Math.floor(pr * 10)); robCal[b2].n++; robCal[b2].pSum += pr; robCal[b2].hit += o2; }
        // calibration of opening price vs outcome
        const bin = Math.min(9, Math.floor(pFair * 10)); cal[bin].n++; cal[bin].pSum += pFair; cal[bin].hit += o; brierFair += (pFair - o) ** 2; brier50 += (0.5 - o) ** 2; nB++;
        for (const [open, label] of [[pFair, 'fair'], [0.5, 'flat50']]) {
          const key = `${a}|${H * 5}|${label}`; (res[key] = res[key] || { pm: [], pmStatic: [], cp: [], lmsr: [] });
          res[key].pm.push(simPm(path_, clamp(open), true)); res[key].pmStatic.push(simPm(path_, clamp(open), false));
          res[key].cp.push(simCp(path_, clamp(open))); res[key].lmsr.push(simLmsr(path_, clamp(open)));
        }
      }
    }
  }
  for (const [k, v] of Object.entries(res)) { const [asset, mins, open] = k.split('|'); out.rows.push({ asset, horizonMin: +mins, open, pmAmm: stats(v.pm), pmAmmStatic: stats(v.pmStatic), constantProduct: stats(v.cp), lmsr: stats(v.lmsr) }); }
}
out.calibration = cal.map((c, i) => ({ bin: `${i * 10}-${i * 10 + 10}%`, n: c.n, predicted: c.n ? c.pSum / c.n : null, realised: c.n ? c.hit / c.n : null }));
out.robust = { brierStd: robBrier.std / robBrier.n, brierRobust: robBrier.rob / robBrier.n, calibration: robCal.map((c, i) => ({ bin: `${i * 10}-${i * 10 + 10}%`, n: c.n, predicted: c.n ? c.pSum / c.n : null, realised: c.n ? c.hit / c.n : null })) };
out.notes = { brierFairOpen: brierFair / nB, brierFlat50: brier50 / nB, windows: nB, theory: 'pm-AMM paper: expected LP terminal wealth = deposited/2 when the price score is Brownian (SDK expectedTerminalWealth)', method: 'informed arbitrageur every 5 min; fees off; capital = marked value at open (LMSR: max loss)' };
fs.writeFileSync(path.join(__dirname, '..', 'data', 'backtest.json'), JSON.stringify(out, null, 1));
const pc = (v) => (v * 100).toFixed(1).padStart(6) + '%';
console.log('asset  hor  open   | pm-AMM(dyn)      | pm-AMM static  | const-product  | LMSR   (mean return, p05)');
for (const r of out.rows.sort((a, b) => a.asset.localeCompare(b.asset) || a.horizonMin - b.horizonMin || a.open.localeCompare(b.open)))
  console.log(r.asset, String(r.horizonMin).padStart(5), r.open.padEnd(6), '|', pc(r.pmAmm.mean), pc(r.pmAmm.p05), '|', pc(r.pmAmmStatic.mean), pc(r.pmAmmStatic.p05), '|', pc(r.constantProduct.mean), pc(r.constantProduct.p05), '|', pc(r.lmsr.mean), pc(r.lmsr.p05), ' n=', r.pmAmm.n);
console.log(JSON.stringify(out.notes), JSON.stringify(out.robust.brierStd), JSON.stringify(out.robust.brierRobust)); console.log(out.calibration.map((c) => `${c.bin}: n=${c.n} pred=${c.predicted && c.predicted.toFixed(3)} real=${c.realised && c.realised.toFixed(3)}`).join('\n'));
