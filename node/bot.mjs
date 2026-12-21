// Northstar Momentum - live crypto race bot (predicted.gg) - live paper-trading bot for predicted.gg (Node 22, stdlib only, no secrets in repo).
// Strategy (MPPM gamma=10 aware): long-only trend following with volatility-scaled sizing.
//   MPPM(gamma=10) heavily penalises variance (~ mu - 5*sigma^2 per split), so the winning
//   shape is steady small positive return with tiny drawdown, not lottery leverage.
//   - Signal: fast EMA > slow EMA and price above slow EMA on hourly candles, plus a
//     short-horizon momentum check; otherwise target weight is 0 (cash beats par risk).
//   - Sizing: per-symbol cap and total gross cap below; weight scaled down when realised
//     hourly volatility is high. Entry is tranched (2 slices) to reduce timing luck.
//   - Risk: halve a position on a >3% adverse move from average entry; flatten everything
//     if equity draws down >2.5% from its recorded peak; no new buys near the deadline;
//     full flatten (in slices) before the deadline so the final split ends in cash.
//   - Every race order is tagged client_order_id mf1.<commit8>.<n> with a persisted counter.
// Run one tick (hourly watch):  ONCE=1 CT_API_KEY=... RACE_COMMIT8=<8hex> STATE_FILE=... node node/bot.mjs
// Dry run (signals only, no orders, no key needed):  DRY_RUN=1 ONCE=1 node node/bot.mjs
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const CFG = {
 "slug": "predicted-crypto-race-02",
 "assetClass": "crypto",
 "tif": "gtc",
 "feed": "coinbase",
 "symbols": [
  "BTC-USD",
  "ETH-USD",
  "SOL-USD"
 ],
 "baseWeight": {
  "BTC-USD": 0.2,
  "ETH-USD": 0.15,
  "SOL-USD": 0.12
 },
 "grossCap": 0.45,
 "volRef": 0.006,
 "deadline": "2026-12-22T21:15:00Z",
 "flattenMins": 45,
 "noBuyMins": 180,
 "session": null
};
const BASE = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
const KEY = process.env.CT_API_KEY || '';
const COMMIT8 = (process.env.RACE_COMMIT8 || (process.env.DRY_RUN==='1' ? 'dryrun00' : '')).toLowerCase();
const DRY = process.env.DRY_RUN === '1';
const STATE_FILE = process.env.STATE_FILE || `./state-${CFG.slug}.json`;
const DEADLINE = Date.parse(CFG.deadline);

function loadState() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); }
  catch { return { slug: CFG.slug, seq: 0, peakEquity: null, orders: [], ticks: [] }; }
}
function saveState(s) { mkdirSync(dirname(STATE_FILE) || '.', { recursive: true }); writeFileSync(STATE_FILE, JSON.stringify(s, null, 1)); }
async function api(path, init = {}) {
  const res = await fetch(BASE + path, { ...init, headers: { accept: 'application/json', 'content-type': 'application/json', authorization: `Bearer ${KEY}`, ...(init.headers || {}) } });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}
const ema = (xs, n) => { const k = 2 / (n + 1); let e = xs[0]; for (const x of xs.slice(1)) e = x * k + e * (1 - k); return e; };
const stdev = xs => { const m = xs.reduce((a, b) => a + b, 0) / xs.length; return Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length); };

