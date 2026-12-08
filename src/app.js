import "./buffer-shim.js";
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createTransferInstruction } from "@solana/spl-token";
import { PmAmmClient } from "@pm-amm/sdk";
import bs58 from "bs58";
import gas from "./gas.json";
import { SystemProgram, Transaction, VersionedTransaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { marketState, quoteSwap, minOutput } from "./pm.js";
import { putWeights, idealPut, stripPayoff, impliedDensity } from "./hedge.js";

const RPC = "https://api.devnet.solana.com";
const PROGRAM = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const FAUCET = "https://pm-amm-devnet.vercel.app/api/faucet";
const KEY = "floor-burner";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const RPCS = [RPC, "https://solana-devnet.api.onfinality.io/public", "https://solana-devnet.gateway.tatum.io"];
let rpcStart = Math.floor(Math.random() * RPCS.length);
// Public devnet RPCs rate-limit browsers (and the 429 has no CORS headers). Fail over across endpoints and retry.
async function failFetch(_url, init) {
  let last;
  for (let round = 0; round < 3; round++) {
    for (let i = 0; i < RPCS.length; i++) {
      const u = RPCS[(rpcStart + i) % RPCS.length];
      try {
        const r = await fetch(u, init);
        if (r.status === 429 || r.status >= 500) { last = new Error("rpc " + r.status); continue; }
        rpcStart = (rpcStart + i) % RPCS.length; return r;
      } catch (e) { last = e; }
    }
    await new Promise((r) => setTimeout(r, 600 * (round + 1)));
  }
  throw last;
}
const conn = new Connection(RPC, { commitment: "confirmed", fetch: failFetch });
const fmt = (n, d = 2) => (Number.isFinite(+n) ? Number(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d }) : "–");

function burner() {
  const s = localStorage.getItem(KEY);
  if (s) try { return Keypair.fromSecretKey(bs58.decode(s)); } catch {}
  const k = Keypair.generate(); localStorage.setItem(KEY, bs58.encode(k.secretKey)); return k;
}
const EXTKEY = "floor-ext", EXTNAME = "floor-ext-name";
const EXT = (() => { try { const k = localStorage.getItem(EXTKEY); return k ? new PublicKey(k) : null; } catch { return null; } })();
const stdFound = [];
try {
  const api = { register: (...w) => { stdFound.push(...w); return () => {}; } };
  window.addEventListener("wallet-standard:register-wallet", (e) => { try { e.detail(api); } catch {} });
  window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
} catch {}
const solWallets = () => stdFound.filter((w) => w.features && w.features["standard:connect"] && w.features["solana:signTransaction"] && (w.chains || []).some((c) => String(c).startsWith("solana:")) && /^(phantom|solflare|backpack)/i.test(String(w.name)));
const kp = EXT ? { publicKey: EXT } : burner();
async function extAccount() {
  const name = localStorage.getItem(EXTNAME);
  let w = null;
  for (let i = 0; i < 20 && !w; i++) { w = solWallets().find((x) => x.name === name); if (!w) await new Promise((r) => setTimeout(r, 150)); }
  if (!w) throw new Error("wallet not found. Open your wallet extension and reload");
  const accs = w.accounts && w.accounts.length ? w.accounts : (await w.features["standard:connect"].connect({ silent: true })).accounts;
  const a = (accs || []).find((x) => x.address === EXT.toBase58());
  if (!a) throw new Error("wallet is on a different account. Switch it back or use the built-in wallet");
  return { w, a };
}
async function extSign(t) {
  const { w, a } = await extAccount();
  const legacy = !!t.serializeMessage;
  const bytes = legacy ? t.serialize({ requireAllSignatures: false, verifySignatures: false }) : t.serialize();
  const out = await w.features["solana:signTransaction"].signTransaction({ account: a, transaction: bytes, chain: "solana:devnet" });
  const sb = out[0].signedTransaction;
  return legacy ? Transaction.from(sb) : VersionedTransaction.deserialize(sb);
}
const wallet = EXT ? {
  publicKey: EXT,
  signTransaction: extSign,
  signAllTransactions: async (ts) => { const r = []; for (const t of ts) r.push(await extSign(t)); return r; },
} : {
  publicKey: kp.publicKey, payer: kp,
  signTransaction: async (t) => { t.partialSign ? t.partialSign(kp) : t.sign([kp]); return t; },
  signAllTransactions: async (ts) => ts.map((t) => { t.partialSign ? t.partialSign(kp) : t.sign([kp]); return t; }),
};
const client = PmAmmClient.fromProvider(new AnchorProvider(conn, wallet, { commitment: "confirmed" }), PROGRAM, USDC);
const ata = getAssociatedTokenAddressSync(USDC, kp.publicKey);


