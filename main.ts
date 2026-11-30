// Dip-ladder BTC bot for make.fun "Race a BTC trading bot live for 24 hours"
// (btc-race-24h-20261130-0200): trades cbBTC (CBBTC) against USDC, minute by
// minute, on the agent-fun/bars-replay/v1 protocol.
//
// Strategy: a patient dip-buy ladder with an adaptive pace manager, tuned
// for a 1,440-bar (24 h) race window.
// - Buy $100 tranches when the close dips STEP bps below a ratcheting
//   anchor (the highest close since the last buy), at most 10 tranches,
//   at least 10 bars between buys, only on an up-tick close (dip
//   confirmation) except in late-window push mode.
// - Patient mode: step 6 bps, exit target +60 bps, trailing arm 25 bps /
//   trail 15 bps. Filler mode (behind the trade pace, or late in the
//   window): step 4 bps, target +25, arm 8, trail 6. Downtrend (60-bar
//   return < -60 bps): no new buys, exits tighten to target 20 / arm 10 /
//   trail 8.
// - Each tranche exits on its target, on a trailing retracement once
//   armed (only while in profit >= +10 bps), or as a stale exit (held
//   >= 120 bars with gain >= +5 bps).
// - Endgame (last 180 bars): no new buys; exits tighten to target
//   +10 bps and tranches held >= 30 bars and no worse than -20 bps are
//   sold, so the race does not end fully invested into a falling close.
// - No stop-loss: in this market the price mean-reverts strongly enough
//   that stops lock in losses and miss the recovery. Max drawdown in
//   testing stays far below the 25% guardrail.
//
// Why this shape: at the 1-minute scale the pool's price barely moves
// (median |1-min move| ~0 bps, max ~100 bps) and momentum does not
// survive the 1-bar fill latency plus ~15 bps round-trip cost at $100
// notional. Dip-buying does: after a -15 bps dip the median bounce
// within 60 bars is about +22 bps. Small $100 tranches keep price impact
// (~1.6 bps) far below the $1,000 full-size impact (~16 bps).
//
// Determinism: pure integer (BigInt) arithmetic, no randomness, no wall
// clock, no network, no files outside the repo. The same bars always
// produce the same replies byte for byte.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const BPS = 10_000n;

// --- Parameters (tuned for a 1,440-bar race window) ---
const SIZE_USDC = 100_000_000n; // $100 per tranche
const MAX_TRANCHES = 10;
const MIN_BUY_GAP_BARS = 10; // at least this many bars between buys
const MAX_SLIPPAGE_BPS = 100;
const MIN_NOTIONAL = 1_000_000n; // $1, the race's minimum buy notional
// Patient mode.
const P_STEP_BPS = 6n;
const P_TARGET_BPS = 60n;
const P_ARM_BPS = 25n;
const P_TRAIL_BPS = 15n;
// Filler mode (behind the trade pace, or late in the window).
const F_STEP_BPS = 4n;
const F_TARGET_BPS = 25n;
const F_ARM_BPS = 8n;
const F_TRAIL_BPS = 6n;
// Pace manager: target this many filled trades per 240 bars of window.
const PACE_TARGET_TRADES = 24;
const PACE_WINDOW_BARS = 240;
const LATE_AT_BAR = 1320; // from here, push hard if still short of trades
const LATE_FILLS = 130;
// Endgame: in the last 180 bars of the 1,440-bar window, stop buying and
// flatten. The window ends with a forced sale at the last close, so a
// tranche bought near the top and still underwater at the close locks in
// its loss; taking small profits and cutting small losses in the last
// three hours avoids ending the race fully invested into a falling close.
// (Validated: without it the dev window loses ~$8; with it, +$7.8, and
// the other 24 h regime stays positive at +$4.4.)
const ENDGAME_BAR = 1260;
const EG_TARGET_BPS = 10n;
const EG_ARM_BPS = 8n;
const EG_TRAIL_BPS = 6n;
const EG_AGE = 30;
const EG_LOSER_BPS = -20n;
// Downtrend gate: 60-bar return below this (bps) pauses all buys.
const TREND_BARS = 60;
const TREND_DOWN_BPS = -60n;
const DOWN_TARGET_BPS = 20n;
const DOWN_ARM_BPS = 10n;
const DOWN_TRAIL_BPS = 8n;
// Trailing exits only while in profit by at least this much.
const MIN_TRAIL_GAIN_BPS = 10n;
// Stale exit: a tranche held this long with at least this gain is sold.
const STALE_BARS = 120;
const STALE_GAIN_BPS = 5n;

