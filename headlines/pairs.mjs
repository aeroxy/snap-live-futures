#!/usr/bin/env node
// Turns the saved headlines into the test's headline-coin pairs: which of the run's 50 coins a
// headline names (by the title rules in coins.json), whether it falls inside the recorded run,
// and the minute its trade would open. It reads only the run's minute times, no prices: what
// happened after each headline is the scorer's business.
//
//   node headlines/pairs.mjs [<run folder>]     default runs/2026-12-09T08-46-12

import { readFileSync, writeFileSync } from "node:fs";

const HERE = new URL(".", import.meta.url);
const RUN = new URL(`../${process.argv[2] ?? "runs/2026-12-09T08-46-12"}/`, HERE);
const DELAY = 15 * 60_000;     // a trade opens 15 minutes after the headline's published time
const STATE_MINUTES = 30;      // Snap sees the market's last 30 minutes up to the entry
const HOLDS = [60, 240, 1440]; // minutes

const iso = (t) => new Date(t).toISOString();
const lines = (u) => readFileSync(u, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const { coins, context_words, ignore_titles } = JSON.parse(readFileSync(new URL("coins.json", HERE)));
const headlines = lines(new URL("data/headlines.jsonl", HERE));
const capped = new Set(lines(new URL("data/queries.jsonl", HERE)).filter((q) => q.capped).map((q) => q.search));
const minutes = lines(new URL("minutes.jsonl", RUN)).map((r) => Date.parse(r.minute));
const first = minutes[0], last = minutes.at(-1);

// A name matches in any case, a ticker only as written (a leading $ is fine), both as whole words.
// The *_ctx ones count only when the title also has a crypto word.
const context = new RegExp(`(?<![A-Za-z0-9])(?:${context_words.map(esc).join("|")})(?![A-Za-z0-9])`, "i");
const ignored = ignore_titles.map((r) => new RegExp(r, "i"));
const name = (p) => new RegExp(`(?<![A-Za-z0-9])${esc(p)}(?![A-Za-z0-9])`, "i");
const ticker = (p) => new RegExp(`(?<![A-Za-z0-9$])\\$?${esc(p)}(?![A-Za-z0-9])`);
const rules = coins.map(({ symbol, title: t }) => {
  const plain = [...(t.names ?? []).map(name), ...(t.tickers ?? []).map(ticker)];
  const needContext = [...(t.names_ctx ?? []).map(name), ...(t.tickers_ctx ?? []).map(ticker)];
  const exclude = (t.exclude ?? []).map((p) => new RegExp(name(p).source, "gi"));
  return {
    symbol,
    test(title) {
      const s = exclude.reduce((x, e) => x.replace(e, " "), title);
      return plain.some((r) => r.test(s)) || (needContext.some((r) => r.test(s)) && context.test(s));
    },
  };
});
const clean = (title) => title.replace(/\s*\S*(?:\.\.\.|…)\s*$/, "");   // a last word cut off by the outlet or Google
const norm = (t) => t.toLowerCase().replace(/[^a-z0-9$]+/g, " ").trim();

const dropped = { date_only: 0, not_news: 0, no_coin: 0, before_window: 0, after_window: 0, duplicate: 0 };
const pairs = new Map();   // coin + normalized title -> pair, keeping the earliest
for (const h of headlines) {
  const published = Date.parse(h.published);
  if (h.feed === "google" && h.published.endsWith("T08:00:00.000Z")) { dropped.date_only++; continue; }   // Google's stamp for "this day", no time
  if (ignored.some((r) => r.test(h.title))) { dropped.not_news++; continue; }
  const hits = rules.filter((r) => r.test(clean(h.title)));
  if (!hits.length) { dropped.no_coin++; continue; }
  const entry = Math.ceil((published + DELAY) / 60_000) * 60_000 - 60_000;   // the minute row that ends at or after the entry time
  if (entry < first + (STATE_MINUTES - 1) * 60_000) { dropped.before_window++; continue; }
  if (entry > last) { dropped.after_window++; continue; }
  for (const { symbol } of hits) {
    const key = `${symbol}\n${norm(h.title)}`;
    const pair = {
      pair: `${h.id}-${symbol}`, headline: h.id, coin: symbol, title: h.title, outlet: h.outlet, feed: h.feed, link: h.link,
      published: h.published, entry_minute: iso(entry),
      holds_recorded: HOLDS.filter((m) => entry + m * 60_000 <= last),
      ranked_only: h.found_by.every((q) => capped.has(q)),
    };
    const old = pairs.get(key);
    if (old) { dropped.duplicate++; if (published < Date.parse(old.published)) pairs.set(key, pair); continue; }
    pairs.set(key, pair);
  }
}

const all = [...pairs.values()].sort((a, b) => a.published.localeCompare(b.published) || a.pair.localeCompare(b.pair));
writeFileSync(new URL("data/pairs.jsonl", HERE), all.map((p) => JSON.stringify(p)).join("\n") + "\n");
const count = (f) => all.reduce((m, p) => ((m[f(p)] = (m[f(p)] ?? 0) + 1), m), {});
const primary = all.filter((p) => p.holds_recorded.includes(60) && !p.ranked_only);
console.log(`run minutes ${iso(first)} to ${iso(last)}`);
console.log(`${headlines.length} headlines -> ${all.length} pairs; dropped ${JSON.stringify(dropped)}`);
console.log(`primary set (1h exit recorded, not ranked-only): ${primary.length} pairs; ranked-only ${all.filter((p) => p.ranked_only).length}`);
console.log("by feed:", JSON.stringify(count((p) => p.feed)));
console.log("by coin:", JSON.stringify(Object.fromEntries(Object.entries(count((p) => p.coin)).sort((a, b) => b[1] - a[1]))));
