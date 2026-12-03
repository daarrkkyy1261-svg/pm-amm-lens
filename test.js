const PM = require('./lib.js'); const assert = require('assert');
const close = (a, b, e = 1e-6, m = '') => assert(Math.abs(a - b) < e, `${m} ${a} vs ${b}`);
close(PM.Phi(0), 0.5); close(PM.Phi(1.96), 0.9750021, 1e-6); close(PM.PhiInv(0.975), 1.959964, 1e-5);
for (const P of [0.1, 0.5, 0.8]) { const s = PM.pmFromPrice(P, 100); close(PM.pmInvariant(s), 0, 1e-8, 'inv'); close(PM.pmPrice(s), P, 1e-9);
  close(PM.pmValue(s), 100 * PM.phi(PM.PhiInv(P)), 1e-7, 'value'); }
const s = PM.pmFromPrice(0.5, 100), t = PM.pmBuyYes(s, 10);
close(PM.pmInvariant(t.state), 0, 1e-7); assert(t.avg > 0.5 && t.avg < 1 && PM.pmPrice(t.state) > 0.5);
const big = PM.pmBuyYes(s, 1e3); assert(big.avg <= 1 && big.out >= 1e3);
const c = PM.compare(0.5, 100, [1, 10, 50]); console.log(JSON.stringify(c.map(r=>[r.size,r.pm.slip.toFixed(4),r.cp.slip.toFixed(4),r.lmsr.slip.toFixed(4)])));
const sim = PM.simulateLP({ paths: 1500, steps: 150 }); console.log(sim.mean);
assert(sim.mean.dynamic > 0.35 && sim.mean.dynamic < 0.65 && sim.mean.static < 0.1);
console.log('ok');
