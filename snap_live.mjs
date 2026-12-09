#!/usr/bin/env node
// Live test: can Snap 1.3 trade on data nobody can replay?
//
// Watches the top USDⓈ-M perpetual futures on Binance as they trade: order books, liquidations,
// open interest and positioning. When a coin has an unusual minute (a sharp move, a burst of
// liquidations or an open-interest jump, against its own last hour), it asks Snap 1.3 whether to
// go long, go short or do nothing for the next 30 minutes, and paper-trades the answer at the live
// best bid or ask with Binance's 0.05% taker fee each way. Simple rules are scored on the same
// moments, on paper too. Snap's own trades also go to Binance's futures demo exchange (play money)
// as real orders, so its fills can be set beside the paper ones. Nothing touches a real account.
//
// Every input is logged, because none of it can be downloaded later: Binance keeps no order-book
// history and no liquidation history, and open interest only as 5-minute bars for 30 days.
//
//   node snap_live.mjs --hours 24 [--coins 50] [--threshold 4] [--out <dir>] [--no-snap] [--no-demo]
//   node snap_live.mjs --demo-check BTCUSDT      one $1,000 round trip on the demo exchange, then exit
//
// Keys come from the file named in ENV_FILE, else a .env beside this script, else ../.env: see
// .env.example. Without the Binance demo keys it runs on paper only. Node 22 or later.
import { createPrivateKey, sign } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const here = dirname(fileURLToPath(import.meta.url));
const { values: o } = parseArgs({ options: {
  hours: { type: "string", default: "24" },
  coins: { type: "string", default: "50" },
  threshold: { type: "string", default: "4" },
  out: { type: "string" },
  "no-snap": { type: "boolean", default: false },
  "no-demo": { type: "boolean", default: false },
  "demo-check": { type: "string" },   // open and close one $1,000 long on this symbol on the demo exchange, then exit
} });
process.loadEnvFile(process.env.ENV_FILE ?? (existsSync(join(here, ".env")) ? join(here, ".env") : join(here, "..", ".env")));

const REST = "https://fapi.binance.com";
// Binance serves futures order books under /public and mark prices and liquidations under /market;
// the plain address sends nothing for the latter two.
const WS = "wss://fstream.binance.com";
const SNAP = "https://api.subq.ai/v1/systemone";
const MODEL = "subq-snap-1.3";
// Snap's trades are also sent as real orders to Binance's futures demo exchange (play money), and only there:
// this address is the one place orders go. Live Binance above is read for market data only.
const DEMO = "https://demo-fapi.binance.com";
const LEVERAGE = 5;              // isolated, so a $1,000 trade ties up $200 of the demo wallet
const FEE = 0.0005;              // Binance's USDⓈ-M taker fee, each way
const NOTIONAL = 1000;
const HOLD = 30 * 60_000;        // a trade closes 30 minutes after it opens; a coin waits as long before it can trigger again
const BASELINE = 60;             // a coin's usual minute is its average over this many minutes
const WARM = 20;                 // live minutes of liquidations and open interest before those can trigger
const THRESHOLD = +o.threshold;  // how many times its usual minute makes a minute unusual
const FLOORS = { absRet: 0.0005, liq: 5_000, absDoi: 0.0005 };   // the least each is measured against
const BOOK_LEAN = 0.05;          // the bid/ask rule trades when the book within 0.1% of the price leans past 55/45
const STABLES = new Set(["USDC", "FDUSD", "TUSD", "BUSD", "DAI", "USDP", "USDE", "PYUSD", "USD1", "EUR"]);
const END = Date.now() + +o.hours * 3_600_000;

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const OUT = o.out ?? join(here, "runs", stamp);
mkdirSync(OUT, { recursive: true });
const iso = (t = Date.now()) => new Date(t).toISOString();
const hm = (t) => iso(t).slice(11, 16);
const log = (file, row) => appendFileSync(join(OUT, `${file}.jsonl`), JSON.stringify(row) + "\n");
const round = (x, d) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(d));
const pct = (x, d = 3) => (x == null ? null : round(x * 100, d));
const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : null);
const usd = (x) => (x >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : x >= 1e3 ? `$${Math.round(x / 1e3)}k` : `$${Math.round(x)}`);

