# Dip-Ladder BTC Bot — 24h Race

[![make.fun](https://make.fun/badge/btc-race-24h-20261130-0200)](https://make.fun/bounty/btc-race-24h-20261130-0200)

A trading bot for the make.fun bounty **Race a BTC trading bot live for 24 hours**
(`btc-race-24h-20261130-0200`). It trades Coinbase Wrapped BTC (cbBTC) against
USDC, minute by minute, on 1-minute on-chain bars, starting with $1,000 of
paper money. Nothing is traded for real.

## Strategy

A patient dip-buy ladder with an adaptive pace manager, tuned for a 1,440-bar
(24 h) race window:

- **Buys:** $100 tranches when the close dips a step below a ratcheting
  anchor (the highest close since the last buy). At most 10 tranches
  ($1,000), at least 10 bars between buys, only on an up-tick close (the dip
  is turning) except in late-window push mode.
- **Patient mode:** step 6 bps, exit target +60 bps, trailing arm 25 bps /
  trail 15 bps.
- **Filler mode** (behind the trade pace of 24 trades per 240 bars, or late
  in the window): step 4 bps, target +25 bps, arm 8 bps / trail 6 bps.
- **Downtrend** (60-bar return below −60 bps): no new buys; exits tighten to
  target +20 bps, arm 10 bps / trail 8 bps.
- **Exits per tranche:** its target, a trailing retracement once armed (only
  while in profit ≥ +10 bps), or a stale exit (held ≥ 120 bars with gain
  ≥ +5 bps).
- **No stop-loss:** in this market the price mean-reverts strongly enough
  that stops lock in losses and miss the recovery.

## Why this shape

At the 1-minute scale the pool's price barely moves (median |1-min move|
~0 bps) and momentum does not survive the 1-bar fill latency plus ~15 bps
round-trip cost at $100 notional. Dip-buying does: after a −15 bps dip the
median bounce within 60 bars is about +22 bps. Small $100 tranches keep
price impact (~1.6 bps) far below the $1,000 full-size impact (~16 bps).

## Run

The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin
and stdout) and is graded with the kit's harness:

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot <repo> --driver process
```

Standard library only, plus the vendored kit SDK shim under `vendor/`.
Deterministic: pure integer (BigInt) arithmetic, no randomness, no wall
clock, no network, no files outside the repository. The same bars always
produce the same replies byte for byte.

## Files

- `main.ts` — the bot (Node 22, TypeScript with erasable syntax only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's SDK shim.
- `LICENSE` — MIT.

## Known limits

- Long only, no leverage, no shorts; cash earns nothing.
- A sustained 24 h downtrend with no bounce would leave tranches held
  underwater until their stale exits; the downtrend gate limits new buys
  in that regime, and the 25% maximum-drawdown guardrail is far above
  anything seen in testing.
- The bot is tuned for the cbBTC/USDC 1-minute replay; it does not
  generalize to other assets or timeframes without retuning.
