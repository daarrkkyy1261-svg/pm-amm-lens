import "./buffer-shim.js";
import { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } from "@solana/web3.js";
import { AnchorProvider } from "@anchor-lang/core";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PmAmmClient } from "@pm-amm/sdk";
import bs58 from "bs58";
import gas from "./gas.json";
import { SystemProgram, Transaction, sendAndConfirmTransaction } from "@solana/web3.js";
import { marketState, quoteSwap, minOutput } from "./pm.js";
import { putWeights, idealPut, stripPayoff, impliedDensity } from "./hedge.js";

const RPC = "https://api.devnet.solana.com";
const PROGRAM = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const FAUCET = "https://pm-amm-devnet.vercel.app/api/faucet";
const KEY = "floor-burner";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const conn = new Connection(RPC, "confirmed");
const fmt = (n, d = 2) => Number(n).toLocaleString("en-US", { minimumFractionDigits: d, maximumFractionDigits: d });

function burner() {
  const s = localStorage.getItem(KEY);
  if (s) try { return Keypair.fromSecretKey(bs58.decode(s)); } catch {}
  const k = Keypair.generate(); localStorage.setItem(KEY, bs58.encode(k.secretKey)); return k;
}
const kp = burner();
const wallet = {
  publicKey: kp.publicKey, payer: kp,
  signTransaction: async (t) => { t.partialSign ? t.partialSign(kp) : t.sign([kp]); return t; },
  signAllTransactions: async (ts) => ts.map((t) => { t.partialSign ? t.partialSign(kp) : t.sign([kp]); return t; }),
};
const client = PmAmmClient.fromProvider(new AnchorProvider(conn, wallet, { commitment: "confirmed" }), PROGRAM, USDC);
const ata = getAssociatedTokenAddressSync(USDC, kp.publicKey);

const S = { asset: null, ladders: {}, mk: [], floorIdx: 0, units: 10, legs: [], busy: false, log: [] };

async function balances() {
  const [l, u] = await Promise.all([conn.getBalance(kp.publicKey), conn.getTokenAccountBalance(ata).then((b) => Number(b.value.uiAmount || 0)).catch(() => 0)]);
  return { sol: l / LAMPORTS_PER_SOL, usdc: u };
}
async function gasUp() {
  // The public faucet no longer hands out SOL, so a devnet-only gas tank (key published in the repo) tops up new burners.
  const tank = Keypair.fromSecretKey(Uint8Array.from(gas));
  await sendAndConfirmTransaction(conn, new Transaction().add(SystemProgram.transfer({ fromPubkey: tank.publicKey, toPubkey: kp.publicKey, lamports: 30_000_000 })), [tank]);
}
async function fund() {
  try {
    const r = await fetch(FAUCET, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ wallet: kp.publicKey.toBase58(), role: "player" }) });
    const b = await r.json();
    if (!r.ok) return b.error || "faucet " + r.status;
    await conn.confirmTransaction(b.signature, "confirmed"); return null;
  } catch (e) { return "faucet unreachable"; }
}
const say = (m) => { S.log.unshift(m); $("#log").innerHTML = S.log.slice(0, 8).map((x) => `<div>${x}</div>`).join(""); };

async function load() {
  const data = await (await fetch("data/markets.json?" + Date.now())).json();
  const now = Date.now() / 1000;
  const lad = data.markets.filter((m) => m.ladder);
  const groups = {};
  for (const m of lad) (groups[m.ladder.asset + ":" + m.ladder.expiry] ||= []).push(m);
  S.groups = Object.values(groups).filter((g) => g.length >= 4).sort((a, b) => b[0].ladder.expiry - a[0].ladder.expiry);
  const live = S.groups.filter((g) => g[0].ladder.expiry > now + 600);
  S.live = live;
  if (!live.length) { $("#app").innerHTML = '<div class="card">No ladder is open right now. The keeper opens a new one every day. Check back soon.</div>'; return false; }
  S.cur = S.cur && live.find((g) => g[0].ladder.asset === S.cur[0].ladder.asset) || live[0];
  return true;
}

