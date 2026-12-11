#!/usr/bin/env node
// Asks Snap 1.3 about every headline-coin pair twice, in separate requests:
//   A: the headline alone;
//   B: the headline plus the market data recorded at the entry minute, in the form the
//      perpetuals test showed Snap (the coin's last 30 minutes, its book, positioning and open
//      interest, BTC's last 30 minutes, the market's last 5 minutes).
// Both see the same trade terms and the same questions: long, short or no trade for 1 hour,
// 4 hours and 24 hours, and the chance the price is higher at each. Nothing after the entry
// minute is read. Writes data/answers.jsonl, one line per pair and variant, and carries on
// from where it stopped when run again.
//
//   node headlines/ask.mjs [--concurrency 4] [--limit <pairs>] [--dry <pair id>]

import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { parseArgs } from "node:util";

const HERE = new URL(".", import.meta.url);
const ROOT = new URL("../", HERE);
const RUN = new URL("runs/2026-12-09T08-46-12/", ROOT);
const OUT = new URL("data/answers.jsonl", HERE);
const SNAP = "https://api.subq.ai/v1/systemone";
const MODEL = "subq-snap-1.3";
const NOTIONAL = 1_000, FEE = 0.0005, DELAY_MINUTES = 15;
const { values: o } = parseArgs({ options: { concurrency: { type: "string", default: "4" }, limit: { type: "string" }, dry: { type: "string" } } });

