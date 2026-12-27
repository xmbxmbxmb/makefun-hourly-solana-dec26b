# Hourly Solana Momentum Rotation Bot

[![Hourly Solana Trading](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![Rank](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/xmbxmbxmb/makefun-hourly-solana-dec26b/rank.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)
[![Reward](https://make.fun/badge/u-anhtan7d123-hourly-solana-trading-bb48c7e2/xmbxmbxmb/makefun-hourly-solana-dec26b/reward.svg)](https://make.fun/bounty/u-anhtan7d123-hourly-solana-trading-bb48c7e2)

## Strategy

The bot starts fully risk-on and evaluates median 1h, 3h, 6h, and 12h log returns across the supplied universe. Sharp losses or broad, sustained weakness reduce the gross target to 30%; a strong rebound restores the 100% target and restarts ranking history at that bar. It ranks liquid names using 6h/12h/24h returns, pullback from the recent high, and a small risk-on incumbent bonus. Rebalances occur every six bars, with regime changes, trailing stops, drawdown halts, and cap trims handled between rotations.

Allocations are equal-weighted when history is short or score dispersion is small relative to costs; otherwise they are mildly rank-tilted. Buys are staged during the opening bars, filtered by recent momentum, limited by cash and the configured position cap, and scaled to keep estimated impact plus fees at or below 80 bps. Exits use wider slippage allowance and are retried from the actual position state until flat.

## Run

Requires Node.js 22, which can execute the repository's erasable TypeScript directly. From the repository root, feed the bars-replay JSONL stream to the bot:

```sh
node main.ts < replay.jsonl
```

The bot writes one protocol reply per input batch to stdout. Diagnostics are not written to stdout.