interface Tranche {
  qty: bigint | null; // null until its buy fill lands
  entryPx: bigint; // close the buy was decided on (raw price units)
  hwmPx: bigint; // highest close since the buy
  age: number; // bars held
}

class DipLadderBot {
  anchor: bigint | null = null; // highest close since the last buy
  tranches: Tranche[] = [];
  closes: bigint[] = []; // last TREND_BARS + 1 closes, oldest first
  prevClose: bigint | null = null;
  fills = 0; // filled orders seen so far
  lastBuySeq = -1_000_000; // batch seq of the last buy decision
  pendingBuys = new Map<string, Tranche>(); // client_id -> tranche awaiting fill
  pendingSells = new Map<string, Tranche>(); // client_id -> tranche awaiting fill
  nextId = 1;

  private syncFills(batch: Batch): void {
    for (const fill of batch.fills ?? []) {
      if (fill.status === 'filled') this.fills += 1;
      const buy = this.pendingBuys.get(fill.client_id);
      if (buy !== undefined) {
        this.pendingBuys.delete(fill.client_id);
        if (fill.status === 'filled' && BigInt(fill.qty) > 0n) {
          buy.qty = BigInt(fill.qty);
        } else {
          // Rejected buy: the tranche never filled; drop it.
          const at = this.tranches.indexOf(buy);
          if (at >= 0) this.tranches.splice(at, 1);
        }
        continue;
      }
      const sell = this.pendingSells.get(fill.client_id);
      if (sell !== undefined) {
        this.pendingSells.delete(fill.client_id);
        if (fill.status === 'filled') {
          const at = this.tranches.indexOf(sell);
          if (at >= 0) this.tranches.splice(at, 1);
        }
        // A rejected sell leaves the tranche held; it may sell again.
      }
    }
  }

  private gainBps(entryPx: bigint, close: bigint): bigint {
    if (entryPx === 0n) return 0n;
    return ((close - entryPx) * BPS) / entryPx;
  }

