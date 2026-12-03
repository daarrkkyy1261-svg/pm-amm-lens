// Reads every pm-AMM market on devnet and measures how well the last traded price predicted the resolved outcome.
const fs = require('fs'), path = require('path');
const { Connection, PublicKey, Keypair } = require('@solana/web3.js');
const { AnchorProvider, Wallet } = require('@anchor-lang/core');
const { PmAmmClient } = require('@pm-amm/sdk');
const { i80f48ToNumber, capitalPhi } = require('@pm-amm/sdk/math');
(async () => {
  const c = new Connection('https://api.devnet.solana.com', 'confirmed');
  const cl = PmAmmClient.fromProvider(new AnchorProvider(c, new Wallet(Keypair.generate()), { commitment: 'confirmed' }), new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y'), new PublicKey('3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ'));
  const ms = await cl.fetchAllMarkets(443);
  const rows = ms.map((e) => { const m = e.account || e; const nm = Buffer.from(m.name).toString().replace(/\0+$/, '');
    const L = i80f48ToNumber(m.lZero), end = m.endTs.toNumber(), last = m.lastAccrualTs.toNumber();
    const Leff = L * Math.sqrt(Math.max(end - last, 1)); const x = i80f48ToNumber(m.reserveYes), y = i80f48ToNumber(m.reserveNo);
    const price = Leff > 0 ? capitalPhi((y - x) / Leff) : 0.5;
    return { name: nm, end, resolved: m.resolved, win: m.winningSide, price, L, shares: i80f48ToNumber(m.totalLpShares), dur: end - m.startTs?.toNumber?.() }; });
  const res = rows.filter((r) => r.resolved && (r.win === 1 || r.win === 2));
  const bins = Array.from({ length: 5 }, () => ({ n: 0, p: 0, y: 0 }));
  for (const r of res) { const b = Math.min(4, Math.floor(r.price * 5)); bins[b].n++; bins[b].p += r.price; bins[b].y += r.win === 1 ? 1 : 0; }
  const kind = (n) => /5m round/i.test(n) ? 'bot 5m rounds' : 'other';
  const byKind = {}; for (const r of rows) { const k = kind(r.name); byKind[k] = byKind[k] || { total: 0, resolved: 0 }; byKind[k].total++; if (r.resolved) byKind[k].resolved++; }
  const out = { generated: new Date().toISOString(), total: rows.length, resolved: res.length, unresolvedPastExpiry: rows.filter((r) => !r.resolved && r.end < Date.now() / 1000).length, byKind, calibration: bins.map((b, i) => ({ bin: `${i * 20}-${i * 20 + 20}%`, n: b.n, predicted: b.n ? b.p / b.n : null, realisedYes: b.n ? b.y / b.n : null })) };
  fs.writeFileSync(path.join(__dirname, '..', 'data', 'onchain.json'), JSON.stringify(out, null, 1)); console.log(JSON.stringify(out, null, 1));
})().catch((e) => console.error('ERR', e.message));
