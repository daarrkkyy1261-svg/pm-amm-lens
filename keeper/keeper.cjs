// Halflife keeper: opens pm-AMM markets at a model-fair price and resolves them from multi-venue evidence.
const fs = require('fs'), path = require('path');
const { Connection, PublicKey, Keypair, LAMPORTS_PER_SOL } = require('@solana/web3.js');
const { AnchorProvider, Wallet } = require('@anchor-lang/core');
const { PmAmmClient } = require('@pm-amm/sdk');
const { capitalPhi } = require('@pm-amm/sdk/math');
const { settle, spotAndVol } = require('./sources.cjs');

const PROGRAM_ID = new PublicKey('GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y');
const USDC = new PublicKey('3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ');
const RPC = process.env.RPC || 'https://api.devnet.solana.com';
const DATA = path.join(__dirname, '..', 'data', 'markets.json');
const GRACE = 300;            // dispute window after expiry, seconds
const NEAR_STRIKE = 0.0005;   // |price-K|/K below this: too close to call, not auto-resolved
const DEPOSIT = 25;           // mUSDC seed liquidity per market
const MAX_CREATE = +(process.env.MAX_CREATE || 1);
const TARGET_OPEN = 3;
const LADDER_STEPS = [-3, -2.5, -2, -1.5, -1, -0.5, 0, 0.5, 1];   // strikes in units of sigma-to-expiry around spot
const LADDER_HOURS = 24, LADDER_DEPOSIT = 100;
const now = () => Math.floor(Date.now() / 1000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function load() { try { return JSON.parse(fs.readFileSync(DATA, 'utf8')); } catch { return { updated: 0, markets: [] }; } }
function save(s) { s.updated = now(); fs.mkdirSync(path.dirname(DATA), { recursive: true }); fs.writeFileSync(DATA, JSON.stringify(s, null, 1)); }
function keypair() {
  if (process.env.KEEPER_SECRET) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(process.env.KEEPER_SECRET)));
  const f = path.join(__dirname, '.keeper-key.json');
  if (fs.existsSync(f)) return Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(f))));
  const k = Keypair.generate(); fs.writeFileSync(f, JSON.stringify([...k.secretKey]), { mode: 0o600 }); return k;
}
async function faucet(pub) {
  try {
    const r = await fetch('https://pm-amm-devnet.vercel.app/api/faucet', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ wallet: pub }) });
    console.log('faucet', r.status, (await r.text()).slice(0, 120));
  } catch (e) { console.log('faucet error', e.message); }
}
const fmtStrike = (a, k) => (a === 'SOL' ? k.toFixed(2) : a === 'ETH' ? k.toFixed(0) : k.toFixed(0));
const roundStrike = (a, k) => (a === 'SOL' ? Math.round(k * 20) / 20 : a === 'ETH' ? Math.round(k / 5) * 5 : Math.round(k / 100) * 100);
const utc = (t) => new Date(t * 1000).toISOString().slice(5, 16).replace('T', ' ');

async function disputes() {
  const repo = process.env.GITHUB_REPOSITORY; if (!repo) return [];
  try {
    const r = await fetch(`https://api.github.com/repos/${repo}/issues?labels=dispute&state=open`, { headers: { 'user-agent': 'halflife-keeper', ...(process.env.GITHUB_TOKEN ? { authorization: 'Bearer ' + process.env.GITHUB_TOKEN } : {}) } });
    return r.ok ? (await r.json()).map((i) => (i.title + ' ' + (i.body || ''))) : [];
  } catch { return []; }
}

async function resolveDue(client, state) {
  const disp = await disputes();
  for (const m of state.markets) {
    if (m.status !== 'open' || now() < m.endTs + GRACE) continue;
    const onchain = await client.fetchMarket(new PublicKey(m.pda));
    if (onchain && onchain.resolved) { m.status = 'resolved'; m.resolution = m.resolution || { note: 'resolved elsewhere', side: onchain.winningSide === 1 ? 'yes' : 'no' }; continue; }
    if (disp.some((t) => t.includes('#' + m.id) || t.includes(m.pda))) { m.flag = 'dispute issue open: resolution paused'; console.log('paused by dispute', m.id); continue; }
    const ev = await settle(m.asset, m.endTs);
    const checkedAt = now();
    if (!ev.ok) { m.status = 'disputed'; m.resolution = { status: 'not resolved', reason: ev.reason, evidence: ev.sources, checkedAt }; console.log('disputed', m.id, ev.reason); continue; }
    const gap = Math.abs(ev.median - m.strike) / m.strike;
    if (gap < NEAR_STRIKE) { m.status = 'contested'; m.resolution = { status: 'not resolved', reason: `settlement price within ${(NEAR_STRIKE * 100).toFixed(2)}% of strike, too close to call`, median: ev.median, evidence: ev.sources, checkedAt }; continue; }
    const side = ev.median > m.strike ? 'yes' : 'no';
    try {
      const sig = await client.send.resolveMarket(new PublicKey(m.pda), side);
      m.status = 'resolved';
      m.resolution = { side, median: ev.median, spread: ev.spread, venues: ev.sources.length, evidence: ev.sources, rule: 'median of 1m candle close ending at expiry, >=2 venues, spread<=0.5%', resolvedAt: now(), tx: sig };
      console.log('resolved', m.id, side, ev.median, sig);
    } catch (e) { console.log('resolve failed', m.id, e.message); m.flag = 'resolve tx failed, will retry'; }
  }
}