async function loadMarkets() {
  const g = S.cur.slice().sort((a, b) => a.strike - b.strike);
  const accts = await client.accounts.market.fetchMultiple(g.map((m) => new PublicKey(m.pda)));
  S.mk = g.map((m, i) => ({ ...m, acct: accts[i], st: marketState(accts[i]) }));
  S.spot = S.mk.find((m) => m.creation)?.creation.spot;
  const idx = S.mk.map((m, i) => i).filter((i) => S.mk[i].strike < S.spot);
  if (S.floorIdx <= 0 || S.floorIdx >= S.mk.length) S.floorIdx = idx.length ? idx[idx.length - 1] : 2;
}

function quoteLegs() {
  const strikes = S.mk.map((m) => m.strike);
  const F = S.mk[S.floorIdx].strike;
  const w = putWeights(strikes, F);
  S.F = F;
  S.legs = w.map((x) => {
    const m = S.mk.find((q) => q.strike === x.strike);
    const tokens = x.weight * S.units;
    const want = Math.round(tokens * 1e6);
    let lo = 0, hi = want * 3 + 1000, ok = true;
    try { if (quoteSwap(m.acct, "usdcToNo", hi).out < want) ok = false; } catch { ok = false; }
    if (ok) for (let i = 0; i < 40; i++) { const mid = Math.floor((lo + hi) / 2); (quoteSwap(m.acct, "usdcToNo", mid).out >= want ? (hi = mid) : (lo = mid)); }
    const cost = ok ? hi : NaN;
    return { strike: x.strike, tokens, m, usdc: cost, price: ok ? cost / want : NaN, p: m.st.price };
  });
  S.cost = S.legs.reduce((a, l) => a + l.usdc / 1e6, 0);
  S.max = S.legs.reduce((a, l) => a + l.tokens, 0);
}

function chart() {
  const W = 560, H = 260, P = 34;
  const lo = S.mk[0].strike * 0.96, hi = S.mk[S.mk.length - 1].strike * 1.02;
  const ymax = Math.max(idealPut(lo, S.F, S.units), S.max) * 1.08 || 1;
  const x = (v) => P + ((v - lo) / (hi - lo)) * (W - P - 8), y = (v) => H - P - (v / ymax) * (H - P - 12);
  const legs = S.legs.map((l) => ({ strike: l.strike, tokens: l.tokens }));
  let a = "", b = "";
  for (let s = lo; s <= hi; s += (hi - lo) / 200) {
    a += (a ? "L" : "M") + x(s).toFixed(1) + " " + y(idealPut(s, S.F, S.units)).toFixed(1);
    b += (b ? "L" : "M") + x(s).toFixed(1) + " " + y(stripPayoff(legs, s)).toFixed(1);
  }
  const spot = S.spot ? `<line x1="${x(S.spot)}" x2="${x(S.spot)}" y1="12" y2="${H - P}" stroke="#8b94a8" stroke-dasharray="3 4"/><text x="${x(S.spot) + 4}" y="22">price now</text>` : "";
  return `<svg viewBox="0 0 ${W} ${H}" width="100%"><line x1="${P}" x2="${W - 8}" y1="${H - P}" y2="${H - P}" stroke="#242b3a"/>${spot}
  <path d="${a}" fill="none" stroke="#8ea2ff" stroke-width="2" stroke-dasharray="6 4"/><path d="${b}" fill="none" stroke="#7cf0c4" stroke-width="2.5"/>
  <text x="${P}" y="${H - 10}">${fmt(lo, 2)}</text><text x="${W - 60}" y="${H - 10}">${fmt(hi, 2)}</text><text x="2" y="${y(ymax * 0.93)}">$${fmt(ymax, 0)}</text></svg>
  <div class="legend"><span><i style="background:#8ea2ff"></i>ideal put</span><span><i style="background:#7cf0c4"></i>your Floor (real markets)</span></div>`;
}

