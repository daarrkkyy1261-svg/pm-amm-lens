// Download 5-minute candles from Coinbase for the backtest. Run: node lab/fetch.cjs [days]
const fs = require('fs'), path = require('path');
const DAYS = +(process.argv[2] || 75), G = 300, STEP = 300 * G;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  const end = Math.floor(Date.now() / 1000 / G) * G, start = end - DAYS * 86400;
  fs.mkdirSync(path.join(__dirname, 'data'), { recursive: true });
  for (const a of ['BTC', 'ETH', 'SOL']) {
    const rows = new Map();
    for (let t = start; t < end; t += STEP) {
      const s = new Date(t * 1000).toISOString(), e = new Date(Math.min(t + STEP, end) * 1000).toISOString();
      for (let k = 0; k < 4; k++) {
        const r = await fetch(`https://api.exchange.coinbase.com/products/${a}-USD/candles?granularity=${G}&start=${s}&end=${e}`, { headers: { 'user-agent': 'lab' } });
        if (r.ok) { for (const c of await r.json()) rows.set(c[0], c[4]); break; }
        await sleep(800 * (k + 1));
      }
      await sleep(180);
    }
    const ts = [...rows.keys()].sort((x, y) => x - y);
    fs.writeFileSync(path.join(__dirname, 'data', a + '.json'), JSON.stringify({ asset: a, step: G, t0: ts[0], closes: ts.map((t) => [t, rows.get(t)]) }));
    console.log(a, ts.length, 'candles', new Date(ts[0] * 1000).toISOString(), '->', new Date(ts[ts.length - 1] * 1000).toISOString());
  }
})();