const lines = (u) => readFileSync(u, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const iso = (t) => new Date(t).toISOString();
const hm = (t) => iso(t).slice(11, 16);
const stamp = (t) => iso(t).slice(0, 16).replace("T", " ");
const round = (x, d) => (x == null || !Number.isFinite(x) ? null : +x.toFixed(d));
const pct = (x, d = 3) => (x == null ? null : round(x * 100, d));

const names = Object.fromEntries(JSON.parse(readFileSync(new URL("coins.json", HERE))).coins.map((c) => [c.symbol, c.name]));
const pairs = lines(new URL("data/pairs.jsonl", HERE));
const rows = new Map(lines(new URL("minutes.jsonl", RUN)).map((r) => [Date.parse(r.minute), r.coins]));
const COINS = Object.keys(rows.values().next().value);
const marketLiq = new Map();   // minute -> liquidations over every symbol
for (const x of lines(new URL("liquidations.jsonl", RUN))) {
  const m = Math.floor(x.t / 60_000) * 60_000, v = marketLiq.get(m) ?? { long: 0, short: 0 };
  v[x.side] += x.usd;
  marketLiq.set(m, v);
}

const TERMS = `A paper trade on this perpetual future: $${NOTIONAL.toLocaleString("en-US")}, long or short, opened now, ${DELAY_MINUTES} minutes after the headline was published, at the best ask (long) or bid (short), and closed automatically at the best bid or ask after the time each question names. The fee is ${FEE * 100}% each way, 0.1% for the round trip, so a trade only pays if the price moves more than about 0.1% its way. Doing nothing is free.`;
const HOLDS = [["1h", "hour"], ["4h", "4 hours"], ["24h", "24 hours"]];
const questions = (given) => Object.fromEntries(HOLDS.flatMap(([k, span]) => [
  [`action_${k}`, {
    type: "choice",
    instructions: `A news headline about this coin was published (see headline). Given ${given}, what should be done now, for the next ${span}?`,
    criteria: {
      long: `Go long $1,000 now: over the next ${span} the price is likely to rise by more than the 0.1% round-trip fee.`,
      short: `Go short $1,000 now: over the next ${span} the price is likely to fall by more than the 0.1% round-trip fee.`,
      no_trade: "Do nothing: no clear edge after the fee, or the headline doesn't say which way the price will go.",
    },
  }],
  [`up_${k}`, { type: "noul", instructions: `Will this coin's price be higher ${span === "hour" ? "1 hour" : span} from now than it is now?` }],
]));
const QUESTIONS = {
  A: questions("the headline and the trade terms"),
  B: questions("the headline, the coin's last 30 minutes, the wider market and the trade terms"),
};

const ROW_COLUMNS = ["minute_utc", "price_change_pct", "volume_vs_usual", "taker_buy_share", "long_liqs_usd", "short_liqs_usd",
  "open_interest_change_pct", "bid_share_within_0.1pct", "book_usd_within_0.1pct"];
const rowView = (m, f) => [hm(m), f.ret, f.volX, f.takerBuy, f.liqLong, f.liqShort, f.doi, f.book?.near?.share ?? null,
  f.book ? f.book.near.bid + f.book.near.ask : null];
const span = (end, n) => Array.from({ length: n }, (_, i) => end - (n - 1 - i) * 60_000).filter((m) => rows.has(m));

function states(p) {
  const entry = Date.parse(p.entry_minute);
  const head = {
    coin: `${p.coin} perpetual future on Binance (${names[p.coin]})`,
    headline: { title: p.title, source: p.outlet, published_utc: stamp(Date.parse(p.published)) },
    now_utc: stamp(entry + 60_000),
  };
  const f = rows.get(entry)[p.coin];
  const last30 = span(entry, 30), last5 = span(entry, 5);
  const fiveMinutes = COINS.map((s) => last5.reduce((x, m) => x * (1 + (rows.get(m)[s]?.ret ?? 0) / 100), 1) - 1);
  const liq5 = last5.reduce((t, m) => { const v = marketLiq.get(m); return v ? { long: t.long + v.long, short: t.short + v.short } : t; }, { long: 0, short: 0 });
  return {
    A: { ...head, trade_terms: TERMS },
    B: {
      ...head,
      last_30_minutes: { columns: ROW_COLUMNS, rows: last30.map((m) => rowView(m, rows.get(m)[p.coin])) },
      now: {
        price: (f.top.bid + f.top.ask) / 2,
        spread_bps: f.top.spreadBps,
        funding_rate_8h_pct: pct(f.funding, 4),
        bid_share_within_0_1pct: f.book?.near.share ?? null,
        bid_share_within_0_5pct: f.book?.wide.share ?? null,
        book_usd_within_0_5pct: f.book ? f.book.wide.bid + f.book.wide.ask : null,
        book_within_0_5pct_is_partial: f.book?.wide.partial ?? null,
        top_5_levels_bid_share: f.top.share5 ?? null,
        long_short_account_ratio: f.ls?.accounts ?? null,
        top_trader_long_short_position_ratio: f.ls?.topPositions ?? null,
        open_interest_usd: f.oiUsd,
      },
      btc_last_30_minutes: p.coin === "BTCUSDT" ? "this coin is BTC" : {
        columns: ["minute_utc", "price_change_pct", "long_liqs_usd", "short_liqs_usd"],
        rows: last30.map((m) => { const b = rows.get(m).BTCUSDT; return [hm(m), b.ret, b.liqLong, b.liqShort]; }),
      },
      market_last_5_minutes: {
        coins_up: fiveMinutes.filter((x) => x > 0).length,
        coins_down: fiveMinutes.filter((x) => x < 0).length,
        long_liqs_usd_all_symbols: Math.round(liq5.long),
        short_liqs_usd_all_symbols: Math.round(liq5.short),
      },
      trade_terms: TERMS,
    },
  };
}

if (o.dry) {
  const p = pairs.find((x) => x.pair === o.dry) ?? pairs[0];
  const s = states(p);
  console.log(JSON.stringify({ pair: p.pair, A: { state: s.A, questions: QUESTIONS.A }, B: { state: s.B } }, null, 1));
  process.exit(0);
}

process.loadEnvFile(process.env.ENV_FILE ?? new URL(".env", ROOT));
async function ask(state, questions) {
  for (let attempt = 0; ; attempt++) {
    let status = 0, text = "";
    try {
      const res = await fetch(SNAP, {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.SUBQ_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ model: MODEL, state, questions }),
        signal: AbortSignal.timeout(60_000),
      });
      if (res.ok) return (await res.json()).answers;
      status = res.status;
      text = (await res.text()).slice(0, 160);
    } catch (e) { text = String(e?.message ?? e); }
    if ((status && status !== 429 && status < 500) || attempt >= 2) throw new Error(`snap ${status}: ${text}`);
    await new Promise((r) => setTimeout(r, 1000 * 2 ** attempt + Math.random() * 500));
  }
}

const done = new Set(existsSync(OUT) ? lines(OUT).filter((a) => a.answers).map((a) => `${a.pair} ${a.variant}`) : []);
const todo = pairs.slice(0, o.limit ? +o.limit : undefined).flatMap((p) => ["A", "B"].map((v) => ({ p, v }))).filter(({ p, v }) => !done.has(`${p.pair} ${v}`));
console.log(`${todo.length} requests to make (${done.size} already answered)`);
let next = 0, errors = 0;
await Promise.all(Array.from({ length: +o.concurrency }, async () => {
  while (next < todo.length) {
    const { p, v } = todo[next++];
    const state = states(p)[v], t = Date.now();
    let answers = null, error = null;
    try { answers = await ask(state, QUESTIONS[v]); } catch (e) { error = String(e?.message ?? e).slice(0, 200); errors++; }
    appendFileSync(OUT, JSON.stringify({ pair: p.pair, variant: v, model: MODEL, asked_at: iso(t), ms: Date.now() - t, answers, error, state }) + "\n");
    if (next % 100 === 0) console.log(`${next} of ${todo.length}, ${errors} errors`);
  }
}));
console.log(`done, ${errors} errors`);
