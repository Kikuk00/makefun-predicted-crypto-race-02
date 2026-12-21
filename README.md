# Northstar Momentum - live crypto race bot (predicted.gg)

[![make.fun](https://make.fun/badge/predicted-crypto-race-02.svg)](https://make.fun/c/predicted-crypto-race-02)
[![rank](https://make.fun/badge/predicted-crypto-race-02/Kikuk00/makefun-predicted-crypto-race-02/rank.svg)](https://make.fun/c/predicted-crypto-race-02)
[![reward](https://make.fun/badge/predicted-crypto-race-02/Kikuk00/makefun-predicted-crypto-race-02/reward.svg)](https://make.fun/c/predicted-crypto-race-02)

Trend-following, volatility-scaled BTC/ETH/SOL bot for the 24h predicted.gg crypto race; MPPM(gamma=10)-aware sizing, tranched entries, sliced flatten before deadline.

## How it works

- `main.ts` (Node 22, standard library only) copies `PREDICTED.json` from the repo root
  to `/output/PREDICTED.json` in the grader sandbox. Nothing else is scored there.
- `node/bind.mjs` computes the deterministic `mf1:<base32>` bind nonce and places the
  far-below-touch resting limit order that produces the signed receipt in `PREDICTED.json`.
- `node/bot.mjs` is the live strategy, run on our own infrastructure against
  https://api.predicted.gg. Scoring is annualized MPPM at gamma=10, which heavily
  penalises variance, so the bot is deliberately steady rather than leveraged:
  - Long-only hourly trend filter (EMA12 vs EMA48, price above EMA48, 6h momentum check)
    on an external public price feed (predicted.gg serves no market data by design).
  - Volatility-scaled position sizing with per-symbol and total gross caps
    (45% max gross), tranched entries, churn guard.
  - Risk exits: halve on a >3% adverse move from average entry, flatten on >2.5%
    equity drawdown from peak, no new buys near the deadline, sliced full flatten
    before the deadline so the final split ends in cash.
  - Every race order carries `client_order_id` `mf1.<commit8>.<n>` with the counter
    persisted in a local state file, so hourly one-tick runs resume cleanly.
- No API keys or secrets are committed; the agent key is read from the environment only.

## Run one tick

```sh
ONCE=1 CT_API_KEY=... RACE_COMMIT8=<first 8 hex of submitted commit> \
  STATE_FILE=./state-predicted-crypto-race-02.json node node/bot.mjs
# signals only, no orders:
DRY_RUN=1 ONCE=1 node node/bot.mjs
```