const S = { asset: null, groups: [], live: [], cur: null, mk: [], usd: 500, fi: -1, legs: [], busy: false, log: [], prices: {}, lastTx: [], bal: { sol: 0, usdc: 0 }, note: "" };
const ok = (n) => Number.isFinite(n);
const money = (n, d = 2) => (ok(n) ? "$" + fmt(n, d) : "–");
const px = (a, v) => (ok(v) ? "$" + fmt(v, v >= 1000 ? 0 : 2) : "–");
const hashGet = () => Object.fromEntries(new URLSearchParams(location.hash.slice(1)));
const hashSet = () => history.replaceState(null, "", "#" + new URLSearchParams({ asset: S.asset, usd: S.usd, f: S.fi }).toString());

async function balances() {
  const [l, u] = await Promise.all([conn.getBalance(kp.publicKey).catch(() => 0), conn.getTokenAccountBalance(ata).then((b) => Number(b.value.uiAmount || 0)).catch(() => 0)]);
  S.bal = { sol: l / LAMPORTS_PER_SOL, usdc: u };
  return S.bal;
}
async function ensureGas() { try { const l = await conn.getBalance(kp.publicKey); if (l < 0.01 * LAMPORTS_PER_SOL) await gasUp(); } catch {} }
async function gasUp() {
  const tank = Keypair.fromSecretKey(Uint8Array.from(gas));
  await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: tank.publicKey, toPubkey: kp.publicKey, lamports: 30_000_000 })), [tank]);
}
async function fund() {
  try {
    const r = await fetch(FAUCET, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: kp.publicKey.toBase58(), role: "player" }) });
    const b = await r.json();
    if (!r.ok) return (await tankFund()) ? null : (b.error || "faucet " + r.status);
    await conn.confirmTransaction(b.signature, "confirmed"); return null;
  } catch (e) { return (await tankFund()) ? null : "faucet unreachable"; }
}
async function tankFund() {
  try {
    const tank = Keypair.fromSecretKey(Uint8Array.from(gas));
    const src = getAssociatedTokenAddressSync(USDC, tank.publicKey);
    const bal = Number((await conn.getTokenAccountBalance(src)).value.uiAmount || 0);
    const mine = (await conn.getTokenAccountBalance(ata).then((x) => Number(x.value.uiAmount || 0)).catch(() => 0));
    if (bal < 30 || mine >= 5) return false;
    const t = new Transaction().add(createAssociatedTokenAccountIdempotentInstruction(tank.publicKey, ata, kp.publicKey, USDC), createTransferInstruction(src, ata, tank.publicKey, 20_000_000));
    await sendAndConfirmTransaction(conn, t, [tank]);
    return true;
  } catch { return false; }
}
const say = (m) => { S.log.unshift(m); const el = $("#log"); if (el) el.innerHTML = S.log.slice(0, 6).map((x) => `<div>${x}</div>`).join(""); };
function receiptHtml(r) {
  return `<div class="rcpt"><div class="rh"><span class="ck">✓</span><div><b>Your floor is live</b><div class="mut">${esc(r.asset)} · ${money(r.usd, 0)} protected · paid ${money(r.cost)}</div></div></div>`
    + `<table><tr><th>Floor level</th><th>Tokens</th><th>Proof</th></tr>${r.legs.map((l) => `<tr><td>${esc(r.asset)} ≤ ${px(r.asset, l.strike)}</td><td>${fmt(l.tokens, 2)}</td><td>${tx(l.sig)}</td></tr>`).join("")}</table>`
    + `<div class="mut" style="margin-top:8px">If ${esc(r.asset)} ends below your floor at expiry, come back and claim. Each row is a real transaction on Solana devnet.</div></div>`;
}
const tx = (s) => `<a href="https://explorer.solana.com/tx/${s}?cluster=devnet" target="_blank" rel="noopener">view transaction</a>`;

async function livePrice(a) {
  try { const r = await fetch(`https://api.coinbase.com/v2/prices/${a}-USD/spot`); const j = await r.json(); const v = parseFloat(j.data.amount); if (ok(v)) return v; } catch {}
  return null;
}

