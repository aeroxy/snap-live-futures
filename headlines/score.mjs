#!/usr/bin/env node
// Scores the headline test by the rule in headlines/PLAN.md. Fills come from the run's recorded
// best bid and ask; exits after the recording ends use Binance's 1-minute candles, and funding
// payments use Binance's funding history. Both are fetched once and saved in data/, so a
// rescore needs no network.
//
//   node headlines/score.mjs

import { readFileSync, writeFileSync, existsSync } from "node:fs";

const HERE = new URL(".", import.meta.url);
const RUN = new URL("../runs/2026-12-09T08-46-12/", HERE);
const NOTIONAL = 1_000, FEE = 0.0005, N = 10_000;
const HOLDS = { "1h": 60, "4h": 240, "24h": 1440 };
const REST = "https://fapi.binance.com";

const lines = (u) => readFileSync(u, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const sum = (a) => a.reduce((s, x) => s + x, 0);
const money = (x) => (x == null ? "n/a" : `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`);
const median = (a) => { const s = [...a].sort((x, y) => x - y); return s.length ? s[Math.floor(s.length / 2)] : null; };
const iso = (t) => new Date(t).toISOString();

const pairs = lines(new URL("data/pairs.jsonl", HERE));
const answers = new Map();
for (const a of lines(new URL("data/answers.jsonl", HERE))) {
  const key = `${a.pair} ${a.variant}`;
  if (a.answers || !answers.has(key)) answers.set(key, a);   // a later success replaces an error
}
const rows = new Map(lines(new URL("minutes.jsonl", RUN)).map((r) => [Date.parse(r.minute), r.coins]));
const first = Math.min(...rows.keys()), last = Math.max(...rows.keys());
const coins = [...new Set(pairs.map((p) => p.coin))];
const spread = Object.fromEntries(coins.map((s) => [s, median([...rows.values()].map((r) => r[s]?.top?.spreadBps).filter((x) => x != null))]));

// Binance history, saved on first use.
async function rest(path, params) {
  const res = await fetch(`${REST}${path}?${new URLSearchParams(params)}`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`${path} ${res.status}: ${(await res.text()).slice(0, 160)}`);
  return res.json();
}
async function saved(file, build) {
  const u = new URL(`data/${file}`, HERE);
  if (existsSync(u)) return JSON.parse(readFileSync(u, "utf8"));
  const data = await build();
  writeFileSync(u, JSON.stringify(data));
  return data;
}
const candles = await saved("candles.json", async () => {
  const out = {};
  for (const s of coins) {
    out[s] = {};
    for (let t = first; t <= last + 25 * 3_600_000; ) {
      const ks = await rest("/fapi/v1/klines", { symbol: s, interval: "1m", startTime: t, limit: 1500 });
      if (!ks.length) break;
      for (const k of ks) out[s][k[0]] = +k[4];
      t = ks.at(-1)[0] + 60_000;
    }
  }
  return out;
});
const funding = await saved("funding.json", async () => {
  const out = {};
  for (const s of coins) out[s] = (await rest("/fapi/v1/fundingRate", { symbol: s, startTime: first, endTime: last + 25 * 3_600_000, limit: 1000 }))
    .map((f) => [f.fundingTime, +f.fundingRate]);
  return out;
});

// One pair at one hold: the returns of going long and short, and which way the price went.
function outcome(p, hold) {
  const m = Date.parse(p.entry_minute), e = rows.get(m)[p.coin];
  const x = m + HOLDS[hold] * 60_000, recorded = rows.get(x)?.[p.coin]?.top;
  let bid, ask;
  if (recorded) ({ bid, ask } = recorded);
  else {
    const close = candles[p.coin][x];
    if (close == null) return null;
    bid = close * (1 - spread[p.coin] / 2e4);
    ask = close * (1 + spread[p.coin] / 2e4);
  }
  const fund = sum(funding[p.coin].filter(([t]) => t > m + 60_000 && t <= x + 60_000).map(([, r]) => r));   // longs pay the rate, shorts receive it
  const before = rows.get(Math.floor(Date.parse(p.published) / 60_000) * 60_000 - 60_000)?.[p.coin]?.top;
  const mid = (q) => (q.bid + q.ask) / 2;
  return {
    long: bid / e.top.ask - 1 - 2 * FEE - fund,
    short: 1 - ask / e.top.bid - 2 * FEE + fund,
    up: mid({ bid, ask }) === mid(e.top) ? null : mid({ bid, ask }) > mid(e.top),
    reaction: before ? Math.sign(mid(e.top) - mid(before)) : 0,
    book: e.book?.near?.share == null ? 0 : e.book.near.share > 0.55 ? 1 : e.book.near.share < 0.45 ? -1 : 0,
    hour: iso(m).slice(0, 13),
  };
}
const SIDE = { long: 1, short: -1, no_trade: 0 };
const snapSide = (p, v, hold) => SIDE[answers.get(`${p.pair} ${v}`)?.answers?.[`action_${hold}`]?.choice] ?? 0;
const pnl = (side, o) => (side > 0 ? o.long : side < 0 ? o.short : 0) * NOTIONAL;

let seed = 20261211;
const rand = () => ((seed = (Math.imul(seed ^ (seed >>> 15), 1 | seed) + 0x6d2b79f5) | 0) >>> 0) / 4294967296;

function score(label, set, hold, deciding) {
  const items = set.map((p) => ({ p, o: outcome(p, hold) })).filter((x) => x.o);
  if (!items.length) { console.log(`\n== ${label}: no pairs`); return; }
  const strategies = {
    "Snap B": (x) => snapSide(x.p, "B", hold), "Snap A": (x) => snapSide(x.p, "A", hold),
    "always long": () => 1, "always short": () => -1, follow: (x) => x.o.reaction, fade: (x) => -x.o.reaction, "bid/ask rule": (x) => x.o.book,
  };
  const results = Object.fromEntries(Object.entries(strategies).map(([name, f]) => {
    const r = items.map((x) => ({ side: f(x), p: pnl(f(x), x.o), hour: x.o.hour }));
    const trades = r.filter((t) => t.side !== 0);
    return [name, { r, total: sum(r.map((t) => t.p)), trades: trades.length, wins: trades.filter((t) => t.p > 0).length }];
  }));
  console.log(`\n== ${label}: ${items.length} pairs, ${new Set(items.map((x) => x.o.hour)).size} hours`);
  console.log("strategy        total      trades  wins   per trade");
  for (const [name, s] of Object.entries(results)) {
    console.log(`${name.padEnd(14)}  ${money(s.total).padStart(9)}  ${String(s.trades).padStart(6)}  ${String(s.wins).padStart(4)}   ${s.trades ? money(s.total / s.trades) : "n/a"}`);
  }
  for (const v of ["B", "A"]) {
    const s = results[`Snap ${v}`];
    let beaten = 0;
    if (s.trades) {
      const idx = items.map((_, i) => i);
      for (let n = 0; n < N; n++) {
        for (let k = 0; k < s.trades; k++) { const j = k + Math.floor(rand() * (idx.length - k)); [idx[k], idx[j]] = [idx[j], idx[k]]; }
        if (s.total > sum(idx.slice(0, s.trades).map((i) => pnl(rand() < 0.5 ? 1 : -1, items[i].o)))) beaten++;
      }
    }
    const baselines = ["always long", "always short", "follow", "fade", "bid/ask rule"];
    const beatsAll = baselines.every((b) => s.total > results[b].total);
    const moved = items.filter((x) => x.o.up != null && answers.get(`${x.p.pair} ${v}`)?.answers?.[`up_${hold}`]);
    const ps = moved.map((x) => answers.get(`${x.p.pair} ${v}`).answers[`up_${hold}`].noul), ups = moved.map((x) => x.o.up);
    const followed = s.r.filter((t, i) => t.side !== 0 && items[i].o.reaction !== 0);
    console.log(`Snap ${v}: beats ${baselines.filter((b) => s.total > results[b].total).length} of ${baselines.length} simple rules; beats ${(100 * beaten / N).toFixed(1)}% of ${N} random strategies; ` +
      `per trade ${s.trades ? money(s.total / s.trades) : "n/a"} ${interval(s.r.filter((t) => t.side !== 0))}; AUC ${auc(ps, ups)} over ${moved.length}; ` +
      `${followed.filter((t, i) => t.side === items[s.r.indexOf(t)].o.reaction).length} of ${followed.length} trades went with the reaction`);
    if (deciding && v === "B") {
      console.log(`  rule 1 (beats always long, always short, follow, fade and the bid/ask rule): ${beatsAll ? "met" : "not met"}`);
      console.log(`  rule 2 (beats at least 95% of random strategies): ${beaten / N >= 0.95 ? "met" : "not met"}`);
      console.log(`  VERDICT: ${beatsAll && beaten / N >= 0.95 ? "PASS" : "FAIL"}`);
    }
  }
  // B minus A, resampling whole hours.
  const diff = new Map();
  results["Snap B"].r.forEach((t, i) => diff.set(t.hour, (diff.get(t.hour) ?? 0) + t.p - results["Snap A"].r[i].p));
  const hours = [...diff.values()], draws = [];
  for (let n = 0; n < 5000; n++) draws.push(sum(Array.from({ length: hours.length }, () => hours[Math.floor(rand() * hours.length)])));
  draws.sort((a, b) => a - b);
  console.log(`B minus A: ${money(sum(hours))} (95% interval ${money(draws[125])} to ${money(draws[4875])}, resampling whole hours)`);
}

// Per-trade mean with a 95% interval that resamples whole hours of entries.
function interval(trades) {
  const byHour = new Map();
  for (const t of trades) byHour.set(t.hour, [...(byHour.get(t.hour) ?? []), t.p]);
  const groups = [...byHour.values()];
  if (groups.length < 5) return "(too few hours for an interval)";
  const means = [];
  for (let n = 0; n < 5000; n++) { const pick = Array.from({ length: groups.length }, () => groups[Math.floor(rand() * groups.length)]).flat(); means.push(sum(pick) / pick.length); }
  means.sort((a, b) => a - b);
  return `(95% interval ${money(means[125])} to ${money(means[4875])})`;
}
function auc(ps, ups) {
  const nUp = ups.filter(Boolean).length, nDown = ups.length - nUp;
  if (!nUp || !nDown) return "n/a";
  const order = ps.map((p, i) => [p, ups[i]]).sort((a, b) => a[0] - b[0]);
  let rankSum = 0;
  for (let i = 0; i < order.length; ) {
    let j = i; while (j < order.length && order[j][0] === order[i][0]) j++;
    const rank = (i + 1 + j) / 2;
    for (let k = i; k < j; k++) if (order[k][1]) rankSum += rank;
    i = j;
  }
  return ((rankSum - (nUp * (nUp + 1)) / 2) / (nUp * nDown)).toFixed(3);
}

const errors = [...answers.values()].filter((a) => !a.answers).length;
console.log(`${pairs.length} pairs, ${answers.size} Snap requests, ${errors} unanswered (counted as no trade)`);
const ranked = pairs.filter((p) => p.ranked_only), kept = pairs.filter((p) => !p.ranked_only);
score("DECIDING: variant B, 1-hour hold, 1-hour exit recorded, not ranked-only", kept.filter((p) => p.holds_recorded.includes(60)), "1h", true);
score("4-hour hold, not ranked-only", kept, "4h", false);
score("24-hour hold, not ranked-only", kept, "24h", false);
score("ranked-only pairs, 1-hour hold", ranked.filter((p) => p.holds_recorded.includes(60)), "1h", false);
