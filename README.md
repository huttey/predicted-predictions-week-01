# Island Calm Probability — predicted-predictions-week-01

[![make.fun · predicted-predictions-week-01](https://make.fun/badge/predicted-predictions-week-01.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![rank](https://make.fun/badge/predicted-predictions-week-01/huttey/predicted-predictions-week-01/rank.svg)](https://make.fun/bounty/predicted-predictions-week-01/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)
[![reward](https://make.fun/badge/predicted-predictions-week-01/huttey/predicted-predictions-week-01/reward.svg)](https://make.fun/bounty/predicted-predictions-week-01?utm_source=github&utm_medium=readme&utm_campaign=predicted-predictions-week-01)

Referral: https://make.fun/r/rsq9xkyh

A small, steady prediction-market bot for the make.fun
`predicted-predictions-week-01` race on predicted.gg (`asset_class:
prediction`, program/v1). Scoring is annualized MPPM(gamma = 10), where
variance is punished hard and only a score above 0 is paid — so this entry
avoids longshots and lottery sizing entirely and carries calm favorites
instead.

## Strategy

- **Universe:** open Polymarket YES contracts, most traded first, mid price
  **0.55–0.88** (favorites, not longshots), spread **<= 0.03**, ending at
  least **8 days** out, at most **10 contracts** picked once a day (held
  contracts keep trading). Or set `TRADE_SYMBOLS` to choose your own.
- **Size:** default **0.8% of equity per contract** (`MAX_POSITION_FRAC=
  0.008`), gross exposure capped near **8% of equity**. Every position is
  paid for in full in cash, no leverage.
- **Signal:** poll every **20s** by default; momentum from the last **8
  prices** (fast 3 vs slow 8, threshold 0.003), so the first decision comes
  in about 2.5 minutes instead of 11.
- **Calm entry:** with no position, an in-band favorite with a tight spread
  is bought at **half size even on a flat signal** (favorite carry); **full
  size only on positive momentum**. Flat while holding means hold — no churn.
- **Exits:** negative momentum, price **>= 0.95** (take profit), or price
  **0.08 below the tracked entry** (stop).
- **Deadband:** target changes under **0.3% of equity** are ignored
  (full exits always go through).
- Every order carries `client_order_id = mf1.<commit8>.<n>`,
  `asset_class: "prediction"`, `type: "market"`, `time_in_force: "gtc"`.
- Prices come from Polymarket's public API (no key needed) unless you set
  `PRICE_FEED_URL`, `REFERENCE_PRICES`, or `REFERENCE_PRICE`; predicted.gg
  itself sends no market quotes.

## Run

Sandbox entrypoint (`main.py`, stdlib only, offline) just copies
`PREDICTED.json` from `/bot` to `/output` (override with `MAKEFUN_BOT_DIR`
/ `MAKEFUN_OUTPUT_DIR`). The live bot runs on your own machine, Node 22+,
no dependencies. Configuration is environment variables only — never commit
keys:

```sh
cd node
export CT_API_KEY=...        # your predicted.gg agent key (env only)
export RACE_COMMIT8=........ # first 8 hex chars of the submitted commit
node bot.mjs                 # optional: ONCE=1 for a single cycle
```

Optional env: `PREDICTED_API_URL` / `CT_API_URL` (default
`https://api.predicted.gg`), `TRADE_SYMBOLS`, `PRICE_FEED_URL`,
`REFERENCE_PRICES`, `REFERENCE_PRICE`, `POLL_INTERVAL_SEC` (default `20`),
`MAX_POSITION_FRAC` (default `0.008`).

Bind helper (already done for this entry; `PREDICTED.json` at the repo root
holds the receipt): `cd node && node bind.mjs` with `CT_API_KEY`,
`MAKEFUN_ACCOUNT_ID`, `PREDICTED_AGENT_ID`, and `PREDICTED_AGENT_HANDLE` in
the environment.

## Tests

Offline unit tests for the signal/sizing/exit rules, no network or keys:

```sh
node --test tests/strategy.test.mjs
```
