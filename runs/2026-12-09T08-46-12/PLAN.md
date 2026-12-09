# Snap 1.3 live test, rule decided before the run

Started 2026-12-09T08:46:20.422Z. 50 USDⓈ-M perpetuals, Snap asked on minutes at least 4x a coin's usual
(price move, liquidations or open-interest change), long / short / no trade for 30 minutes, $1000 a trade,
0.05% fee each way at the live best bid or ask. Scored on paper.

Pass if, over every trigger Snap answered and that closed:
1. Snap's total net P&L (no trade counts as 0) is higher than each of: always fade the move, always follow it,
   and the bid/ask rule (long when the book within 0.1% leans past 55% bids, short past 55% asks).
2. Snap's total beats at least 95% of 10,000 random strategies that trade as many of the same triggers as Snap,
   chosen at random, in random directions.

Reported but not deciding: Snap's per-trade mean with a bootstrap interval that resamples whole minutes (a
market-wide flush that fires many coins at once counts as one), its hit rate, never trading, and the AUC of its
30-minute up/down forecast.

Also reported, not deciding: each of Snap's trades is sent as a real market order to Binance's futures demo exchange
(play money, isolated 5x) and closed with a reduce-only market order 30 minutes later. Its fills sit beside the
paper fills. The demo exchange's book doesn't track live for every coin (on 2026-12-09 BTC's demo mid sat 8-14 bps below
live with a 6 bps spread, SOL's 26-29 bps below; ETH, DOGE and XRP matched live within 3 bps), so each order also logs
the demo's own best bid and ask, to tell its offset from live apart from slippage on the order.
41 of 50 coins can trade there. The demo wallet holds 5000 USDT at the start
and is read again after the last trade closes.