function density() {
  const ds = impliedDensity(S.mk.map((m) => m.strike), S.mk.map((m) => m.st.price));
  const mx = Math.max(...ds.map((d) => d.mass), 0.01);
  return ds.map((d) => `<div class="bar"><span>$${fmt(d.lo)}–${fmt(d.hi)}</span><b style="width:${(d.mass / mx) * 100}%"></b><em>${fmt(d.mass * 100, 0)}%</em></div>`).join("");
}

function render(bal) {
  const a = S.mk[0].strike, g = S.cur[0].ladder;
  const exp = new Date(g.expiry * 1000).toUTCString().slice(5, 22) + " UTC";
  const pct = ((1 - S.F / S.spot) * 100);
  const pays = S.legs.length ? S.max : 0;
  $("#app").innerHTML = `
  <div class="grid g2">
   <div class="card">
    <div class="row"><b>Protect</b><select id="units">${[1, 5, 10, 50, 100].map((u) => `<option ${u === S.units ? "selected" : ""}>${u}</option>`).join("")}</select><b>${esc(g.asset)} until ${exp}</b></div>
    <p class="mut" style="margin:14px 0 6px">Floor price: <b style="color:var(--ac)">$${fmt(S.F)}</b> (${fmt(pct, 1)}% below the current $${fmt(S.spot)})</p>
    <input id="floor" type="range" min="1" max="${S.mk.length - 1}" value="${S.floorIdx}" style="width:100%">
    <div class="grid g3" style="margin-top:14px">
      <div><div class="mut">You pay now</div><div class="big">$${fmt(S.cost)}</div></div>
      <div><div class="mut">Most it can pay</div><div class="big">$${fmt(pays)}</div></div>
      <div><div class="mut">Premium</div><div class="big">${fmt((S.cost / (S.units * S.spot)) * 100, 1)}%</div></div>
    </div>
    <p class="mut">If ${esc(g.asset)} ends below the floor you get paid for the drop, in steps between the strikes. Premium is of the value you protect, fee and price impact included.</p>
    <button id="buy" class="cta" ${S.busy ? "disabled" : ""}>${S.busy ? "Working…" : "Buy floor with test funds"}</button>
    <div class="mut" id="wal">Burner wallet ${kp.publicKey.toBase58().slice(0, 4)}…${kp.publicKey.toBase58().slice(-4)} · ${fmt(bal.usdc)} mUSDC · ${fmt(bal.sol, 3)} SOL (devnet, test funds)</div>
    <div id="log" class="mut"></div>
   </div>
   <div class="card"><b>Payout if you hold the Floor</b>${chart()}</div>
  </div>
  <div class="grid g2" style="margin-top:14px">
   <div class="card"><b>What you are buying</b><table><tr><th>Market</th><th>NO tokens</th><th>Cost</th></tr>${S.legs.map((l) => `<tr><td><a href="https://explorer.solana.com/address/${l.m.pda}?cluster=devnet" target="_blank">${esc(S.asset || g.asset)} &gt; $${fmt(l.strike)}</a></td><td>${fmt(l.tokens, 2)}</td><td>$${fmt(l.usdc / 1e6)}</td></tr>`).join("")}</table>
   <p class="mut">Each row is a real pm-AMM market on Solana devnet. NO pays $1 if the price ends at or below that strike.</p></div>
   <div class="card"><b>What the market thinks</b><div class="mut">Probability the price ends in each band, read from the live pool prices.</div>${density()}</div>
  </div>
  <div class="card" style="margin-top:14px"><b>Your positions</b><div id="pos" class="mut">Loading…</div></div>`;
  $("#floor").oninput = (e) => { S.floorIdx = +e.target.value; refresh(bal); };
  $("#units").onchange = (e) => { S.units = +e.target.value; refresh(bal); };
  $("#buy").onclick = buy;
  $("#log").innerHTML = S.log.slice(0, 8).map((x) => `<div>${x}</div>`).join("");
  positions();
}
function refresh(bal) { quoteLegs(); render(bal); }