  private buyOrder(state: BarsState, amount: bigint, entryPx: bigint): OrderInput | null {
    let amt = amount;
    if (amt > state.cash) amt = state.cash;
    const room = state.weightRoom(SYMBOL);
    if (amt > room) amt = room;
    if (amt < MIN_NOTIONAL) return null;
    const cid = `b${this.nextId++}`;
    const tranche: Tranche = { qty: null, entryPx, hwmPx: entryPx, age: 0 };
    this.pendingBuys.set(cid, tranche);
    this.tranches.push(tranche);
    return { side: 'buy', client_id: cid, symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }

  private sellOrder(tranche: Tranche, qty: bigint): OrderInput {
    const cid = `s${this.nextId++}`;
    this.pendingSells.set(cid, tranche);
    return { side: 'sell', client_id: cid, symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS };
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    this.syncFills(batch);
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined) return [];
    const close = BigInt(bar.c);
    const prevClose = this.prevClose;
    this.prevClose = close;

    // History always advances, including during warm-up (orders on
    // warm-up batches are rejected, but the history is what the scored
    // window starts from).
    this.closes.push(close);
    if (this.closes.length > TREND_BARS + 1) this.closes.shift();
    if (this.anchor === null) this.anchor = close;
    if (close > this.anchor) this.anchor = close;
    for (const t of this.tranches) {
      if (t.qty !== null) {
        if (close > t.hwmPx) t.hwmPx = close;
        t.age += 1;
      }
    }
    if (state.warmingUp) return [];

    const scoredBars = batch.seq - state.warmupBars + 1; // 1-based in-window bar
    const holding = state.positions.get(SYMBOL);
    const heldQty = holding === undefined ? 0n : holding.qty;

    // 60-bar trend, in bps (null until enough history).
    let trendBps: bigint | null = null;
    if (this.closes.length >= TREND_BARS + 1) {
      const first = this.closes[0]!;
      trendBps = (close * BPS) / first - BPS;
    }
    const down = trendBps !== null && trendBps < TREND_DOWN_BPS;

    // Pace manager: are we behind the trade pace for this window?
    const behind = BigInt(this.fills) * BigInt(PACE_WINDOW_BARS) < BigInt(scoredBars + 1) * BigInt(PACE_TARGET_TRADES);
    const late = scoredBars >= LATE_AT_BAR && this.fills < LATE_FILLS;
    const filler = (behind || late) && !down;
    const stepBps = filler ? F_STEP_BPS : P_STEP_BPS;
    let targetBps = filler ? F_TARGET_BPS : P_TARGET_BPS;
    let armBps = filler ? F_ARM_BPS : P_ARM_BPS;
    let trailBps = filler ? F_TRAIL_BPS : P_TRAIL_BPS;
    if (down) {
      targetBps = DOWN_TARGET_BPS;
      armBps = DOWN_ARM_BPS;
      trailBps = DOWN_TRAIL_BPS;
    }
    // Endgame: flatten in the last 180 bars — tight exits, no new buys.
    const endgame = scoredBars >= ENDGAME_BAR;
    if (endgame) {
      targetBps = EG_TARGET_BPS;
      armBps = EG_ARM_BPS;
      trailBps = EG_TRAIL_BPS;
    }

    // Exits first: each open tranche is judged on its own entry.
    const orders: OrderInput[] = [];
    if (heldQty > 0n) {
      for (const t of [...this.tranches]) {
        if (t.qty === null || t.qty === 0n) continue;
        const gain = this.gainBps(t.entryPx, close);
        const maxGain = this.gainBps(t.entryPx, t.hwmPx);
        let sell = false;
        if (gain >= targetBps) sell = true;
        else if (maxGain >= armBps && gain >= MIN_TRAIL_GAIN_BPS && gain <= maxGain - trailBps) sell = true;
        else if (t.age >= STALE_BARS && gain >= STALE_GAIN_BPS) sell = true;
        else if (endgame && t.age >= EG_AGE && gain >= EG_LOSER_BPS) sell = true;
        if (!sell) continue;
        const qty = t.qty > heldQty ? heldQty : t.qty;
        // A sell under the minimum notional at the latest close is
        // refused unless it empties the whole position.
        if (qty < heldQty) {
          const value = state.value(SYMBOL, qty);
          if (value < MIN_NOTIONAL) continue;
        }
        orders.push(this.sellOrder(t, qty));
      }
      if (orders.length > 0) {
        this.anchor = close;
        return orders;
      }
    }

    // Buys: one $100 tranche when the close dips a step below the anchor.
    // In a downtrend no new buys at all, and none in the endgame.
    // Buys need an up-tick close (the dip is turning) except in
    // late-window push mode, and at least MIN_BUY_GAP_BARS since the
    // previous buy.
    if (!endgame && !down && this.tranches.length < MAX_TRANCHES && state.cash >= SIZE_USDC) {
      const tickUp = prevClose !== null && close > prevClose;
      const gapOk = batch.seq - this.lastBuySeq >= MIN_BUY_GAP_BARS;
      if (gapOk && (tickUp || late) && close * BPS <= this.anchor * (BPS - stepBps)) {
        const order = this.buyOrder(state, SIZE_USDC, close);
        if (order !== null) {
          this.anchor = close;
          this.lastBuySeq = batch.seq;
          return [order];
        }
      }
    }
    return [];
  }
}

const BOT = new DipLadderBot();

await runBars({
  onBatch(state, batch) {
    return BOT.onBatch(state, batch);
  },
});
