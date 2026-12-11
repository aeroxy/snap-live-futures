# Snap 1.3 headline test, rule decided before Snap sees a headline

Written on 11 December 2026. Snap 1.3 had not been asked about any of these headlines yet, and no
price after any of them had been looked at.

## The question

Can Snap 1.3 trade the news, and does the market data from the perpetuals test help it?

The headlines are those published during the clean 24-hour run in
[`runs/2026-12-09T08-46-12`](../runs/2026-12-09T08-46-12), from 08:46 UTC on 9 December to 09:16
UTC on 10 December, that name one of its 50 coins. That run recorded every coin's order book,
liquidations, open interest and positioning each minute, live. None of that can be fetched
afterwards, which is why this test uses that day.

Snap 1.3 became SubQ's default decision model on 7 December 2026, before every headline here, so
none of them can be in what it learned from.

Each headline-coin pair is asked twice, in separate requests:

- **A, the headline alone.** No prices.
- **B, the headline plus the market data recorded at the entry minute,** as the perpetuals test
  showed it:
  - the coin's last 30 minutes: price, volume, taker buys, liquidations, open interest and the
    book near the price
  - its order book, funding and long/short ratios at that minute
  - BTC's last 30 minutes, and the whole market's last 5 minutes

  It is rebuilt from the run's minute log. The one thing missing is the minutes to the next
  funding, which the log didn't keep.

Both get the same trade terms and the same questions, in [`ask.mjs`](ask.mjs): long, short or no
trade for the next 1 hour, 4 hours and 24 hours, and the chance the price is higher at each.

## The headlines

[`collect.mjs`](collect.mjs) saved them on 11 December 2026 at 04:35–04:47 UTC, from three
sources:

- **Google News:** one search per coin and day, for 8, 9 and 10 December (Google's days run
  08:00 to 08:00 UTC). A search returns at most 100 headlines, so each search that hit 100 on 9 or
  10 December was run again for each of 30 news outlets.
- **Binance's announcements:** listings, delistings, news and activities.
- **Cointelegraph's feed:** fetched on 11 December, plus a copy fetched at 19:15 UTC on
  10 December.

That gave 7,801 headlines in [`data/headlines.jsonl`](data/headlines.jsonl), SHA-256
`f7b584337a443804b7899af3e39c576cd1315c99b39dc5b855a8938b21469379`.

[`pairs.mjs`](pairs.mjs) turned them into pairs, in [`data/pairs.jsonl`](data/pairs.jsonl)
(SHA-256 `02f05d007f4dc32d67e01f55367dc9f47262a326ffb6ab8f604af05427ea28aa`):

- **A headline is about a coin when its title names it,** by the rules in
  [`coins.json`](coins.json) (SHA-256 `35c6c87d4a45d42d12c3d57b0e1ae0b0af556ff8e0822a30d546c9c14b452d85`).
  - Names match in any case, and tickers only as written.
  - Tickers that are also ordinary words need a crypto word in the same title.
  - A headline that names two coins is a pair for each.
- **Duplicates are dropped:** of the same title for the same coin (ignoring case and punctuation),
  only the earliest is kept.
- **Headlines without a time are dropped.** Google stamps a headline it has no time for at 08:00
  UTC, its date only.
- **Pages that aren't news are dropped:** price quotes, currency converters, charts and betting
  odds, by the `ignore_titles` patterns in `coins.json`.
- **A title's last word is ignored when it was cut off** ("…6,000 feet of initia..."), so a
  truncated word can't name a coin.

The title rules were set after reading the titles they matched, and before any price after a
headline or any answer from Snap was seen.

Of the 7,801 headlines:

| Outcome | Headlines |
|---|---:|
| No time, only a date | 66 |
| Not news | 1,011 |
| Named none of the 50 coins | 3,700 |
| Entry outside the recording | 1,936 |
| **Kept** | **1,088** |

The 1,088 kept headlines gave 1,242 headline-coin pairs. Dropping 82 repeats of the same title for
the same coin leaves 1,160 pairs, from 1,019 headlines. They cover 35 of the 50 coins:

| Coin | Pairs |
|---|---:|
| BTC | 361 |
| ETH | 135 |
| SOL | 109 |
| XRP | 103 |
| HYPE | 55 |
| ONDO | 53 |
| All other coins | 344 |

797 of the pairs decide the result. They come from 693 headlines on 35 coins, with entries in every
hour from 09:15 UTC on 9 December to 08:15 UTC on 10 December. Of the other 363:

- 321 are ranked-only (below).
- 46 open too late for a 1-hour exit inside the recording.

(Four pairs are both.)

The raw responses are kept, but not in this repository, because they carry the feeds' article
teasers as well as the titles. Their SHA-256 hashes:

| File | SHA-256 |
|---|---|
| Every response, compressed | `75c9a65e555e0cb461da9848bf6b2a389e52a708fc17806a516501bc3774cb15` |
| The 10 December Cointelegraph copy | `f9f454425497facc6b734d5b654865ef9f9c5cb9886ba0ad74d5fb9cc921bf7e` |

## The trades

- **$1,000 a trade, 0.05% fee each way.** Funding is paid or received when a funding time falls
  inside the trade, from Binance's funding history, as in the perpetuals test.
- **A trade opens 15 minutes after the headline's published time.** That stands in for how long a
  headline takes to reach a trader.
  - It opens at the best ask (long) or bid (short) recorded at the end of the first minute that
    ends at or after that time.
  - The run recorded each minute's best bid and ask 3 seconds after the minute closed.
- **It closes 1 hour, 4 hours or 24 hours later,** at the best bid (long) or ask (short) recorded
  at the end of the minute the hold ends in.
  - When that is after the recording ends, it closes at Binance's 1-minute candle close, less
    (long) or plus (short) half the coin's median recorded spread.
- **A pair counts only when the 30 minutes before its entry are in the recording,** so entries
  start at 09:15 UTC on 9 December.
- **A request Snap still can't answer after three tries counts as no trade.** How many there were
  is reported.

## The rule

The verdict is decided on **variant B (headline plus market data) at the 1-hour hold**. It counts
every pair whose 1-hour exit is in the recording and that isn't "ranked-only" (below).

Snap passes if both hold:

1. Snap's total net P&L is higher than each of these, with no trade counting as $0:
   - always long
   - always short
   - following the reaction: trading the way the price moved between the headline's published
     time and the entry
   - fading the reaction
   - the bid/ask rule: long when the book within 0.1% of the price leans past 55% bids at the
     entry minute, short past 55% asks
2. Snap's total beats at least 95% of 10,000 random strategies. Each one trades as many of the same
   pairs as Snap did, chosen at random, in random directions.

**Ranked-only pairs are left out of the verdict.** Google ranks a search's results today, and a
search that returned 100 headlines is a sample of them. That sample may favour stories that
turned out to matter, so a headline found only by searches that returned 100 is scored separately.

[`score.mjs`](score.mjs) applies this rule.

## Reported, not deciding

- Variant A, on the same rule.
- B minus A: the difference between their totals, with a 95% interval that resamples whole hours of
  entries.
- The 4-hour and 24-hour holds, for both variants.
- For each variant and hold:
  - Snap's per-trade mean, with an interval that also resamples whole hours
  - its trade count and hit rate
  - the AUC of its up/down probability
  - how often its trades went the way of the reaction
- The ranked-only pairs, on their own.

## Limits

- **It's one day.** That's 24 hours of one market. A day can show a big effect, but not a small
  one.
- **Nobody saw these headlines live.**
  - The published times come from the outlets, through Google, Binance and Cointelegraph.
  - The 15-minute delay is a stand-in, not a measured time.
- **One story can be several pairs.** Many outlets rewrote the same story, so it is traded
  several times, minutes apart. The intervals resample whole hours to allow for that.
- **Fills are per minute.** They come from each minute's recorded best bid and ask, not the exact
  second.
- **The two earlier, stopped runs are not used.** One lasted 2 hours and the other 9 minutes.

## Order of work

1. This plan, the scripts and the saved headlines and pairs are committed and pushed.
2. Only then is Snap asked about any headline (`node headlines/ask.mjs`).
3. Then it is scored (`node headlines/score.mjs`).