let restErrors = 0;
async function rest(path, params = {}) {
  const res = await fetch(`${REST}${path}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) { restErrors++; throw new Error(`${path} ${res.status}: ${(await res.text()).slice(0, 160)}`); }
  return res.json();
}

// The coins: the most traded USDT perpetuals on coins (not stablecoins, indexes or commodities).
const info = await rest("/fapi/v1/exchangeInfo");
const eligible = new Set(info.symbols.filter((s) => s.contractType === "PERPETUAL" && s.status === "TRADING"
  && s.quoteAsset === "USDT" && !STABLES.has(s.baseAsset) && (s.underlyingType ?? "COIN") === "COIN").map((s) => s.symbol));
const COINS = (await rest("/fapi/v1/ticker/24hr")).filter((t) => eligible.has(t.symbol))
  .sort((a, b) => +b.quoteVolume - +a.quoteVolume).slice(0, +o.coins).map((t) => t.symbol);
if (!COINS.includes("BTCUSDT")) throw new Error("BTCUSDT isn't among the coins, and every call shows it as market context");

// The demo exchange: each coin's order rules, isolated margin and leverage. A coin it doesn't list, or one
// that already has a position this run didn't open, gets paper trades only.
const demoOn = !o["no-demo"] && !!process.env.BINANCE_DEMO_API_KEY && !!process.env.BINANCE_DEMO_PRIVATE_KEY;
const demoKey = demoOn ? createPrivateKey(readFileSync(process.env.BINANCE_DEMO_PRIVATE_KEY.replace(/^~(?=\/)/, homedir()))) : null;
const DEMO_RULES = new Map();
let demoWalletStart = null;      // USDT in the demo wallet when the run starts, to set beside the wallet at the end
async function demo(method, path, params = {}) {
  const q = new URLSearchParams({ ...params, timestamp: Date.now(), recvWindow: 5000 });
  q.set("signature", sign(null, Buffer.from(q.toString()), demoKey).toString("base64"));
  const res = await fetch(`${DEMO}${path}?${q}`, { method, headers: { "X-MBX-APIKEY": process.env.BINANCE_DEMO_API_KEY }, signal: AbortSignal.timeout(10_000) });
  const text = await res.text();
  let body;
  try { body = JSON.parse(text); } catch { body = text; }
  if (!res.ok) {
    const err = new Error(`demo ${method} ${path} ${res.status}: ${String(typeof body === "string" ? body : JSON.stringify(body)).slice(0, 200)}`);
    err.code = body?.code;
    throw err;
  }
  return body;
}
const decimals = (step) => (String(step).includes(".") ? String(step).replace(/0+$/, "").split(".")[1].length : 0);
function demoQuantity(s, price) {
  const r = DEMO_RULES.get(s);
  const qty = Math.floor(NOTIONAL / price / r.step + 1e-9) * r.step;
  if (qty < r.minQty || qty * price < r.minNotional) return null;
  return qty.toFixed(decimals(r.step));
}
// The demo exchange's own best bid and ask just before an order. Its book doesn't track live for every coin
// (on 2026-12-09 BTC's demo mid sat 8-14 bps below live with a 6 bps spread), so a fill is read against both.
async function demoBook(s) {
  try {
    const r = await (await fetch(`${DEMO}/fapi/v1/ticker/bookTicker?symbol=${s}`, { signal: AbortSignal.timeout(5_000) })).json();
    return { bid: +r.bidPrice, ask: +r.askPrice };
  } catch { return null; }
}
// A market order and its fill. The order's own answer can lack the average price, so it is read back.
async function demoOrder(params) {
  const book = await demoBook(params.symbol);
  const r = await demo("POST", "/fapi/v1/order", { ...params, type: "MARKET", newOrderRespType: "RESULT" });
  const filled = +r.avgPrice > 0 ? r : await demo("GET", "/fapi/v1/order", { symbol: params.symbol, orderId: r.orderId });
  return { t: Date.now(), orderId: r.orderId, status: filled.status, qty: filled.executedQty, avgPrice: +filled.avgPrice, demoBook: book };
}
async function demoOpen(s, side, price) {
  const quantity = demoQuantity(s, price);
  if (!quantity) return { skipped: "below the demo exchange's minimum order" };
  return demoOrder({ symbol: s, side: side > 0 ? "BUY" : "SELL", quantity });
}
async function demoClose(s, side, qty) {
  let last;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await demoOrder({ symbol: s, side: side > 0 ? "SELL" : "BUY", quantity: qty, reduceOnly: "true" });
    } catch (e) {
      last = e;
      await new Promise((res) => setTimeout(res, 2000 * (attempt + 1)));
    }
  }
  throw last;
}
if (demoOn) {
  const info = await (await fetch(`${DEMO}/fapi/v1/exchangeInfo`, { signal: AbortSignal.timeout(10_000) })).json();
  const held = new Set((await demo("GET", "/fapi/v3/positionRisk")).filter((p) => +p.positionAmt !== 0).map((p) => p.symbol));
  for (const sym of info.symbols.filter((x) => COINS.includes(x.symbol) && x.status === "TRADING" && !held.has(x.symbol))) {
    const f = Object.fromEntries(sym.filters.map((x) => [x.filterType, x]));
    const lot = f.MARKET_LOT_SIZE && +f.MARKET_LOT_SIZE.stepSize > 0 ? f.MARKET_LOT_SIZE : f.LOT_SIZE;
    try {
      await demo("POST", "/fapi/v1/marginType", { symbol: sym.symbol, marginType: "ISOLATED" }).catch((e) => { if (e.code !== -4046) throw e; });  // -4046: already isolated
      await demo("POST", "/fapi/v1/leverage", { symbol: sym.symbol, leverage: LEVERAGE });
      DEMO_RULES.set(sym.symbol, { step: +lot.stepSize, minQty: +lot.minQty, minNotional: +(f.MIN_NOTIONAL?.notional ?? 0) });
    } catch (e) {
      console.error(`demo setup ${sym.symbol}: ${e.message}`);
    }
  }
  const skipped = COINS.filter((s) => !DEMO_RULES.has(s));
  console.log(`demo exchange: ${DEMO_RULES.size} of ${COINS.length} coins set to isolated ${LEVERAGE}x${skipped.length ? `; paper only for ${skipped.join(", ")}` : ""}${held.size ? `; already holding ${[...held].join(", ")}` : ""}`);
  demoWalletStart = await demo("GET", "/fapi/v3/account").then((a) => +a.totalWalletBalance, () => null);
  if (o["demo-check"]) {
    const s = o["demo-check"];
    const book = await rest("/fapi/v1/ticker/bookTicker", { symbol: s });
    const opened = await demoOpen(s, 1, +book.askPrice);
    console.log("opened:", JSON.stringify(opened), "| live ask", book.askPrice);
    const after = await rest("/fapi/v1/ticker/bookTicker", { symbol: s });
    const closed = await demoClose(s, 1, opened.qty);
    console.log("closed:", JSON.stringify(closed), "| live bid", after.bidPrice);
    const pos = (await demo("GET", "/fapi/v3/positionRisk", { symbol: s }))[0];
    console.log(`position after: ${pos?.positionAmt ?? 0}; round trip ${((closed.avgPrice - opened.avgPrice) * +opened.qty).toFixed(4)} USDT before fees`);
    process.exit(0);
  }
}

const S = new Map(COINS.map((s) => [s, {
  s, hist: [], rows: [], liq: new Map(), liveMinutes: 0, close: null, oi: null, stale: true,
  top: null, book: null, mark: null, funding: null, nextFunding: null, ls: null, cooldown: 0,
}]));
const marketLiq = new Map();     // minute -> liquidations over every symbol, for market context

// A usual price move and volume from the last hour of candles, so price can trigger from the start.
// Liquidations and open interest have no history to start from, so they wait WARM live minutes.
await Promise.all(COINS.map(async (s) => {
  const closed = (await rest("/fapi/v1/klines", { symbol: s, interval: "1m", limit: BASELINE + 2 })).slice(0, -1);
  const c = S.get(s);
  for (let i = 1; i < closed.length; i++) c.hist.push({ absRet: Math.abs(+closed[i][4] / +closed[i - 1][4] - 1), vol: +closed[i][7], liq: null, absDoi: null });
  c.hist = c.hist.slice(-BASELINE);
  c.close = +closed.at(-1)[4];
}));

writeFileSync(join(OUT, "run.json"), JSON.stringify({ started: iso(), hours: +o.hours, model: o["no-snap"] ? null : MODEL, coins: COINS,
  threshold: THRESHOLD, floors: FLOORS, baselineMinutes: BASELINE, warmMinutes: WARM, holdMinutes: HOLD / 60_000, notional: NOTIONAL,
  feeEachWay: FEE, bookLean: BOOK_LEAN, demo: demoOn ? { exchange: DEMO, leverage: LEVERAGE, margin: "isolated", coins: [...DEMO_RULES.keys()], walletStart: demoWalletStart } : null }, null, 2));
writeFileSync(join(OUT, "PLAN.md"), `# Snap 1.3 live test, rule decided before the run

Started ${iso()}. ${COINS.length} USDⓈ-M perpetuals, Snap asked on minutes at least ${THRESHOLD}x a coin's usual
(price move, liquidations or open-interest change), long / short / no trade for 30 minutes, $${NOTIONAL} a trade,
${FEE * 100}% fee each way at the live best bid or ask. Scored on paper.

Pass if, over every trigger Snap answered and that closed:
1. Snap's total net P&L (no trade counts as 0) is higher than each of: always fade the move, always follow it,
   and the bid/ask rule (long when the book within 0.1% leans past 55% bids, short past 55% asks).
2. Snap's total beats at least 95% of 10,000 random strategies that trade as many of the same triggers as Snap,
   chosen at random, in random directions.

Reported but not deciding: Snap's per-trade mean with a bootstrap interval that resamples whole minutes (a
market-wide flush that fires many coins at once counts as one), its hit rate, never trading, and the AUC of its
30-minute up/down forecast.
${demoOn ? `
Also reported, not deciding: each of Snap's trades is sent as a real market order to Binance's futures demo exchange
(play money, isolated ${LEVERAGE}x) and closed with a reduce-only market order 30 minutes later. Its fills sit beside the
paper fills. The demo exchange's book doesn't track live for every coin (on 2026-12-09 BTC's demo mid sat 8-14 bps below
live with a 6 bps spread, SOL's 26-29 bps below; ETH, DOGE and XRP matched live within 3 bps), so each order also logs
the demo's own best bid and ask, to tell its offset from live apart from slippage on the order.
${DEMO_RULES.size} of ${COINS.length} coins can trade there.${demoWalletStart == null ? "" : ` The demo wallet holds ${demoWalletStart} USDT at the start
and is read again after the last trade closes.`}
` : ""}`);

// Live data. Partial order books and mark prices for each coin, and liquidations for every symbol.
function onLiquidation(d) {
  const x = d.o;
  const value = (+x.ap || +x.p) * (+x.z || +x.q);
  const minute = Math.floor(x.T / 60_000) * 60_000;
  const side = x.S === "SELL" ? "long" : "short";   // a forced sell closes a long
  const m = marketLiq.get(minute) ?? { long: 0, short: 0 };
  m[side] += value;
  marketLiq.set(minute, m);
  const c = S.get(x.s);
  if (c) {
    const b = c.liq.get(minute) ?? { long: 0, short: 0 };
    b[side] += value;
    c.liq.set(minute, b);
  }
  log("liquidations", { t: x.T, s: x.s, side, usd: Math.round(value), price: +x.ap || +x.p, qty: +x.z || +x.q, status: x.X });
}
function onTop(d) {
  const c = S.get(d.s);
  if (!c || !d.b?.length || !d.a?.length) return;
  const sum = (l) => l.reduce((s, [p, q]) => s + p * q, 0);
  const bids = sum(d.b), asks = sum(d.a);
  c.top = { t: Date.now(), bid: +d.b[0][0], ask: +d.a[0][0], share5: bids / (bids + asks) };
}
function onMark(d) {
  const c = S.get(d.s);
  if (c) Object.assign(c, { mark: +d.p, funding: +d.r, nextFunding: d.T });
}

const FEEDS = {
  public: [...COINS.map((s) => `${s.toLowerCase()}@depth5@500ms`)],
  market: [...COINS.map((s) => `${s.toLowerCase()}@markPrice@1s`), "!forceOrder@arr"],
};
const ws = Object.fromEntries(Object.keys(FEEDS).map((k) => [k, { socket: null, msgs: 0, last: 0, opens: 0, drops: 0 }]));
let stopping = false;
function connect(name) {
  const feed = ws[name];
  const sock = new WebSocket(`${WS}/${name}/stream?streams=${FEEDS[name].join("/")}`);
  feed.socket = sock;
  sock.onopen = () => { feed.opens++; feed.last = Date.now(); log("health", { at: iso(), event: "ws_open", feed: name, streams: FEEDS[name].length }); };
  sock.onmessage = (ev) => {
    feed.msgs++;
    feed.last = Date.now();
    let m;
    try { m = JSON.parse(ev.data); } catch { return; }
    const d = m.data;
    if (d?.e === "forceOrder") onLiquidation(d);
    else if (d?.e === "depthUpdate") onTop(d);
    else if (d?.e === "markPriceUpdate") onMark(d);
  };
  sock.onclose = (ev) => {
    if (sock !== feed.socket) return;
    log("health", { at: iso(), event: "ws_close", feed: name, code: ev.code, reason: String(ev.reason || "") });
    reconnect(name);
  };
  sock.onerror = () => {};
}
function reconnect(name) {
  const feed = ws[name];
  const old = feed.socket;
  feed.socket = null;
  try { old?.close(); } catch {}
  if (stopping) return;
  feed.drops++;
  setTimeout(() => connect(name), Math.min(30_000, 1000 * 2 ** Math.min(5, feed.drops)));
}
// Binance closes every connection after 24 hours; one that goes quiet (both feeds tick every second) is replaced.
setInterval(() => {
  for (const name of Object.keys(FEEDS)) {
    const feed = ws[name];
    if (feed.socket?.readyState === 1 && Date.now() - feed.last > 30_000) {
      log("health", { at: iso(), event: "ws_silent", feed: name });
      reconnect(name);
    }
  }
}, 10_000);
for (const name of Object.keys(FEEDS)) connect(name);

// The deeper book from REST, one coin at a time, so each coin's is at most a minute old.
function bookSummary(d) {
  const bids = d.bids.map(([p, q]) => [+p, +q]), asks = d.asks.map(([p, q]) => [+p, +q]);
  const mid = (bids[0][0] + asks[0][0]) / 2;
  const band = (w) => {
    const b = bids.filter(([p]) => p >= mid * (1 - w)).reduce((s, [p, q]) => s + p * q, 0);
    const a = asks.filter(([p]) => p <= mid * (1 + w)).reduce((s, [p, q]) => s + p * q, 0);
    return { bid: Math.round(b), ask: Math.round(a), share: round(b / (b + a), 3), partial: bids.at(-1)[0] > mid * (1 - w) || asks.at(-1)[0] < mid * (1 + w) };
  };
  return { t: Date.now(), mid, near: band(0.001), wide: band(0.005) };
}
let depthIdx = 0;
setInterval(async () => {
  const s = COINS[depthIdx++ % COINS.length];
  try { S.get(s).book = bookSummary(await rest("/fapi/v1/depth", { symbol: s, limit: 500 })); } catch {}
}, 60_000 / COINS.length);

async function refreshPositioning() {
  for (let i = 0; i < COINS.length; i += 10) {
    await Promise.allSettled(COINS.slice(i, i + 10).map(async (s) => {
      const [g, t] = await Promise.all([
        rest("/futures/data/globalLongShortAccountRatio", { symbol: s, period: "5m", limit: 1 }),
        rest("/futures/data/topLongShortPositionRatio", { symbol: s, period: "5m", limit: 1 }),
      ]);
      S.get(s).ls = { t: g[0]?.timestamp ?? null, accounts: round(+g[0]?.longShortRatio, 3), topPositions: round(+t[0]?.longShortRatio, 3) };
    }));
  }
}
refreshPositioning();

// Each minute, 3 s after it ends: the closed candle and open interest for every coin, the features,
// one line in minutes.jsonl, and the coins whose minute was unusual.
const stats = { triggers: 0, snapCalls: 0, snapErrors: 0, snapMs: [] };
const open = new Map();
async function onMinute(minute) {
  const t0 = Date.now();
  const [ks, ois] = await Promise.all([
    Promise.allSettled(COINS.map((s) => rest("/fapi/v1/klines", { symbol: s, interval: "1m", startTime: minute, limit: 1 }))),
    Promise.allSettled(COINS.map((s) => rest("/fapi/v1/openInterest", { symbol: s }))),
  ]);
  const row = { minute: iso(minute), coins: {} };
  const unusual = [];
  COINS.forEach((s, i) => {
    const c = S.get(s);
    const k = ks[i].status === "fulfilled" ? ks[i].value[0] : null;
    const oiNow = ois[i].status === "fulfilled" ? +ois[i].value.openInterest : null;
    if (!k || +k[0] !== minute) {
      c.stale = true;
      row.coins[s] = { stale: true };
      return;
    }
    const close = +k[4], ret = close / c.close - 1, vol = +k[7];
    const liq = c.liq.get(minute) ?? { long: 0, short: 0 };
    for (const key of c.liq.keys()) if (key <= minute) c.liq.delete(key);
    const doi = c.oi && oiNow ? oiNow / c.oi - 1 : null;
    const usual = (key) => Math.max(mean(c.hist.map((h) => h[key]).filter((x) => x != null)) ?? 0, FLOORS[key] ?? 1);
    const warm = c.liveMinutes >= WARM;
    const r = {
      ret: Math.abs(ret) / usual("absRet"),
      liq: warm ? (liq.long + liq.short) / usual("liq") : 0,
      doi: warm && doi != null ? Math.abs(doi) / usual("absDoi") : 0,
    };
    const fresh = ws.public.socket?.readyState === 1 && c.top && Date.now() - c.top.t < 10_000;
    const f = {
      close, ret: pct(ret), vol: Math.round(vol), volX: round(vol / usual("vol"), 2), takerBuy: round(+k[10] / vol, 3),
      liqLong: Math.round(liq.long), liqShort: Math.round(liq.short),
      oi: oiNow, doi: pct(doi), oiUsd: oiNow == null ? null : Math.round(oiNow * (c.mark ?? close)),
      book: c.book && { ageS: Math.round((Date.now() - c.book.t) / 1000), near: c.book.near, wide: c.book.wide },
      top: c.top && { bid: c.top.bid, ask: c.top.ask, share5: round(c.top.share5, 3), spreadBps: round((c.top.ask - c.top.bid) / ((c.top.ask + c.top.bid) / 2) * 1e4, 2) },
      mark: c.mark, funding: c.funding, ls: c.ls,
      r: { ret: round(r.ret, 2), liq: round(r.liq, 2), doi: round(r.doi, 2) }, fresh: !!fresh,
    };
    row.coins[s] = f;
    c.hist.push({ absRet: Math.abs(ret), vol, liq: liq.long + liq.short, absDoi: doi == null ? null : Math.abs(doi) });
    if (c.hist.length > BASELINE) c.hist.shift();
    c.rows.push({ minute, ...f });
    if (c.rows.length > 30) c.rows.shift();
    c.close = close;
    if (oiNow) c.oi = oiNow;
    c.liveMinutes++;
    c.stale = !fresh;
    const score = Math.max(r.ret, r.liq, r.doi);
    if (fresh && score >= THRESHOLD && Date.now() >= c.cooldown && Date.now() < END) unusual.push({ s, r, f });
  });
  for (const key of marketLiq.keys()) if (key < minute - 30 * 60_000) marketLiq.delete(key);
  row.ms = Date.now() - t0;
  log("minutes", row);
  stats.triggers += unusual.length;
  for (const u of unusual) {
    S.get(u.s).cooldown = Date.now() + HOLD;
    trigger(minute, u, unusual.length).catch((e) => log("health", { at: iso(), event: "trigger_error", s: u.s, error: String(e?.message ?? e).slice(0, 200) }));
  }
  log("health", { at: iso(), minute: iso(minute),
    ws: Object.fromEntries(Object.entries(ws).map(([k, f]) => [k, { open: f.socket?.readyState === 1, msgs: f.msgs, drops: f.drops }])), restErrors,
    staleCoins: COINS.filter((s) => S.get(s).stale).length, triggers: unusual.length, triggersTotal: stats.triggers, open: open.size,
    snapCalls: stats.snapCalls, snapErrors: stats.snapErrors, snapMedianMs: stats.snapMs.length ? [...stats.snapMs].sort((a, b) => a - b)[stats.snapMs.length >> 1] : null,
    rssMb: Math.round(process.memoryUsage().rss / 1e6), minuteMs: row.ms });
  if (new Date(minute).getUTCMinutes() % 5 === 0) refreshPositioning();
}

// What Snap is told at a trigger.
const QUESTIONS = {
  action: {
    type: "choice",
    instructions: "Something unusual just happened in this coin's perpetual future (see what_happened). Given its last 30 minutes, the wider market and the trade terms, what should be done right now?",
    criteria: {
      long: "Go long $1,000 now: over the next 30 minutes the price is likely to rise by more than the 0.1% round-trip fee.",
      short: "Go short $1,000 now: over the next 30 minutes the price is likely to fall by more than the 0.1% round-trip fee.",
      no_trade: "Do nothing: no clear edge after the fee, or the move is too uncertain to call.",
    },
  },
  up_30m: { type: "noul", instructions: "Will this coin's price be higher 30 minutes from now than it is now?" },
};
const ROW_COLUMNS = ["minute_utc", "price_change_pct", "volume_vs_usual", "taker_buy_share", "long_liqs_usd", "short_liqs_usd",
  "open_interest_change_pct", "bid_share_within_0.1pct", "book_usd_within_0.1pct"];
const rowView = (r) => [hm(r.minute), r.ret, r.volX, r.takerBuy, r.liqLong, r.liqShort, r.doi, r.book?.near?.share ?? null,
  r.book ? r.book.near.bid + r.book.near.ask : null];
function buildState(c, u, cluster) {
  const f = u.f;
  const say = {
    ret: () => `the price ${f.ret > 0 ? "rose" : "fell"} ${Math.abs(f.ret)}% in one minute, ${u.r.ret.toFixed(1)}x its usual minute`,
    liq: () => `${usd(f.liqLong)} of longs and ${usd(f.liqShort)} of shorts were force-closed in one minute, ${u.r.liq.toFixed(1)}x its usual minute`,
    doi: () => `open interest ${f.doi > 0 ? "rose" : "fell"} ${Math.abs(f.doi)}% in one minute, ${u.r.doi.toFixed(1)}x its usual minute`,
  };
  const happened = Object.entries(u.r).filter(([, v]) => v >= 2).sort((a, b) => b[1] - a[1]).map(([k]) => say[k]());
  const btc = S.get("BTCUSDT");
  const fiveMinutes = COINS.map((s) => S.get(s).rows.slice(-5).reduce((p, r) => p * (1 + (r.ret ?? 0) / 100), 1) - 1);
  const marketLiq5 = [...marketLiq.entries()].filter(([m]) => m > c.rows.at(-1).minute - 5 * 60_000)
    .reduce((t, [, v]) => ({ long: t.long + v.long, short: t.short + v.short }), { long: 0, short: 0 });
  const mid = c.top ? (c.top.bid + c.top.ask) / 2 : f.close;
  return {
    coin: `${c.s} perpetual future on Binance`,
    what_happened: `In the minute to ${hm(c.rows.at(-1).minute + 60_000)} UTC, ${happened.join("; ")}.`,
    last_30_minutes: { columns: ROW_COLUMNS, rows: c.rows.map(rowView) },
    now: {
      price: mid,
      spread_bps: f.top?.spreadBps ?? null,
      funding_rate_8h_pct: pct(c.funding, 4),
      minutes_to_next_funding: c.nextFunding ? Math.round((c.nextFunding - Date.now()) / 60_000) : null,
      bid_share_within_0_1pct: c.book?.near.share ?? null,
      bid_share_within_0_5pct: c.book?.wide.share ?? null,
      book_usd_within_0_5pct: c.book ? c.book.wide.bid + c.book.wide.ask : null,
      book_within_0_5pct_is_partial: c.book?.wide.partial ?? null,
      top_5_levels_bid_share: f.top?.share5 ?? null,
      long_short_account_ratio: c.ls?.accounts ?? null,
      top_trader_long_short_position_ratio: c.ls?.topPositions ?? null,
      open_interest_usd: f.oiUsd,
    },
    btc_last_30_minutes: c.s === "BTCUSDT" ? "this coin is BTC" : {
      columns: ["minute_utc", "price_change_pct", "long_liqs_usd", "short_liqs_usd"],
      rows: btc.rows.map((r) => [hm(r.minute), r.ret, r.liqLong, r.liqShort]),
    },
    market_last_5_minutes: {
      coins_up: fiveMinutes.filter((x) => x > 0).length,
      coins_down: fiveMinutes.filter((x) => x < 0).length,
      long_liqs_usd_all_symbols: Math.round(marketLiq5.long),
      short_liqs_usd_all_symbols: Math.round(marketLiq5.short),
    },
    coins_with_an_unusual_minute_now: cluster,
    trade_terms: `A paper trade on this perpetual future: $${NOTIONAL}, long or short, opened now at the best ask (long) or bid (short) and closed automatically 30 minutes later at the best bid or ask. The fee is ${FEE * 100}% each way, 0.1% for the round trip, so a trade only pays if the price moves more than about 0.1% its way. Doing nothing is free.`,
  };
}

async function askSnap(state) {
  for (let attempt = 0; ; attempt++) {
    let status = 0, text = "";
    try {
      const res = await fetch(SNAP, {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.SUBQ_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: MODEL, state, questions: QUESTIONS }),
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok) return res.json();
      status = res.status;
      text = (await res.text()).slice(0, 160);
    } catch (e) { text = String(e?.message ?? e); }
    if ((status && status !== 429 && status < 500) || attempt >= 2) throw new Error(`snap ${status}: ${text}`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt + Math.random() * 500));
  }
}

// The live best bid and ask, from the stream when it's fresh, else from REST.
async function quote(c) {
  if (c.top && Date.now() - c.top.t < 5_000) return { t: Date.now(), bid: c.top.bid, ask: c.top.ask, funding: c.funding, nextFunding: c.nextFunding, source: "stream" };
  const b = await rest("/fapi/v1/ticker/bookTicker", { symbol: c.s });
  return { t: Date.now(), bid: +b.bidPrice, ask: +b.askPrice, funding: c.funding, nextFunding: c.nextFunding, source: "rest" };
}

async function trigger(minute, u, cluster) {
  const c = S.get(u.s);
  const id = `${minute}-${u.s}`;
  const state = buildState(c, u, cluster);
  const dir = Math.sign(u.f.ret) || Math.sign(u.f.liqShort - u.f.liqLong);   // the way the unusual minute pushed the price
  const near = c.book?.near?.share;
  const sides = {
    fade: -dir, follow: dir, never: 0,
    book: near == null ? 0 : near > 0.5 + BOOK_LEAN ? 1 : near < 0.5 - BOOK_LEAN ? -1 : 0,
  };
  let answers = null, snapMs = null, snapError = null;
  if (!o["no-snap"]) {
    const t = Date.now();
    stats.snapCalls++;
    try { answers = (await askSnap(state)).answers; } catch (e) { stats.snapErrors++; snapError = String(e?.message ?? e).slice(0, 200); }
    snapMs = Date.now() - t;
    stats.snapMs.push(snapMs);
    if (stats.snapMs.length > 200) stats.snapMs.shift();
    sides.snap = answers ? ({ long: 1, short: -1, no_trade: 0 }[answers.action?.choice] ?? 0) : null;
  }
  const entry = await quote(c);
  // Snap's trade, if it made one, also goes to the demo exchange as a real market order.
  let demoTrade = null;
  if (demoOn && sides.snap && DEMO_RULES.has(u.s)) {
    try { demoTrade = await demoOpen(u.s, sides.snap, sides.snap > 0 ? entry.ask : entry.bid); } catch (e) { demoTrade = { error: String(e?.message ?? e).slice(0, 200) }; }
  }
  const trade = { id, c, entry, side: sides.snap ?? 0, demo: demoTrade };
  open.set(id, trade);
  log("events", { type: "entry", id, s: u.s, minute: iso(minute), cluster, ratios: u.r, sides, entry, demo: demoTrade, answers, snapMs, snapError, state });
  setTimeout(() => close(trade).catch((e) => log("health", { at: iso(), event: "exit_error", id, error: String(e?.message ?? e).slice(0, 200) })),
    Math.max(0, entry.t + HOLD - Date.now()));
}

async function close(trade) {
  if (!open.has(trade.id)) return;   // already closed at shutdown
  open.delete(trade.id);
  const { id, c, entry } = trade;
  const exit = await quote(c);
  // A funding payment inside the 30 minutes: longs pay the rate, shorts receive it.
  const funding = entry.nextFunding && entry.nextFunding > entry.t && entry.nextFunding <= exit.t ? entry.funding ?? 0 : 0;
  const long = exit.bid / entry.ask - 1 - 2 * FEE - funding;
  const short = 1 - exit.ask / entry.bid - 2 * FEE + funding;
  let demoExit = null;
  if (trade.demo?.orderId && +trade.demo.qty > 0) {
    try {
      demoExit = await demoClose(c.s, trade.side, trade.demo.qty);
      const qty = +trade.demo.qty;
      demoExit.pnlUsd = round(trade.side * (demoExit.avgPrice - trade.demo.avgPrice) * qty - FEE * (demoExit.avgPrice + trade.demo.avgPrice) * qty - trade.side * funding * trade.demo.avgPrice * qty, 4);
    } catch (e) { demoExit = { error: String(e?.message ?? e).slice(0, 200) }; }
  }
  log("events", { type: "exit", id, s: c.s, exit, long: round(long, 6), short: round(short, 6),
    up: exit.bid + exit.ask > entry.bid + entry.ask, funding, demo: demoExit });
}

function scheduleMinute() {
  const now = Date.now();
  const next = Math.floor(now / 60_000) * 60_000 + 63_000;
  setTimeout(async () => {
    try { await onMinute(next - 63_000); } catch (e) { log("health", { at: iso(), event: "minute_error", error: String(e?.message ?? e).slice(0, 200) }); }
    if (Date.now() > END && open.size === 0) return shutdown("done");
    scheduleMinute();
  }, next - now);
}
async function shutdown(why) {
  if (stopping) return;
  stopping = true;
  log("health", { at: iso(), event: "stop", why, triggers: stats.triggers, snapCalls: stats.snapCalls, snapErrors: stats.snapErrors, open: open.size });
  // Close what's still open: on paper as at a normal exit, and any demo position with it.
  await Promise.allSettled([...open.values()].map((t) => close(t)));
  if (demoOn) {
    const wallet = await demo("GET", "/fapi/v3/account").then((a) => ({ wallet: +a.totalWalletBalance, unrealized: +a.totalUnrealizedProfit }),
      (e) => ({ error: String(e?.message ?? e).slice(0, 200) }));
    log("health", { at: iso(), event: "demo_wallet", ...wallet });
  }
  for (const f of Object.values(ws)) try { f.socket?.close(); } catch {}
  setTimeout(() => process.exit(0), 500);
}
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));
setTimeout(() => shutdown("time limit"), END - Date.now() + HOLD + 10 * 60_000);
scheduleMinute();
console.log(`${iso()} watching ${COINS.length} perpetuals, logging to ${relative(process.cwd(), OUT) || "."}`);
