#!/usr/bin/env node
// Scores a snap_live run against the rule its PLAN.md wrote down before it started. Works mid-run:
// only triggers whose 30 minutes have ended count.
//
//   node snap_live_score.mjs <run folder>
import { readFileSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const read = (f) => readFileSync(join(dir, f), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const run = JSON.parse(readFileSync(join(dir, "run.json"), "utf8"));
const rows = read("events.jsonl");
const exits = new Map(rows.filter((r) => r.type === "exit").map((r) => [r.id, r]));
const entries = rows.filter((r) => r.type === "entry");
const done = entries.filter((e) => exits.has(e.id)).map((e) => ({ ...e, out: exits.get(e.id) }));
const answered = done.filter((e) => e.sides.snap != null);

const pnl = (side, e) => (side > 0 ? e.out.long : side < 0 ? e.out.short : 0) * run.notional;
const sum = (a) => a.reduce((s, x) => s + x, 0);
const money = (x) => `${x < 0 ? "-" : "+"}$${Math.abs(x).toFixed(2)}`;

function strategy(name) {
  const results = answered.map((e) => ({ side: e.sides[name], p: pnl(e.sides[name], e), minute: e.minute }));
  const trades = results.filter((r) => r.side !== 0);
  return { name, total: sum(results.map((r) => r.p)), trades: trades.length, wins: trades.filter((r) => r.p > 0).length,
    perTrade: trades.length ? sum(trades.map((r) => r.p)) / trades.length : null, results };
}

// Seeded, so a rescore gives the same answer.
let seed = 20261209;
const rand = () => ((seed = (Math.imul(seed ^ (seed >>> 15), 1 | seed) + 0x6d2b79f5) | 0) >>> 0) / 4294967296;

const snap = strategy("snap");
const others = ["fade", "follow", "book", "never"].map(strategy);
console.log(`${dir}`);
console.log(`started ${run.started}, ${run.coins.length} coins, threshold ${run.threshold}x, hold ${run.holdMinutes} min, fee ${run.feeEachWay * 100}% each way`);
console.log(`triggers: ${entries.length} logged, ${done.length} closed, ${answered.length} answered by Snap and closed, ${entries.filter((e) => e.snapError).length} Snap errors`);
console.log(`clusters (minutes with at least one trigger): ${new Set(answered.map((e) => e.minute)).size}`);
if (!answered.length) process.exit(0);

console.log("\nstrategy   total      trades  wins   per trade");
for (const s of [snap, ...others]) {
  console.log(`${s.name.padEnd(9)}  ${money(s.total).padStart(9)}  ${String(s.trades).padStart(6)}  ${String(s.wins).padStart(4)}   ${s.perTrade == null ? "n/a" : money(s.perTrade)}`);
}
const choices = { long: 0, short: 0, no_trade: 0 };
for (const e of answered) choices[e.answers.action.choice] = (choices[e.answers.action.choice] ?? 0) + 1;
console.log(`\nSnap's choices: ${Object.entries(choices).map(([k, v]) => `${k} ${v}`).join(", ")}`);

// Random strategies: as many trades as Snap, on triggers chosen at random, in random directions.
let beaten = 0;
const N = 10_000;
if (snap.trades) {
  const idx = answered.map((_, i) => i);
  for (let n = 0; n < N; n++) {
    for (let k = 0; k < snap.trades; k++) {
      const j = k + Math.floor(rand() * (idx.length - k));
      [idx[k], idx[j]] = [idx[j], idx[k]];
    }
    const total = sum(idx.slice(0, snap.trades).map((i) => pnl(rand() < 0.5 ? 1 : -1, answered[i])));
    if (snap.total > total) beaten++;
  }
}

// Snap's per-trade mean, with an interval from resampling whole minutes.
const byMinute = new Map();
for (const r of snap.results.filter((r) => r.side !== 0)) byMinute.set(r.minute, [...(byMinute.get(r.minute) ?? []), r.p]);
const clusters = [...byMinute.values()];
let interval = null;
if (clusters.length >= 5) {
  const means = [];
  for (let n = 0; n < 5000; n++) {
    const pick = Array.from({ length: clusters.length }, () => clusters[Math.floor(rand() * clusters.length)]).flat();
    means.push(sum(pick) / pick.length);
  }
  means.sort((a, b) => a - b);
  interval = [means[Math.floor(0.025 * means.length)], means[Math.floor(0.975 * means.length)]];
}

// The 30-minute up/down forecast: AUC over triggers where the price moved.
const moved = answered.filter((e) => e.answers?.up_30m && e.out.long !== e.out.short);
const ps = moved.map((e) => e.answers.up_30m.noul), ups = moved.map((e) => e.out.up);
let auc = null;
const nUp = ups.filter(Boolean).length, nDown = ups.length - nUp;
if (nUp && nDown) {
  const pairs = ps.map((p, i) => [p, ups[i]]).sort((a, b) => a[0] - b[0]);
  let rankSum = 0;
  for (let i = 0; i < pairs.length;) {
    let j = i;
    while (j < pairs.length && pairs[j][0] === pairs[i][0]) j++;
    for (let k = i; k < j; k++) if (pairs[k][1]) rankSum += (i + 1 + j) / 2;
    i = j;
  }
  auc = (rankSum - (nUp * (nUp + 1)) / 2) / (nUp * nDown);
}

console.log(`\nrandom strategies (${N}, ${snap.trades} trades each): Snap beats ${(100 * beaten / N).toFixed(1)}%`);
console.log(`Snap per trade: ${snap.perTrade == null ? "n/a" : money(snap.perTrade)}${interval ? `, 95% interval ${money(interval[0])} to ${money(interval[1])} (by minute)` : ""}`);
console.log(`30-minute forecast AUC: ${auc == null ? "n/a" : auc.toFixed(3)} over ${moved.length} triggers`);

const beatsRules = others.filter((s) => s.name !== "never").every((s) => snap.total > s.total);
const pass = beatsRules && snap.trades > 0 && beaten / N >= 0.95;
console.log(`\nrule: beats fade, follow and the bid/ask rule: ${beatsRules ? "yes" : "no"}; beats 95% of random: ${snap.trades && beaten / N >= 0.95 ? "yes" : "no"}`);
console.log(`verdict so far: ${pass ? "PASS" : "FAIL"} (${answered.length} answered triggers)`);
