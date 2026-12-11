#!/usr/bin/env node
// Saves the headlines the headline test reads, before Snap sees any of them.
//
// Google News: one search per coin and day. Google's day filter runs on US Pacific days,
// 08:00 to 08:00 UTC. A search that fills Google's 100-item cap is a ranked sample, so for
// 9 and 10 December it is also split by outlet. Binance: the first page of every
// announcement catalog. Cointelegraph: its RSS feed now, plus any earlier copies of it
// saved in data/ as cointelegraph-<fetch time>.xml.
//
// Writes data/headlines.jsonl (one line per headline, with every search that found it),
// data/queries.jsonl (one line per request) and data/raw.jsonl.gz (every response body).
//
//   node headlines/collect.mjs

import { readFileSync, writeFileSync, readdirSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";

const HERE = new URL(".", import.meta.url);
const DATA = new URL("data/", HERE);
const { coins } = JSON.parse(readFileSync(new URL("coins.json", HERE)));

const DAYS = ["2026-12-08", "2026-12-09", "2026-12-10"];
const SPLIT_DAYS = new Set(["2026-12-09", "2026-12-10"]);
const CAP = 100;
const OUTLETS = ["coindesk.com", "cointelegraph.com", "theblock.co", "decrypt.co", "blockworks.co", "dlnews.com",
  "bloomberg.com", "reuters.com", "cnbc.com", "forbes.com", "fortune.com", "finance.yahoo.com", "investing.com",
  "fxstreet.com", "crypto.news", "cryptoslate.com", "beincrypto.com", "u.today", "coingape.com", "ambcrypto.com",
  "bitcoinist.com", "newsbtc.com", "cryptopotato.com", "coinpedia.org", "thecryptobasic.com", "cryptonews.com",
  "cryptopolitan.com", "news.bitcoin.com", "benzinga.com", "barrons.com"];
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10.15; rv:130.0) Gecko/20100101 Firefox/130.0";
const PAUSE = 1_200;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (t = Date.now()) => new Date(t).toISOString();
const id = (...parts) => createHash("sha1").update(parts.join("\n")).digest("hex").slice(0, 12);
const nextDay = (d) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
const unescape = (s) => s.replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, "$1")
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(+d))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim();

const raw = [];
const queries = [];
const headlines = new Map();   // id -> headline

async function get(url, accept) {
  for (let attempt = 0; ; attempt++) {
    let status = 0, body = "";
    try {
      const res = await fetch(url, { headers: { "User-Agent": UA, Accept: accept, "Accept-Language": "en-US,en;q=0.9" }, signal: AbortSignal.timeout(30_000) });
      status = res.status;
      body = await res.text();
      if (res.ok) {
        raw.push({ url, fetched_at: iso(), status, body });
        return body;
      }
    } catch (e) { body = String(e?.message ?? e); }
    if (attempt >= 3 || (status && status < 500 && status !== 429)) throw new Error(`HTTP ${status} for ${url}: ${body.slice(0, 160)}`);
    await sleep(10_000 * 2 ** attempt);
  }
}

function file(h, foundBy) {
  const old = headlines.get(h.id);
  if (old) { if (!old.found_by.includes(foundBy)) old.found_by.push(foundBy); return; }
  headlines.set(h.id, { ...h, first_fetched_at: iso(), found_by: [foundBy] });
}

function rssItems(xml) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(([, it]) => {
    const tag = (n) => { const m = it.match(new RegExp(`<${n}(?:\\s[^>]*)?>([\\s\\S]*?)</${n}>`)); return m ? unescape(m[1]) : null; };
    return { tag, sourceUrl: it.match(/<source url="([^"]*)"/)?.[1] ?? null };
  });
}