async function createMissing(client, state, conn, pub) {
  const open = state.markets.filter((m) => m.status === 'open' && m.endTs > now() + 600);
  let need = Math.min(MAX_CREATE, Math.max(0, TARGET_OPEN - open.length));
  if (need === 0) return;
  const bal = (await conn.getBalance(pub)) / LAMPORTS_PER_SOL;
  console.log('SOL balance', bal.toFixed(3));
  const plans = [];
  const horizons = [7200, 6 * 3600, 24 * 3600, 48 * 3600];
  const assets = ['SOL', 'BTC', 'ETH'];
  let i = state.markets.length;
  while (plans.length < need) {
    const a = assets[i % 3], h = horizons[(i >> 1) % horizons.length]; i++;
    const have = state.markets.some((m) => m.status === 'open' && m.asset === a && Math.abs((m.endTs - now()) - h) < h * 0.3);
    if (have && i < state.markets.length + 24) continue;
    plans.push({ a, h });
  }
  for (const p of plans) {
    if (bal < 0.06) { console.log('low SOL, skipping creation'); break; }
    const { spot, hourlyVol } = await spotAndVol(p.a);
    const T = p.h / 3600, sigT = hourlyVol * Math.sqrt(T);
    // strike a fraction of one sigma away from spot, alternating side so the book has both calls and puts
    const off = [0, 0.5, -0.5, 1][(state.markets.length + plans.indexOf(p)) % 4];
    const K = roundStrike(p.a, spot * Math.exp(off * sigT));
    const fair = capitalPhi((Math.log(spot / K) - 0.5 * sigT * sigT) / sigT);
    const bps = Math.max(200, Math.min(9800, Math.round(fair * 10000)));
    const endTs = now() + p.h;
    const name = `${p.a} > $${fmtStrike(p.a, K)} at ${utc(endTs)} UTC?`;
    try {
      const r = await client.send.createMarket({ name, durationSecs: p.h, initialPriceBps: bps, depositUsdc: DEPOSIT });
      state.markets.push({ id: r.marketId, pda: r.marketPda, asset: p.a, comparator: '>', strike: K, name, endTs, createdAt: now(), createTx: r.signature, status: 'open',
        creation: { spot, hourlyVol, horizonHours: T, sigmaToExpiry: sigT, fairProbability: fair, openBps: bps, method: 'P = Phi((ln(S/K) - sigma^2/2) / sigma), sigma = 1.4826*MAD of ~12d hourly returns' } });
      console.log('created', r.marketId, name, 'open', bps / 100 + '%');
      save(state);
    } catch (e) { console.log('create failed', name, e.message); }
  }
}


// A ladder is one market per strike on the same asset and expiry. Floor (the app) buys NO tokens across the ladder to replicate a put.
async function createLadders(client, state, conn, pub) {
  const MAXL = +(process.env.MAX_LADDERS || 3);
  let made = 0;
  for (const a of ['SOL', 'BTC', 'ETH']) {
    if (made >= MAXL) break;
    const have = state.markets.some((m) => m.ladder && m.ladder.asset === a && m.status === 'open' && m.endTs > now() + 3 * 3600);
    if (have) continue;
    const bal = (await conn.getBalance(pub)) / LAMPORTS_PER_SOL;
    if (bal < LADDER_STEPS.length * 0.05 + 0.1) { console.log('ladder skipped, SOL', bal.toFixed(2)); continue; }
    const { spot, hourlyVol } = await spotAndVol(a);
    const endTs = Math.ceil((now() + LADDER_HOURS * 3600) / 3600) * 3600;
    const T = (endTs - now()) / 3600, sigT = hourlyVol * Math.sqrt(T);
    const strikes = [...new Set(LADDER_STEPS.map((z) => roundStrike(a, spot * Math.exp(z * sigT))))];
    console.log('ladder', a, 'spot', spot, 'sigmaT', (sigT * 100).toFixed(2) + '%', 'strikes', strikes.join(','));
    for (let i = 0; i < strikes.length; i++) {
      const K = strikes[i];
      const fair = capitalPhi((Math.log(spot / K) - 0.5 * sigT * sigT) / sigT);
      const bps = Math.max(100, Math.min(9900, Math.round(fair * 10000)));
      const name = `${a} > $${fmtStrike(a, K)} at ${utc(endTs)} UTC?`;
      try {
        const r = await client.send.createMarket({ name, durationSecs: endTs - now(), initialPriceBps: bps, depositUsdc: LADDER_DEPOSIT });
        state.markets.push({ id: r.marketId, pda: r.marketPda, asset: a, comparator: '>', strike: K, name, endTs: endTs, createdAt: now(), createTx: r.signature, status: 'open',
          ladder: { asset: a, expiry: endTs, index: i, size: strikes.length },
          creation: { spot, hourlyVol, horizonHours: T, sigmaToExpiry: sigT, fairProbability: fair, openBps: bps, method: 'P = Phi((ln(S/K) - sigma^2/2) / sigma), sigma = 1.4826*MAD of ~12d hourly returns' } });
        save(state); console.log('  created', K, bps / 100 + '%');
      } catch (e) { console.log('  create failed', K, e.message.slice(0, 160)); }
    }
    made++;
  }
}

(async () => {
  const kp = keypair(); const conn = new Connection(RPC, 'confirmed');
  console.log('keeper', kp.publicKey.toBase58());
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: 'confirmed' });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC);
  await faucet(kp.publicKey.toBase58()); await sleep(2500);
  const state = load();
  await resolveDue(client, state); save(state);
  await createLadders(client, state, conn, kp.publicKey); save(state);
  await createMissing(client, state, conn, kp.publicKey);
  save(state);
  const c = (s) => state.markets.filter((m) => m.status === s).length;
  console.log('open', c('open'), 'resolved', c('resolved'), 'disputed', c('disputed'), 'contested', c('contested'));
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