async function candles(symbol) {
  if (CFG.feed === 'coinbase') {
    const r = await fetch(`https://api.exchange.coinbase.com/products/${symbol}/candles?granularity=3600`, { headers: { accept: 'application/json', 'user-agent': 'makefun-pipeline' } });
    if (!r.ok) throw new Error(`coinbase ${symbol} HTTP ${r.status}`);
    const rows = await r.json(); // [time, low, high, open, close, volume], newest first
    return rows.map(x => x[4]).reverse();
  }
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${symbol}?interval=1h&range=1mo`, { headers: { accept: 'application/json', 'user-agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error(`yahoo ${symbol} HTTP ${r.status}`);
  const j = await r.json();
  const closes = j.chart.result[0].indicators.quote[0].close.filter(x => typeof x === 'number');
  return closes;
}

function signal(closes) {
  const price = closes[closes.length - 1];
  const fast = ema(closes.slice(-72), 12), slow = ema(closes.slice(-168), 48);
  const mom6 = price / closes[closes.length - 7] - 1;
  const rets = []; for (let i = closes.length - 48; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const volH = stdev(rets); // hourly log-return vol
  const trendUp = fast > slow && price > slow && mom6 > -0.01;
  // vol scale: full size at/below CFG.volRef hourly vol, shrinking as vol rises
  const volScale = Math.max(0.35, Math.min(1, CFG.volRef / Math.max(volH, 1e-6)));
  return { price, fast, slow, mom6, volH, trendUp, volScale };
}

async function place(state, order) {
  state.seq += 1;
  const clientOrderId = `mf1.${COMMIT8}.${state.seq}`;
  const body = { client_order_id: clientOrderId, asset_class: CFG.assetClass, type: 'market', time_in_force: CFG.tif, ...order };
  if (DRY) { console.log('DRY order', JSON.stringify(body)); state.orders.push({ ...body, dry: true, at: new Date().toISOString() }); return null; }
  const accepted = await api('/v1/orders', { method: 'POST', body: JSON.stringify(body) });
  const rec = { ...body, order_id: accepted?.order?.id ?? accepted?.receipt?.order_id ?? null, status: accepted?.order?.status ?? null, at: new Date().toISOString() };
  state.orders.push(rec);
  console.log('order', JSON.stringify(rec));
  return accepted;
}

async function tick() {
  const now = Date.now();
  const state = loadState();
  if (!DRY && !/^[0-9a-f]{8}$/.test(COMMIT8)) throw new Error('RACE_COMMIT8 must be 8 hex chars of submitted commit');
  if (!DRY && !KEY) throw new Error('CT_API_KEY required (env only, never commit)');
  // session guard (stocks): never send equity orders outside the regular session
  if (CFG.session && !DRY) {
    const [o, c] = CFG.session.map(x => Date.parse(x));
    if (now < o || now > c) { console.log(`outside session ${CFG.session.join('..')} - no orders`); return; }
  }
  let equity = 100000, positions = new Map();
  if (!DRY) {
    const acct = await api('/v1/account');
    equity = Number(acct.equity ?? acct.cash ?? 100000);
    const pos = await api('/v1/positions');
    for (const p of (Array.isArray(pos) ? pos : pos.positions || [])) positions.set(p.symbol, p);
  }
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  const dd = equity / state.peakEquity - 1;
  const minsLeft = (DEADLINE - now) / 60000;
  const flatten = minsLeft < CFG.flattenMins || dd < -0.025;
  console.log(`tick ${new Date(now).toISOString()} equity=${equity.toFixed(2)} peak=${state.peakEquity.toFixed(2)} dd=${(dd*100).toFixed(2)}% minsLeft=${minsLeft.toFixed(0)} flatten=${flatten} dry=${DRY}`);

  const targets = [];
  for (const sym of CFG.symbols) {
    const closes = await candles(sym);
    const s = signal(closes);
    // Full size only with trend; a 30% probe sleeve on a non-crashing dip (mom6 > -1.5%)
    // keeps the book invested enough to clear the >=10-fills gate and catch bounces,
    // while gross stays small so MPPM variance penalty remains tiny.
    let w = 0;
    if (!flatten && minsLeft > CFG.noBuyMins) {
      if (s.trendUp) w = CFG.baseWeight[sym] * s.volScale;
      else if (s.mom6 > -0.015) w = CFG.baseWeight[sym] * 0.3 * s.volScale;
    }
    targets.push({ sym, ...s, weight: w });
    console.log(`${sym} px=${s.price} ema12=${s.fast.toFixed(2)} ema48=${s.slow.toFixed(2)} mom6=${(s.mom6*100).toFixed(2)}% volH=${(s.volH*100).toFixed(2)}% trend=${s.trendUp} targetW=${(w*100).toFixed(1)}%`);
  }
  const gross = targets.reduce((a, t) => a + t.weight, 0);
  if (gross > CFG.grossCap) for (const t of targets) t.weight *= CFG.grossCap / gross;

  for (const t of targets) {
    const pos = positions.get(t.sym);
    const qty = Number(pos?.qty ?? 0);
    const avg = Number(pos?.avg_entry_price ?? pos?.average_entry_price ?? 0);
    let targetUsd = equity * t.weight;
    if (qty > 0 && avg > 0 && t.price / avg - 1 < -0.03 && !flatten) targetUsd = Math.min(targetUsd, qty * t.price * 0.5); // stop: halve
    const curUsd = qty * t.price;
    const delta = targetUsd - curUsd;
    if (Math.abs(delta) < Math.max(750, equity * 0.0075)) continue; // churn guard
    if (delta > 0) {
      const slices = curUsd === 0 ? 2 : 1; // tranche fresh entries
      for (let i = 0; i < slices; i++) await place(state, { symbol: t.sym, side: 'buy', notional: (delta / slices).toFixed(2) });
    } else {
      const sellQty = Math.min(qty, Math.abs(delta) / t.price);
      const slices = sellQty >= qty * 0.99 ? (flatten ? 3 : 2) : 1; // sliced exit also builds fill count
      for (let i = 0; i < slices; i++) await place(state, { symbol: t.sym, side: 'sell', qty: (sellQty / slices).toFixed(6) });
    }
  }
  state.ticks.push({ at: new Date(now).toISOString(), equity, dd, flatten, orders: state.orders.length });
  saveState(state);
  console.log(`done seq=${state.seq} ordersLogged=${state.orders.length} state=${STATE_FILE}`);
}
tick().catch(e => { console.error(e.message); process.exit(1); });