async function positions() {
  const ms = S.groups.slice(0, 2).flat();
  const accts = await client.accounts.market.fetchMultiple(ms.map((m) => new PublicKey(m.pda))).catch(() => []);
  const atas = ms.map((m) => getAssociatedTokenAddressSync(client.noMint(new PublicKey(m.pda)), kp.publicKey));
  const infos = await conn.getMultipleAccountsInfo(atas).catch(() => []);
  const rows = [];
  ms.forEach((m, i) => {
    const d = infos[i] && infos[i].data; if (!d || !accts[i]) return;
    const b = Number(new DataView(d.buffer, d.byteOffset, d.byteLength).getBigUint64(64, true)) / 1e6;
    if (b > 0) rows.push({ m, b, st: marketState(accts[i]) });
  });
  if (!rows.length) { $("#pos").textContent = "No floors yet."; return; }
  $("#pos").innerHTML = `<table><tr><th>Market</th><th>NO tokens</th><th>Status</th><th></th></tr>${rows.map((r, i) => `<tr><td>${esc(r.m.asset)} &gt; $${fmt(r.m.strike)}</td><td>${fmt(r.b, 2)}</td><td>${r.st.resolved ? (r.st.winner === "no" ? "won, claim $" + fmt(r.b) : "ended above, worth $0") : r.st.expired ? "waiting for settlement" : "open"}</td><td>${r.st.resolved && r.st.winner === "no" ? `<button data-c="${i}">Claim</button>` : ""}</td></tr>`).join("")}</table>`;
  document.querySelectorAll("[data-c]").forEach((b) => b.onclick = async () => { b.disabled = true; try { const s = await client.send.claimWinnings(new PublicKey(rows[+b.dataset.c].m.pda)); say("Claimed. " + tx(s)); } catch (e) { say("Claim failed: " + esc(e.message.slice(0, 120))); } });
}
const tx = (s) => `<a href="https://explorer.solana.com/tx/${s}?cluster=devnet" target="_blank">tx ${s.slice(0, 8)}…</a>`;

async function buy() {
  S.busy = true; let bal = await balances(); render(bal);
  try {
    if (bal.usdc < S.cost + 1) { say("Asking the faucet for test funds…"); const e = await fund(); if (e) say("Faucet: " + esc(e)); bal = await balances(); }
    if (bal.sol < 0.02) { say("Adding devnet gas for fees…"); try { await gasUp(); } catch (e) { say("Gas tank empty or busy: " + esc(e.message.slice(0, 80))); } bal = await balances(); }
    if (bal.usdc < S.cost) { say("Not enough test mUSDC. Try a smaller amount."); }
    else for (const l of S.legs) {
      const m = await client.accounts.market.fetch(new PublicKey(l.m.pda));
      const q = quoteSwap(m, "usdcToNo", l.usdc);
      const s = await client.send.swap(new PublicKey(l.m.pda), "usdcToNo", l.usdc, minOutput(q, 150));
      say(`Bought $${fmt(q.out / 1e6)} of NO at $${fmt(l.strike)}. ${tx(s)}`);
    }
  } catch (e) { say("Failed: " + esc(e.message.slice(0, 160))); }
  S.busy = false; bal = await balances(); await loadMarkets(); quoteLegs(); render(bal);
}

(async () => {
  try {
    if (!(await load())) return;
    await loadMarkets(); quoteLegs();
    const bal = await balances(); render(bal);
    if (location.hash === "#autobuy") setTimeout(() => $("#buy").click(), 500);
    $("#assets").innerHTML = S.live.map((g) => `<button class="${g === S.cur ? "on" : ""}" data-a="${g[0].ladder.asset}">${g[0].ladder.asset}</button>`).join("");
    document.querySelectorAll("[data-a]").forEach((b) => b.onclick = async () => { S.cur = S.live.find((g) => g[0].ladder.asset === b.dataset.a); S.floorIdx = 0; await loadMarkets(); quoteLegs(); render(await balances()); });
  } catch (e) { $("#app").innerHTML = '<div class="card">Could not reach Solana devnet: ' + esc(e.message) + "</div>"; }
})();
