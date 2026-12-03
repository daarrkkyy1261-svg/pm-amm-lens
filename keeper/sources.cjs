// Independent price sources. All public, no API key. Candle = 1 minute.
// Settlement price rule (documented in README):
//   price = median of the CLOSE of the 1-minute candle that ends at expiry, from every venue that answers.
//   needs >= 2 venues, and (max - min) / median <= 0.5%, otherwise the market is DISPUTED and is not resolved.
const PAIRS = {
  SOL: { cb: 'SOL-USD', kr: 'SOLUSD', bs: 'solusd' },
  BTC: { cb: 'BTC-USD', kr: 'XBTUSD', bs: 'btcusd' },
  ETH: { cb: 'ETH-USD', kr: 'ETHUSD', bs: 'ethusd' },
};
const J = async (u) => { const r = await fetch(u, { headers: { 'user-agent': 'halflife-keeper' } }); if (!r.ok) throw new Error(u + ' ' + r.status); return r.json(); };
const iso = (t) => new Date(t * 1000).toISOString().replace('.000Z', 'Z');

// close of the candle whose open time is (endTs - 60), i.e. the minute that ends at endTs
async function coinbase(a, end) {
  const o = end - 60;
  const d = await J(`https://api.exchange.coinbase.com/products/${PAIRS[a].cb}/candles?granularity=60&start=${iso(o)}&end=${iso(end)}`);
  const c = d.find((x) => x[0] === o); if (!c) throw new Error('coinbase no candle');
  return { venue: 'coinbase', price: +c[4], candleOpen: o, ohlc: [c[3], c[2], c[1], c[4]] };
}
async function kraken(a, end) {
  const o = end - 60;
  const d = await J(`https://api.kraken.com/0/public/OHLC?pair=${PAIRS[a].kr}&interval=1&since=${o - 1}`);
  const rows = d.result[Object.keys(d.result).find((k) => k !== 'last')];
  const c = rows.find((x) => x[0] === o); if (!c) throw new Error('kraken no candle');
  return { venue: 'kraken', price: +c[4], candleOpen: o, ohlc: [c[1], c[2], c[3], c[4]] };
}
async function bitstamp(a, end) {
  const o = end - 60;
  const d = await J(`https://www.bitstamp.net/api/v2/ohlc/${PAIRS[a].bs}/?step=60&limit=2&start=${o}`);
  const c = d.data.ohlc.find((x) => +x.timestamp === o); if (!c) throw new Error('bitstamp no candle');
  return { venue: 'bitstamp', price: +c.close, candleOpen: o, ohlc: [c.open, c.high, c.low, c.close] };
}
const median = (a) => { const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

async function settle(asset, endTs) {
  endTs = Math.floor(endTs / 60) * 60;   // the minute that contains the expiry second: use the candle that ended at or before it
  const rs = await Promise.allSettled([coinbase(asset, endTs), kraken(asset, endTs), bitstamp(asset, endTs)]);
  const ok = rs.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  const errors = rs.filter((r) => r.status === 'rejected').map((r) => String(r.reason.message || r.reason));
  if (ok.length < 2) return { ok: false, reason: 'fewer than 2 venues answered', sources: ok, errors };
  const med = median(ok.map((x) => x.price));
  const spread = (Math.max(...ok.map((x) => x.price)) - Math.min(...ok.map((x) => x.price))) / med;
  if (spread > 0.005) return { ok: false, reason: 'venue spread ' + (spread * 100).toFixed(3) + '% above 0.5%', sources: ok, errors, median: med, spread };
  return { ok: true, median: med, spread, sources: ok, errors };
}

// spot + hourly vol from last 7 days of Coinbase hourly candles
async function spotAndVol(asset) {
  const t = await J(`https://api.exchange.coinbase.com/products/${PAIRS[asset].cb}/ticker`);
  const c = await J(`https://api.exchange.coinbase.com/products/${PAIRS[asset].cb}/candles?granularity=3600`);
  const closes = c.sort((x, y) => x[0] - y[0]).map((x) => x[4]);
  const r = []; for (let i = 1; i < closes.length; i++) r.push(Math.log(closes[i] / closes[i - 1]));
  // robust sigma: 1.4826 * MAD. The lab backtest (35k windows) shows the plain standard deviation is inflated by fat tails
  // and opens markets too close to 50%; the MAD estimator has the lower Brier score.
  const med = (a) => { const q = [...a].sort((x, y) => x - y); return q[q.length >> 1]; };
  const m = med(r), sd = 1.4826 * med(r.map((v) => Math.abs(v - m)));
  return { spot: +t.price, hourlyVol: sd, samples: r.length };
}
module.exports = { settle, spotAndVol, PAIRS };
