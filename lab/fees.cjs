// Fee-aware pm-AMM LP economics. The program charges 2% on the USDC leg. A rational arbitrageur only trades when the gap between the
// fair price and the pool price beats the fee, and then moves the pool to the edge of that band. The fee he pays is LP income.
// Outputs: LP return from arbitrage alone, and the noise-trader volume (as a multiple of LP capital) needed to break even.
const fs = require('fs'), path = require('path');
const { capitalPhi: Phi, phi, phiInv } = require('@pm-amm/sdk/math');
const FEE = 0.02, clamp = (p) => Math.min(0.995, Math.max(0.005, p));
const pmRes = (p, L) => { const u = phiInv(p), b = u * Phi(u) + phi(u); return [L * (b - u), L * b]; };
function sim(path_, p0, dynamic, fee) {
  const N = path_.length - 1, D = 1, Ls = (i) => dynamic ? Math.sqrt(N - i) : 1, sc = D / (phi(phiInv(p0)) * (dynamic ? Math.sqrt(N) : 1));
  let [x, y] = pmRes(p0, sc * Ls(0)), pool = p0, relX = 0, relY = 0, feeInc = 0, vol = 0;
  for (let i = 1; i <= N; i++) {
    if (dynamic) { const s = Ls(i) / Ls(i - 1); relX += x * (1 - s); relY += y * (1 - s); x *= s; y *= s; }
    if (i < N) {
      const f = clamp(path_[i]); let target = pool;
      if (fee === 0) target = f; else if (f > pool * (1 + fee)) target = f / (1 + fee); else if (f < pool * (1 - fee)) target = f / (1 - fee);
      if (target !== pool) { const [nx, ny] = pmRes(clamp(target), sc * Ls(i)); const dy = ny - y, dx = nx - x; const a = Math.max(dy, 0) + Math.max(dx, 0); feeInc += fee * a; vol += a; x = nx; y = ny; pool = clamp(target); }
      else { pool = clamp(pool); }
    }
  }
  const yes = path_[N] === 1; return { ret: ((yes ? relX + x : relY + y) / D) - 1 + feeInc / D, vol: vol / D, feeInc: feeInc / D };
}
const out = { generated: new Date().toISOString(), fee: FEE, rows: [], halves: [] };
const VOLW = 2016, OFF = [-0.5, 0, 0.5];
const mean = (a) => a.reduce((s, v) => s + v, 0) / a.length;
const agg = {};
for (const a of ['BTC', 'ETH', 'SOL']) {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, 'data', a + '.json'))); const S = d.closes.map((c) => c[1]), n = S.length;
  const r = [0]; for (let i = 1; i < n; i++) r.push(Math.log(S[i] / S[i - 1]));
  const med = (arr) => { const q = [...arr].sort((x, y) => x - y); return q[q.length >> 1]; };
  for (const H of [12, 72, 288]) for (let t0 = VOLW + 1; t0 + H < n; t0 += Math.max(24, H >> 1)) {
    const w = r.slice(t0 - VOLW + 1, t0 + 1), m = med(w), sig = 1.4826 * med(w.map((v) => Math.abs(v - m)));
    const half = t0 < VOLW + (n - VOLW) / 2 ? 'first' : 'second';
    for (const off of OFF) {
      const K = S[t0] * Math.exp(off * sig * Math.sqrt(H));
      const fair = (i) => { const left = H - i; if (left <= 0) return S[t0 + H] > K ? 1 : 0; return Phi((Math.log(S[t0 + i] / K) - 0.5 * sig * sig * left) / (sig * Math.sqrt(left))); };
      const pth = []; for (let i = 0; i <= H; i++) pth.push(fair(i)); const p0 = clamp(pth[0]);
      for (const [fee, lab] of [[0, 'nofee'], [FEE, 'fee']]) {
        const R = sim(pth, p0, true, fee); for (const key of [`${H * 5}|${lab}|all`, `${H * 5}|${lab}|${half}`]) { (agg[key] = agg[key] || { ret: [], vol: [], fi: [] }); agg[key].ret.push(R.ret); agg[key].vol.push(R.vol); agg[key].fi.push(R.feeInc); }
      }
    }
  }
}
for (const [k, v] of Object.entries(agg)) { const [mins, lab, part] = k.split('|'); const row = { horizonMin: +mins, fee: lab, part, n: v.ret.length, meanReturn: mean(v.ret), arbVolume: mean(v.vol), feeIncome: mean(v.fi) };
  if (lab === 'fee') row.breakEvenNoiseVolume = Math.max(0, -row.meanReturn) / FEE; out.rows.push(row); }
out.rows.sort((a, b) => a.horizonMin - b.horizonMin || a.part.localeCompare(b.part) || a.fee.localeCompare(b.fee));
fs.writeFileSync(path.join(__dirname, '..', 'data', 'fees.json'), JSON.stringify(out, null, 1));
for (const r of out.rows) console.log(String(r.horizonMin).padStart(5), r.fee.padEnd(6), r.part.padEnd(6), 'n=' + r.n, 'ret', (r.meanReturn * 100).toFixed(1) + '%', 'arbVol', r.arbVolume.toFixed(2) + 'x', 'feeInc', (r.feeIncome * 100).toFixed(1) + '%', r.breakEvenNoiseVolume !== undefined ? 'breakeven noise vol ' + r.breakEvenNoiseVolume.toFixed(1) + 'x' : '');
