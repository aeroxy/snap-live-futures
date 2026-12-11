# Snap 1.3 live futures test

A pre-registered, 24-hour live test of SubQ's Snap 1.3 trading Binance USDⓈ-M perpetual futures.

Each time one of the 50 busiest perpetuals had an unusual minute, Snap was asked whether to go long, go short or do nothing for the next 30 minutes, at $1,000 a trade. An unusual minute is one whose price move, liquidations or open-interest change was at least 4 times the coin's average over the past hour.

Every answer was scored on paper at the live best bid or ask, with a 0.05% fee each way. Simple rules were scored on the same moments. Snap's trades were also sent as real orders to Binance's futures demo exchange, which uses play money. The pass rule was committed and pushed before the run's first trigger.

**Verdict: fail.** Snap traded 211 of 947 times and lost $178.61 on paper. That is less than the simple rules lost, but it beat only 63.7% of random strategies, and the rule needed 95%. Not trading at all beat every strategy.

The full report, with charts: [aero.oops.wtf/p/snap-trading-perpetuals](https://aero.oops.wtf/p/snap-trading-perpetuals). An earlier test, about an hour of Snap deciding BTC trades every 2 seconds on paper, is at [aero.oops.wtf/p/snap-trading](https://aero.oops.wtf/p/snap-trading).

## Result

The clean run, 9 Dec 2026 08:46 UTC to 10 Dec 09:17 UTC. Paper results over all 947 triggers:

| Strategy | Total | Trades | Winners | Per trade |
|---|---:|---:|---:|---:|
| Never trade | $0.00 | 0 | 0 | |
| **Snap 1.3** | **−$178.61** | **211** | **101** | **−$0.85** |
| Bid/ask rule | −$1,002.49 | 653 | 296 | −$1.54 |
| Follow the move | −$1,199.73 | 935 | 432 | −$1.28 |
| Fade the move | −$1,234.17 | 935 | 410 | −$1.32 |

The rule, from [PLAN.md](runs/2026-12-09T08-46-12/PLAN.md):

1. Snap's total beats always fading the move, always following it, and the bid/ask rule: **met**.
2. Snap's total beats at least 95% of 10,000 random strategies that trade as often on the same triggers: **not met** (63.7%).

Reported, but not part of the rule:

- **Per trade:** Snap's 95% interval is −$4.91 to +$2.78, resampling whole minutes.
- **Forecast:** its 30-minute up-or-down forecast has an AUC of 0.508 over 939 triggers, where 0.5 is a coin flip.

## What else the run showed

None of this was decided before the run.

- **Snap only ever followed the move.** All 211 of its trades went the way the unusual minute pushed the price. Its choice of which moves to follow beat 63.9% of random choices of as many trades.
- **The rule failed at every hour of the run, not just at the end.** From 13:46 to 19:46 UTC on 9 Dec, Snap beat at least 95% of random strategies, but following every move made more in total. Once following stopped paying, Snap dropped below 95%.
- **All of Snap's gains came in the first six hours, while moves kept going.** In the last twelve hours moves tended to reverse, and Snap, which only follows, lost.
- **On the demo exchange, Snap's trades opened and closed 175 times, with no failed close.**
  - The wallet went from 5,000.00 to 4,947.69 USDT, down $52.31 by Binance's own income records.
  - On the same trades, paper lost $145.99. The demo's prices aren't the live market's, so paper stays the score.

## Three starts

- **Run 1** started at 04:49 UTC on 9 Dec. The server's daily security update killed it at 06:47, before it could close its trades.
- **Run 2** started at 08:24 as a system service. It was stopped by hand at 08:33, to start over with a reset demo wallet.
- **The clean run** started at 08:46. Its plan was committed (`d6455d2`) and pushed at 08:48, before the first trigger. It ran its full 24 hours.

Each stopped run's folder has a `STOPPED.md` that explains what happened. Both fail the same rule, as a side result.

## Follow-up: the same day's headlines

[`headlines/`](headlines) tests whether Snap can trade the news. Snap 1.3 read the 1,160 crypto headline-coin pairs published during the clean run. It answered each one twice: once from the headline alone, and once with the market data the run recorded at that minute.

Snap was asked on 11 Dec, after the fact. Snap 1.3 came out on 7 Dec, so it can't have learned these headlines. The rule ([PLAN.md](headlines/PLAN.md), `5cbbd7d`) was pushed 8 seconds before Snap's first answer.

**Verdict: fail.** The rule was decided at the 1-hour hold, over 797 headlines.

- **With the market data,** Snap traded 26 times and made $27.61 on paper.
  - It beat 84.6% of random strategies. The rule needed 95%.
  - The bid/ask rule made more, $75.35.
  - All 26 of its trades went the way the price had already moved.
- **From the headline alone,** Snap lost $42.46 on 21 trades.

The full report: [aero.oops.wtf/p/snap-trading-headlines](https://aero.oops.wtf/p/snap-trading-headlines).

## Check it

```
node snap_live_score.mjs runs/2026-12-09T08-46-12   # applies the rule and prints the verdict
node headlines/score.mjs                            # the headline test's rule
```

This needs Node 22 or later, and nothing else to install.

## Files

| Path | What it is |
|---|---|
| `snap_live.mjs` | The runner: what it watches, when it asks Snap, how it trades |
| `snap_live_score.mjs` | The scorer, which applies a run's PLAN.md rule |
| `headlines/` | The headline test: its plan, scripts, the headlines, Snap's answers, and the Binance candles and funding history its scorer saved |
| `runs/<start>/` | One folder per start. Each has `PLAN.md`, `run.json`, and `events`, `minutes`, `liquidations` and `health` JSONL files. The clean run adds the demo account's `demo-income.jsonl`; the stopped runs add `STOPPED.md` |

## Run it yourself

Copy `.env.example` to `.env` and add a SubQ API key. You can also add a Binance futures demo API key and the path to its Ed25519 private key; without them the runner trades on paper only.

```
node snap_live.mjs --hours 24 [--coins 50] [--threshold 4] [--out <dir>] [--no-snap] [--no-demo]
```

The runner reads only live market data from Binance. Its orders go to the demo exchange and nowhere else.