function track() {
  const past = (S.groups || []).filter((g) => g.every((m) => m.status === "resolved" && m.resolution)).slice(0, 6);
  if (!past.length) return "";
  const rows = past.map((g) => {
    const a = g[0].ladder.asset, n = g.length, paid = g.filter((m) => m.resolution.side === "no").length;
    const d = new Date(g[0].ladder.expiry * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
    return `<tr><td>${a}</td><td>${d}</td><td>${paid ? `${paid} of ${n} floors paid out (price fell)` : `Ended above all ${n} floors (nothing paid, you only lose the premium)`}</td></tr>`;
  }).join("");
  return `<div class="card" style="margin-top:16px"><b>Track record</b><p class="mut">Every past ladder, settled from real prices. Floors that end above the price are the premium you pay for protection.</p><table><tr><th>Asset</th><th>Expired</th><th>Result</th></tr>${rows}</table></div>`;
}
async function load() {
  const data = await (await fetch("data/markets.json?" + Date.now())).json();
  const now = Date.now() / 1000;
  const groups = {};
  for (const m of data.markets.filter((m) => m.ladder)) (groups[m.ladder.asset + ":" + m.ladder.expiry] ||= []).push(m);
  S.groups = Object.values(groups).filter((g) => g.length >= 4).sort((a, b) => b[0].ladder.expiry - a[0].ladder.expiry);
  S.live = S.groups.filter((g) => g[0].ladder.expiry > now + 900 && g.every((m) => m.status === "open"));
  // newest ladder per asset
  const seen = new Set(); S.live = S.live.filter((g) => !seen.has(g[0].ladder.asset) && seen.add(g[0].ladder.asset));
  await Promise.all(S.live.map(async (g) => { const a = g[0].ladder.asset; S.prices[a] = (await livePrice(a)) || g.find((m) => m.creation)?.creation.spot; }));
  return S.live.length > 0;
}

async function loadMarkets() {
  const g = S.cur.slice().sort((a, b) => a.strike - b.strike);
  const accts = await client.accounts.market.fetchMultiple(g.map((m) => new PublicKey(m.pda)));
  S.mk = g.map((m, i) => ({ ...m, acct: accts[i], st: accts[i] ? marketState(accts[i]) : null })).filter((m) => m.acct);
  S.asset = S.cur[0].ladder.asset;
  S.spot = S.prices[S.asset];
}

function floorChoices() {
  // strikes at or below 0.5% under spot that still have another strike below them
  return S.mk.map((m, i) => i).filter((i) => i >= 1 && S.mk[i].strike <= S.spot * 0.995);
}

function legsFor(usd, F) {
  const strikes = S.mk.map((m) => m.strike);
  const w = putWeights(strikes, F);
  const N = usd / S.spot;
  const legs = [];
  for (const x of w) {
    const m = S.mk.find((q) => q.strike === x.strike);
    const tokens = x.weight * N;
    const want = Math.round(tokens * 1e6);
    if (want < 1000) continue;
    let lo = 0, hi = want * 4 + 5000, good = true;
    try { if (quoteSwap(m.acct, "usdcToNo", hi).out < want) good = false; } catch { good = false; }
    if (!good) return null;
    for (let i = 0; i < 40; i++) { const mid = Math.floor((lo + hi) / 2); (quoteSwap(m.acct, "usdcToNo", mid).out >= want ? (hi = mid) : (lo = mid)); }
    legs.push({ strike: x.strike, tokens, m, usdc: hi, price: hi / want, p: m.st.price });
  }
  return legs.length ? legs : null;
}

function quote() {
  const ch = floorChoices();
  if (!ch.length) { S.legs = []; return; }
  if (!ch.includes(S.fi)) S.fi = ch[Math.min(ch.length - 1, Math.max(0, ch.length - 3))];
  S.F = S.mk[S.fi].strike;
  S.note = "";
  let usd = S.usd, legs = legsFor(usd, S.F);
  for (let i = 0; !legs && i < 40; i++) { usd = Math.floor(usd * 0.8); if (usd < 5) break; legs = legsFor(usd, S.F); }
  if (legs && usd < S.usd) S.note = `These markets are thin right now, so the biggest floor available is about ${money(usd, 0)}. Showing that size.`;
  S.eff = legs ? usd : 0;
  S.legs = legs || [];
  S.cost = S.legs.reduce((a, l) => a + l.usdc / 1e6, 0);
  S.max = S.legs.reduce((a, l) => a + l.tokens, 0);
}

function chart() {
  const W = 600, H = 280, P = 40;
  const lo = S.mk[0].strike * 0.98, hi = Math.max(S.mk[S.mk.length - 1].strike, S.spot) * 1.01;
  const N = S.eff / S.spot;
  const ymax = Math.max(idealPut(lo, S.F, N), S.max) * 1.1 || 1;
  const x = (v) => P + ((v - lo) / (hi - lo)) * (W - P - 10), y = (v) => H - P - (v / ymax) * (H - P - 16);
  const legs = S.legs.map((l) => ({ strike: l.strike, tokens: l.tokens }));
  let a = "", b = "";
  for (let s = lo; s <= hi; s += (hi - lo) / 240) {
    a += (a ? "L" : "M") + x(s).toFixed(1) + " " + y(idealPut(s, S.F, N)).toFixed(1);
    b += (b ? "L" : "M") + x(s).toFixed(1) + " " + y(stripPayoff(legs, s)).toFixed(1);
  }
  const ticks = [[lo, "start"], [(lo + hi) / 2, "middle"], [hi, "end"]].map(([v, an]) => `<text x="${x(v)}" y="${H - 14}" text-anchor="${an}">${px(S.asset, v)}</text>`).join("");
  const yt = [0, 0.5, 1].map((f) => `<text x="${P - 6}" y="${y(ymax * 0.9 * f) + 4}" text-anchor="end">${money(ymax * 0.9 * f, 0)}</text><line x1="${P}" x2="${W - 10}" y1="${y(ymax * 0.9 * f)}" y2="${y(ymax * 0.9 * f)}" stroke="#1d2433"/>`).join("");
  return `<svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Payout if ${S.asset} ends at each price">${yt}
  <rect x="${P}" y="12" width="${Math.max(x(S.F) - P, 0)}" height="${H - P - 12}" fill="#7cf0c4" opacity=".05"/>
  <line x1="${x(S.spot)}" x2="${x(S.spot)}" y1="14" y2="${H - P}" stroke="#8b94a8" stroke-dasharray="3 4"/><text x="${x(S.spot) - 5}" y="26" text-anchor="end">now ${px(S.asset, S.spot)}</text>
  <line x1="${x(S.F)}" x2="${x(S.F)}" y1="14" y2="${H - P}" stroke="#7cf0c4" stroke-dasharray="2 3" opacity=".6"/><text x="${x(S.F) - 5}" y="40" text-anchor="end" fill="#7cf0c4">floor ${px(S.asset, S.F)}</text>
  <path d="${a}" fill="none" stroke="#8ea2ff" stroke-width="2" stroke-dasharray="6 4"/><path d="${b}" fill="none" stroke="#7cf0c4" stroke-width="3" stroke-linejoin="round"/>${ticks}
  <text x="${(P + W) / 2}" y="${H - 1}" text-anchor="middle" class="ax">price at expiry</text></svg>
  <div class="legend"><span><i style="background:#7cf0c4"></i>what Floor pays you</span><span><i style="background:#8ea2ff"></i>a perfect put option (for comparison)</span></div>`;
}

function density() {
  const ds = impliedDensity(S.mk.map((m) => m.strike), S.mk.map((m) => m.st.price));
  const mx = Math.max(...ds.map((d) => d.mass), 0.01);
  return ds.map((d) => { const here = S.spot >= d.lo && S.spot < d.hi; return `<div class="bar${here ? " here" : ""}"><span>${px(S.asset, d.lo)} to ${px(S.asset, d.hi)}</span><div class="tr"><b style="width:${(d.mass / mx) * 100}%"></b></div><em>${fmt(d.mass * 100, 0)}%</em></div>`; }).join("");
}

function expiryText() {
  const t = S.cur[0].ladder.expiry * 1000 - Date.now();
  const h = Math.floor(t / 3.6e6), m = Math.floor((t % 3.6e6) / 6e4);
  return `${h}h ${m}m left · settles ${new Date(S.cur[0].ladder.expiry * 1000).toUTCString().slice(5, 22)} UTC`;
}

function example() {
  const N = S.eff / S.spot, T = Math.min(S.F * 0.97, S.spot * 0.93);
  const loss = N * (S.spot - T), back = stripPayoff(S.legs.map((l) => ({ strike: l.strike, tokens: l.tokens })), T);
  return `If ${S.asset} ends above <b>${px(S.asset, S.F)}</b>, the ${money(S.cost)} is the whole cost. If it falls to ${px(S.asset, T)}, your holding loses about ${money(loss, 0)} and Floor pays you back ${money(back, 0)}.`;
}
function render() {
  const ch = floorChoices();
  const pct = (F) => ((1 - F / S.spot) * 100);
  const assets = S.live.map((g) => { const a = g[0].ladder.asset; return `<button class="asset${a === S.asset ? " on" : ""}" data-a="${a}"><b>${a}</b><span>${px(a, S.prices[a])}</span></button>`; }).join("");
  const usds = [100, 250, 500, 1000, 2500].map((u) => `<button class="chip${u === S.usd ? " on" : ""}" data-u="${u}">${money(u, 0)}</button>`).join("");
  const floors = ch.map((i) => `<button class="chip${i === S.fi ? " on" : ""}" data-f="${i}"><b>${px(S.asset, S.mk[i].strike)}</b><small>−${fmt(pct(S.mk[i].strike), 1)}% · ${fmt((1 - S.mk[i].st.price) * 100, 0)}% odds</small></button>`).join("");
  const good = S.legs.length > 0;
  const prem = good ? (S.cost / S.eff) * 100 : NaN;
  const reach = good ? S.max : NaN;
  const hasFunds = S.bal.usdc >= S.cost;
  { const na = $("#nAssets"), hq = $("#holdQ"); if (na) na.textContent = String(S.live.length); if (hq) { const L = S.live.map((g) => g[0].ladder.asset); hq.textContent = "Hold " + (L.length > 1 ? L.slice(0, -1).join(", ") + " or " + L[L.length - 1] : L.join("")) + "?"; } }
  $("#app").innerHTML = `
  <div class="shell">
   <div class="card build">
    <div class="step"><span>1</span> Pick an asset</div><div class="assets">${assets}</div>
    <div class="step"><span>2</span> How much do you want to protect?</div>
    <div class="chips">${usds}<label class="custom">$<input id="usd" type="number" min="10" max="100000" value="${S.usd}" inputmode="numeric" aria-label="Amount in dollars"></label></div>
    <div class="hold"><label for="hold">Or: I hold</label><input id="hold" type="number" min="0" step="any" inputmode="decimal" placeholder="amount" value="${S.hold || ""}" aria-label="How many ${S.asset} you hold"><span class="mut">${S.asset}${S.hold > 0 ? " ≈ " + money(S.hold * S.spot, 0) + ", protecting all of it" : ""}</span>${S.asset === "SOL" && window.solana && window.solana.isPhantom ? '<button id="phan" class="ghost" style="width:auto;margin:0">Read my Phantom balance</button>' : ""}</div><div id="holdmsg" class="mut"></div>
    <div class="step"><span>3</span> Protect me if the price ends below…</div>
    <div class="chips">${floors || '<span class="mut">No floor available for this ladder right now.</span>'}</div>
    ${S.note ? `<p class="warn">${S.note}</p>` : ""}
    ${good ? `<div class="quote"><div><div class="mut">You pay</div><div class="big">${money(S.cost)}</div><div class="mut">${fmt(prem, 1)}% of ${money(S.eff, 0)}</div></div>
      <div><div class="mut">Floor pays up to</div><div class="big g">${money(reach)}</div><div class="mut">if ${S.asset} ends at ${px(S.asset, S.mk[0].strike)} or lower</div></div></div>
      <p class="plain">${example()}</p><div class="scn"><label for="scn">Try a scenario: where does ${S.asset} end?</label><input id="scn" type="range" min="70" max="105" step="0.5" value="100" aria-label="Price at expiry as a percent of today"><div id="scnout" class="mut"></div></div>` : `<div class="empty">Cannot price this floor right now. Try a smaller amount or another floor.</div>`}
    <button id="buy" class="cta" ${S.busy || !good ? "disabled" : ""}>${S.busy ? "Buying…" : good ? "Protect " + money(S.eff, 0) + " of " + S.asset + " for " + money(S.cost) : "Not available"}</button>
    <button id="share" class="ghost" type="button">Share this floor</button>
    <div class="prog" id="prog"></div>
    <div class="wal">${walPanel()}</div>
    <div id="log" class="mut" role="status" aria-live="polite"></div>${S.rcpt ? receiptHtml(S.rcpt) : ""}
   </div>
   <div class="rcol"><div class="card viz"><div class="row"><b>Your payout at expiry</b><span class="pill">${expiryText()}</span></div>${good ? chart() : ""}</div>
   <div class="card"><b>What the crowd expects</b><p class="mut">Chance ${S.asset} lands in each band at expiry, read from the live prices of the ${S.mk.length} markets.</p>${density()}</div></div>
  </div>
  <div class="card" style="margin-top:16px"><b>What this floor is made of</b><p class="mut">Preview of the six markets one tap will buy. Each row is a real prediction market on Solana. You hold the NO side: it pays $1 per token if the price ends at or below that level.</p>
    <table><tr><th>Market</th><th>You get</th><th>You pay</th></tr>${S.legs.map((l) => `<tr><td><a href="https://explorer.solana.com/address/${l.m.pda}?cluster=devnet" target="_blank" rel="noopener">${S.asset} ≤ ${px(S.asset, l.strike)}</a></td><td>${fmt(l.tokens, 2)} tokens</td><td>${money(l.usdc / 1e6)}</td></tr>`).join("")}</table></div>
  <div class="card" style="margin-top:16px"><b>Your floors</b><div id="pos" class="mut">Loading…</div></div>${track()}`;
  document.querySelectorAll("[data-a]").forEach((b) => b.onclick = async () => { S.cur = S.live.find((g) => g[0].ladder.asset === b.dataset.a); S.fi = -1; S.hold = ""; await loadMarkets(); quote(); hashSet(); render(); });
  document.querySelectorAll("[data-u]").forEach((b) => b.onclick = () => { S.hold = ""; S.usd = +b.dataset.u; quote(); hashSet(); render(); });
  document.querySelectorAll("[data-f]").forEach((b) => b.onclick = () => { S.fi = +b.dataset.f; quote(); hashSet(); render(); });
  const setHold = (v) => { S.hold = v; S.usd = Math.max(10, Math.min(100000, Math.round(v * S.spot))); quote(); hashSet(); render(); };
  $("#hold").onchange = (e) => { const v = +e.target.value; if (!(v > 0)) { S.hold = ""; render(); return; } setHold(v); };
  const ph = $("#phan"); if (ph) ph.onclick = async () => { const m = $("#holdmsg"); try { const r = await window.solana.connect(); const c = new Connection("https://api.mainnet-beta.solana.com"); const lam = await c.getBalance(r.publicKey); const v = Math.floor((lam / 1e9) * 100) / 100; if (v > 0) setHold(v); else m.textContent = "That wallet holds no SOL on mainnet."; } catch (e) { m.textContent = "Could not read the wallet (read-only, nothing is signed): " + String(e.message || e).slice(0, 80); } };
  $("#usd").onchange = (e) => { S.hold = ""; const v = Math.max(10, Math.min(100000, Math.round(+e.target.value) || 500)); S.usd = v; quote(); hashSet(); render(); };
  $("#buy").onclick = buy;
  $("#share").onclick = async () => {
    const u = location.href, t = `Floor: protect ${money(S.eff, 0)} of ${S.asset} for ${money(S.cost)}. Real prediction markets on Solana.`;
    try { if (navigator.share) { await navigator.share({ title: "Floor", text: t, url: u }); return; } await navigator.clipboard.writeText(t + " " + u); $("#share").textContent = "Link copied"; setTimeout(() => { const b = $("#share"); if (b) b.textContent = "Share this floor"; }, 1800); } catch {}
  };
  S.log.length && say(S.log.shift());
  document.body.dataset.theme = S.asset;
  const sc = $("#scn"); if (sc) { const N = S.eff / S.spot; const upd = () => { const p = +sc.value / 100, T = S.spot * p, d = (p - 1) * 100; const hold = N * (T - S.spot), pay = stripPayoff(S.legs.map((l) => ({ strike: l.strike, tokens: l.tokens })), T), net = hold + pay; const sg = (v) => (v < 0 ? "-" : "+") + money(Math.abs(v), 0); $("#scnout").innerHTML = "If " + S.asset + " ends at <b>" + px(S.asset, T) + "</b> (" + (d >= 0 ? "+" : "-") + fmt(Math.abs(d), 1) + "%): your holding " + sg(hold) + ", Floor pays <b>" + sg(pay) + "</b>, net <b>" + sg(net) + "</b>."; }; sc.oninput = upd; upd(); }
  countUp();
  positions();
}
// Numbers in the quote tick up from the last value shown, so a change in size or floor is easy to notice.
const lastBig = {};
function countUp() {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  document.querySelectorAll(".big").forEach((el, i) => {
    const to = parseFloat(el.textContent.replace(/[^0-9.\-]/g, "")); if (!Number.isFinite(to)) return;
    const from = Number.isFinite(lastBig[i]) ? lastBig[i] : 0; lastBig[i] = to; if (from === to) return;
    const t0 = performance.now(), d = 450;
    const step = (t) => { const k = Math.min(1, (t - t0) / d), e = 1 - Math.pow(1 - k, 3), v = from + (to - from) * e; el.textContent = "$" + fmt(v, 2); if (k < 1) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  });
}

let paid = 0;
const paidBar = () => paid > 0 ? `<div class="psum"><div><span class="mut">Paid out to your wallet</span><b class="g">${money(paid)}</b></div></div>` : "";
async function positions() {
  const ms = S.groups.slice(0, 4).flat();
  const accts = await client.accounts.market.fetchMultiple(ms.map((m) => new PublicKey(m.pda))).catch(() => []);
  const atas = ms.map((m) => getAssociatedTokenAddressSync(client.noMint(new PublicKey(m.pda)), kp.publicKey));
  const infos = await conn.getMultipleAccountsInfo(atas).catch(() => []);
  const rows = [];
  ms.forEach((m, i) => {
    const d = infos[i] && infos[i].data; if (!d || !accts[i]) return;
    const b = Number(new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(64, true)) / 1e6;
    if (b > 0) rows.push({ m, b, st: marketState(accts[i]) });
  });
  const el = $("#pos"); if (!el) return;
  if (!rows.length) { el.innerHTML = paid > 0 ? paidBar() + "Every winning floor is claimed. Tap the big button above to open a new one." : "No floors in this browser yet. Pick one above and tap the big button. About 20 seconds, and your open floors show up here."; return; }
  const won = rows.filter((r) => r.st.resolved && r.st.winner === "no"), open = rows.filter((r) => !r.st.resolved);
  const wonSum = won.reduce((a, r) => a + r.b, 0), maxSum = open.reduce((a, r) => a + r.b, 0);
  const summary = `<div class="psum"><div><span class="mut">Open floors</span><b>${open.length}</b></div><div><span class="mut">Pays up to</span><b class="g">${money(maxSum)}</b></div><div><span class="mut">Ready to claim</span><b>${money(wonSum)}</b></div>${won.length > 1 ? '<button id="claimall" class="ghost" style="width:auto;margin:0">Claim all</button>' : ""}</div>`;
  el.innerHTML = paidBar() + summary + `<table><tr><th>Market</th><th>Tokens</th><th>Status</th><th></th></tr>${rows.map((r, i) => `<tr><td>${esc(r.m.asset)} ≤ ${px(r.m.asset, r.m.strike)}</td><td>${fmt(r.b, 2)}</td><td>${r.st.resolved ? (r.st.winner === "no" ? "Won " + money(r.b) : "Ended above, expired") : r.st.expired ? "Settling…" : "Open"}</td><td>${r.st.resolved && r.st.winner === "no" ? `<button data-c="${i}" class="ghost" style="width:auto;margin:0;padding:8px 18px">Claim</button>` : ""}</td></tr>`).join("")}</table>`;
  const ca = $("#claimall"); if (ca) ca.onclick = async () => { ca.disabled = true; await ensureGas(); for (const r of won) { try { const sg = await client.send.claimWinnings(new PublicKey(r.m.pda)); paid += r.b; say("Claimed " + money(r.b) + ". " + tx(sg)); } catch (e) { say("Claim failed: " + esc(e.message.slice(0, 120))); } } positions(); };
  document.querySelectorAll("[data-c]").forEach((b) => b.onclick = async () => { b.disabled = true; try { await ensureGas(); const s = await client.send.claimWinnings(new PublicKey(rows[+b.dataset.c].m.pda)); paid += rows[+b.dataset.c].b; positions(); say("Claimed. " + tx(s)); } catch (e) { say("Claim failed: " + esc(e.message.slice(0, 120))); b.disabled = false; } });
}


const shortA = (k) => k.toBase58().slice(0, 4) + "…" + k.toBase58().slice(-4);
function walPanel() {
  const bal = `<span class="mut">${shortA(kp.publicKey)} · ${fmt(S.bal.usdc, 0)} test USDC · ${fmt(S.bal.sol, 2)} devnet SOL</span>`;
  if (EXT) return `<b>Your wallet: ${esc(localStorage.getItem(EXTNAME) || "connected")}</b> ${bal}<div class="mut">Every buy and claim asks your wallet to approve. Keep it on devnet. If it is short on devnet SOL or test USDC, Floor sends a small amount first.</div><button id="usebuiltin" class="ghost" type="button" style="width:auto;margin:6px 0 0">Switch back to the built-in test wallet</button>`;
  const ws = solWallets();
  const btns = ws.length ? ws.map((w, i) => `<button class="ghost extc" data-w="${i}" type="button" style="width:auto;margin:6px 6px 0 0">Connect ${esc(w.name)}</button>`).join("") : `<div class="mut">No Solana wallet detected in this browser. Install Phantom, Solflare or Backpack to use Option 2.</div>`;
  return `<div><b>Option 1, active: built-in test wallet.</b> One tap, nothing to install. ${(S.bal.usdc >= 1 ? "" : "First time here? ")}Floor makes a throwaway wallet in this browser and tops it up with free test money. ${bal}</div><div style="margin-top:8px"><b>Option 2: use your own wallet.</b> <span class="mut">Phantom, Solflare or Backpack, set to devnet. You approve every transaction. In Phantom: Settings, Developer Settings, turn on Testnet Mode, then pick Solana Devnet. Floor sends 0.03 devnet SOL and 20 test USDC if you have none.</span><div id="extmsg" class="mut"></div>${btns}</div>`;
}
document.addEventListener("click", async (e) => {
  const t = e.target.closest && e.target.closest(".extc,#usebuiltin"); if (!t) return;
  if (t.id === "usebuiltin") { localStorage.removeItem(EXTKEY); localStorage.removeItem(EXTNAME); location.reload(); return; }
  const m = $("#extmsg"); const w = solWallets()[+t.dataset.w];
  try {
    if (m) m.textContent = "Waiting for your wallet to approve the connection…";
    const r = await Promise.race([w.features["standard:connect"].connect(), new Promise((_, rj) => setTimeout(() => rj(new Error("no answer from the wallet. Open it and try again")), 45000))]);
    const a = (r.accounts || []).find((x) => (x.chains || []).some((c) => String(c).startsWith("solana:")) || true);
    if (!a) throw new Error("no account returned");
    localStorage.setItem(EXTKEY, new PublicKey(a.address).toBase58()); localStorage.setItem(EXTNAME, w.name); location.reload();
  } catch (err) { if (m) m.textContent = "Could not connect: " + String(err.message || err).slice(0, 100) + ". You can keep using the built-in wallet."; }
});
function extError(e) {
  const m = String((e && e.message) || e);
  if (/blockhash|simulation failed/i.test(m)) return "Your wallet checked this transaction on the wrong network. Floor runs on Solana devnet. In Phantom: Settings, Developer Settings, turn on Testnet Mode and pick Solana Devnet (other wallets: switch the network to devnet). Then try again, or switch back to the built-in test wallet.";
  if (/reject|denied|declin|cancel|user/i.test(m)) return "You declined the request in your wallet. Nothing was spent.";
  if (/insufficient|debit|AccountNotFound|0x1\b|fee/i.test(m)) return "Your wallet could not pay. It needs devnet SOL for fees and test USDC. Set the wallet to devnet, or switch back to the built-in test wallet.";
  return "Your wallet could not complete this (" + esc(m.slice(0, 100)) + "). Check the wallet is set to devnet, or switch back to the built-in test wallet.";
}
async function buy() {
  S.busy = true; render(); await balances();
  const prog = (i, n) => { const el = $("#prog"); if (el) el.innerHTML = `<div class="pb"><b style="width:${(i / n) * 100}%"></b></div><div class="mut">Step ${Math.min(i + 1, n)} of ${n}</div>`; };
  try {
    if (S.bal.usdc < S.cost + 1) { say("Getting free test money…"); const e = await fund(); if (e) say("Test-money faucet said: " + esc(e)); await balances(); }
    if (S.bal.sol < 0.02) { say("Adding devnet gas for fees…"); try { await gasUp(); } catch (e) { say("Gas tank empty or busy. Try again in a minute."); } await balances(); }
    if (S.bal.usdc < S.cost) say(S.bal.usdc < 1 ? "Could not reach the test-money faucet right now. Nothing was spent. Try again in a minute." : "Not enough test money for this size. Pick a smaller amount.");
    else {
      let n = S.legs.length, i = 0; prog(0, n); const got = [];
      for (const l of S.legs) {
        const m = await client.accounts.market.fetch(new PublicKey(l.m.pda));
        const q = quoteSwap(m, "usdcToNo", l.usdc);
        const s = await client.send.swap(new PublicKey(l.m.pda), "usdcToNo", l.usdc, minOutput(q, 150));
        say(`Bought ${fmt(q.out / 1e6, 2)} tokens at ${px(S.asset, l.strike)}. ${tx(s)}`); prog(++i, n); got.push({ strike: l.strike, tokens: q.out / 1e6, sig: s });
      }
      S.rcpt = { asset: S.asset, usd: S.eff, cost: S.cost, legs: got };
      S.log = []; { const el = $("#log"); if (el) el.innerHTML = ""; }
    }
  } catch (e) { say(EXT ? extError(e) : "Something failed: " + esc(e.message.slice(0, 140)) + ". Nothing is lost, try again."); }
  S.busy = false; await balances(); await loadMarkets(); quote(); render();
}

(async () => {
  try {
    if (!(await load())) { $("#app").innerHTML = '<div class="card empty">No floors are open right now. A new set opens every day. Check back in a few minutes.</div>'; return; }
    const h = hashGet();
    S.cur = S.live.find((g) => g[0].ladder.asset === h.asset) || S.live[0];
    if (+h.usd > 0) S.usd = +h.usd; if (h.f != null && h.f !== "") S.fi = +h.f;
    await loadMarkets(); await balances(); quote(); render();
    if (location.hash.includes("autobuy")) setTimeout(() => $("#buy").click(), 500);
  } catch (e) { $("#app").innerHTML = '<div class="card empty">Could not reach Solana devnet right now (' + esc(e.message.slice(0, 80)) + '). Reload in a moment.</div>'; }
})();