async function google(q, day, label) {
  const search = `${q} after:${day} before:${nextDay(day)}`;
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(search)}&hl=en-US&gl=US&ceid=US:en`;
  const xml = await get(url, "application/rss+xml, application/xml;q=0.9, */*;q=0.8");
  if (!xml.includes("<rss")) throw new Error(`Google News sent something other than RSS for "${search}": ${xml.slice(0, 160)}`);
  const items = rssItems(xml);
  for (const { tag, sourceUrl } of items) {
    const outlet = tag("source") ?? "";
    let title = tag("title") ?? "";
    if (outlet && title.endsWith(` - ${outlet}`)) title = title.slice(0, -(outlet.length + 3));
    const link = tag("link") ?? "";
    file({ id: id("google", link), feed: "google", title, outlet, outlet_url: sourceUrl, link, published: iso(Date.parse(tag("pubDate"))) }, search);
  }
  queries.push({ feed: "google", coin: label, day, search, url, fetched_at: iso(), items: items.length, capped: items.length >= CAP });
  await sleep(PAUSE);
  return items.length;
}

// Google News: every coin's searches for every day, then the capped ones again by outlet.
const capped = [];
for (const day of DAYS) {
  for (const c of coins) {
    for (const q of c.searches) {
      const n = await google(q, day, c.symbol);
      if (n >= CAP && SPLIT_DAYS.has(day)) capped.push({ q, day, symbol: c.symbol });
    }
  }
  console.log(`${day}: ${queries.length} searches so far, ${headlines.size} headlines, ${capped.length} capped searches to split`);
}
for (const { q, day, symbol } of capped) {
  for (const site of OUTLETS) await google(`${q} site:${site}`, day, symbol);
  console.log(`split "${q}" on ${day} by ${OUTLETS.length} outlets: ${headlines.size} headlines`);
}

// Binance: the first page of every announcement catalog reaches back past 8 December.
{
  const url = "https://www.binance.com/bapi/composite/v1/public/cms/article/list/query?type=1&pageNo=1&pageSize=50";
  const body = JSON.parse(await get(url, "application/json"));
  let n = 0;
  for (const cat of body.data?.catalogs ?? []) {
    for (const a of cat.articles ?? []) {
      n++;
      file({ id: id("binance", a.code), feed: "binance", title: a.title, outlet: `Binance (${cat.catalogName})`, outlet_url: "https://www.binance.com",
        link: `https://www.binance.com/en/support/announcement/${a.code}`, published: iso(a.releaseDate) }, `binance catalog ${cat.catalogId}`);
    }
  }
  queries.push({ feed: "binance", url, fetched_at: iso(), items: n });
}

// Cointelegraph: the feed now, and any earlier copies saved by hand.
{
  const url = "https://cointelegraph.com/rss";
  const copies = [{ label: `cointelegraph feed fetched ${iso()}`, xml: await get(url, "application/rss+xml, */*;q=0.8") }];
  for (const f of readdirSync(DATA).filter((f) => /^cointelegraph-.*\.xml$/.test(f)).sort()) {
    copies.push({ label: `cointelegraph feed fetched ${f.slice(14, -4)}`, xml: readFileSync(new URL(f, DATA), "utf8") });
  }
  for (const { label, xml } of copies) {
    const items = rssItems(xml);
    for (const { tag } of items) {
      const link = (tag("link") ?? "").replace(/\?utm_.*$/, "");
      file({ id: id("cointelegraph", link), feed: "cointelegraph", title: tag("title") ?? "", outlet: "Cointelegraph", outlet_url: "https://cointelegraph.com",
        link, published: iso(Date.parse(tag("pubDate"))) }, label);
    }
    queries.push({ feed: "cointelegraph", label, items: items.length });
  }
}

const all = [...headlines.values()].sort((a, b) => a.published.localeCompare(b.published) || a.id.localeCompare(b.id));
writeFileSync(new URL("headlines.jsonl", DATA), all.map((h) => JSON.stringify(h)).join("\n") + "\n");
writeFileSync(new URL("queries.jsonl", DATA), queries.map((q) => JSON.stringify(q)).join("\n") + "\n");
writeFileSync(new URL("raw.jsonl.gz", DATA), gzipSync(raw.map((r) => JSON.stringify(r)).join("\n") + "\n"));
const byFeed = all.reduce((m, h) => ({ ...m, [h.feed]: (m[h.feed] ?? 0) + 1 }), {});
console.log(`done: ${all.length} headlines (${JSON.stringify(byFeed)}), ${queries.length} requests, ${queries.filter((q) => q.capped).length} capped searches`);
