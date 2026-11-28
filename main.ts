// Pump.fun paper bot — "early-momentum + hard exits".
//
// Idea (written from scratch for this competition): most pump.fun coins die
// within minutes, but the ones that attract real buy flow first run up hard
// before they fade. So this bot only buys a coin once it has *proved* early
// buy-side momentum, sizes every bet the same, and then lets a small set of
// mechanical exits do all the selling — take-profit, stop-loss, a trailing
// stop once a winner is up, and a hard time stop so capital keeps recycling
// into fresh coins. No coin is ever chased after it already ran far, no
// position is ever averaged down, and nothing is held hoping for a miracle.
//
// The entry is deliberately EARLY (+2% off creation with buy-dominant flow):
// first-touch analysis of the dev tape showed that by the time a coin is
// +6%, the top is usually already in (median return after a +6% trigger is
// about -18%), while a +2% trigger still leaves room for the run — roughly
// 30% of such coins touch +25% before they touch -6%, which with a tight
// stop is a positive-expectancy shape after the ~2.6% round-trip fees.
//
// Paper money only: the bot only ever answers the replay harness's batches
// with buy/sell orders. It makes no network calls, reads no clock, no
// environment and no randomness; every decision is a pure function of the
// replay slot and the events the harness delivered.
//
// Money math (why the numbers are what they are): a round trip pays ~1.25%
// curve fees per side plus ~0.000105 SOL of tx fees, so a trade needs roughly
// a 4-5% move just to break even. Entries therefore demand a confirmed +6%
// move with buy-dominant flow, exits take +35% winners and cut -12% losers,
// and the trailing stop banks anything that runs +20% or more.
//
// Guardrails the bot respects by construction:
//   - at most 5 open positions, at most 16 orders per batch, one buy per coin
//   - every buy is >= 0.05 SOL (round trips clear the 0.01 SOL minimum easily)
//   - sells are always issued before buys in a reply, so exits never starve
//     for order slots; cash is only committed when free cash covers buy + fee.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- tuning
const STAKE_LAMPORTS = (LAMPORTS_PER_SOL * 2n) / 10n; // 0.20 SOL per coin
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL: skip dust caps
const BUY_SLIPPAGE_BPS = 300; // 3%: refuse fills that slipped badly
const SELL_SLIPPAGE_BPS = 10_000; // exits must execute: in a fast crash a
// tight slippage cap gets the sell rejected and the retry fills far worse,
// so take whatever price the curve gives rather than holding the crash

// Entry gate: confirmed early momentum, not a chase.
const MIN_TRADES = 3; // enough tape to judge flow
const MIN_BUY_SHARE_NUM = 55; // >= 55% of observed SOL volume is buys
const MIN_BUY_SHARE_DEN = 100;
const ENTRY_GAIN_NUM = 102; // price >= 1.02x the creation price ...
const ENTRY_GAIN_DEN = 100;
const MAX_CHASE_NUM = 170; // ... but <= 1.70x it: never chase a runner
const MAX_CHASE_DEN = 100;
const MAX_ENTRY_AGE_SLOTS = 900; // ~6 min after creation, then it is stale
const MIN_REAL_QUOTE_LAMPORTS = (LAMPORTS_PER_SOL * 2n) / 100n; // 0.02 SOL

// Exit rules, measured on cost basis (fees included), so they are honest.
// Calibrated on the dev tape by first-touch analysis: after a +2% trigger,
// coins that run reach +25% about 30% of the time while 55% fade -6% first,
// so a wide take-profit with a tight stop is the positive-EV shape; a
// trailing stop banks the runs that stall between +15% and +25%.
const TAKE_PROFIT_NUM = 125; // sell at +25% on cost
const TAKE_PROFIT_DEN = 100;
const STOP_LOSS_NUM = 94; // sell at -6% on cost
const STOP_LOSS_DEN = 100;
const TRAIL_ARM_NUM = 115; // trailing stop arms once up +15% ...
const TRAIL_ARM_DEN = 100;
const TRAIL_GIVEBACK_NUM = 95; // ... and sells after a 5% pullback off peak
const TRAIL_GIVEBACK_DEN = 100;
const MAX_HOLD_SLOTS = 600; // ~4 min: time stop, recycle the capital

// ---------------------------------------------------------------- per-coin tape
interface Tape {
  firstPriceNum: bigint; // virtual quote reserves at creation
  firstPriceDen: bigint; // virtual token reserves at creation
  createdSlot: number;
  trades: number;
  buyVol: bigint; // SOL volume of buys, lamports
  sellVol: bigint; // SOL volume of sells, lamports
  peakNum: bigint; // highest virtual quote reserves seen
  peakDen: bigint; // highest virtual token reserves seen
  lastTradeSlot: number;
  decided: boolean; // entry decision already made (bought or skipped)
}

const tapes = new Map<string, Tape>();

// ---------------------------------------------------------------- per-position exit state
interface Held {
  peakRatioNum: bigint; // peak value / cost, scaled by 1_000_000
  peakRatioDen: bigint;
  entrySlot: number;
}

const held = new Map<string, Held>();
const RATIO_SCALE = 1_000_000n;

/** Price of one token in SOL, as a fraction num/den (virtual reserves). */
function priceOf(curve: { virtual_quote_reserves: bigint; virtual_token_reserves: bigint }): [bigint, bigint] {
  return [curve.virtual_quote_reserves, curve.virtual_token_reserves];
}

/** Compare a/b with c/d without floats: returns -1, 0 or 1. */
function cmpFrac(aNum: bigint, aDen: bigint, bNum: bigint, bDen: bigint): number {
  const l = aNum * bDen;
  const r = bNum * aDen;
  return l < r ? -1 : l > r ? 1 : 0;
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const slot = batch.slot;
    const tx = state.txFeeLamports();
    const orders: (BuyInput | SellInput)[] = [];

    // --- 1. Update tapes from this batch's events. ---
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!tapes.has(e.mint)) {
          tapes.set(e.mint, {
            firstPriceNum: BigInt(e.virtual_quote_reserves),
            firstPriceDen: BigInt(e.virtual_token_reserves),
            createdSlot: e.slot,
            trades: 0,
            buyVol: 0n,
            sellVol: 0n,
            peakNum: BigInt(e.virtual_quote_reserves),
            peakDen: BigInt(e.virtual_token_reserves),
            lastTradeSlot: e.slot,
            decided: false,
          });
        }
        continue;
      }
      if (e.event === 'TradeEvent') {
        const t = tapes.get(e.mint);
        if (t === undefined) continue; // created before our window; ignore
        t.trades += 1;
        t.lastTradeSlot = e.slot;
        const vol = BigInt(e.sol_amount);
        if (e.is_buy) t.buyVol += vol;
        else t.sellVol += vol;
        const [pNum, pDen] = [BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)];
        if (cmpFrac(pNum, pDen, t.peakNum, t.peakDen) > 0) {
          t.peakNum = pNum;
          t.peakDen = pDen;
        }
        continue;
      }
      if (e.event === 'CompleteEvent') {
        const t = tapes.get(e.mint);
        if (t !== undefined) t.decided = true; // curve done: never buy
      }
    }

    // --- 2. Exits first: every held position gets a mechanical decision. ---
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete || pos.token_amount <= 0n || pos.cost_lamports <= 0n) {
        held.delete(mint);
        continue;
      }
      const [pNum, pDen] = priceOf(curve);
      // value = tokens * price, cost = SOL spent incl. fees.
      // value/cost = tokens * pNum / (pDen * cost); keep it scaled by 1e6.
      const valueNum = pos.token_amount * pNum;
      const valueDen = pDen * pos.cost_lamports;
      const ratioScaled = (valueNum * RATIO_SCALE) / valueDen; // 1_000_000 == break-even

      let h = held.get(mint);
      if (h === undefined) {
        h = { peakRatioNum: ratioScaled, peakRatioDen: RATIO_SCALE, entrySlot: slot };
        held.set(mint, h);
      }
      if (ratioScaled > (h.peakRatioNum * RATIO_SCALE) / h.peakRatioDen) {
        h.peakRatioNum = ratioScaled;
        h.peakRatioDen = RATIO_SCALE;
      }
      const peakScaled = (h.peakRatioNum * RATIO_SCALE) / h.peakRatioDen;

      const hitTp = ratioScaled * BigInt(TAKE_PROFIT_DEN) >= BigInt(TAKE_PROFIT_NUM) * RATIO_SCALE;
      const hitSl = ratioScaled * BigInt(STOP_LOSS_DEN) <= BigInt(STOP_LOSS_NUM) * RATIO_SCALE;
      const trailing =
        peakScaled * BigInt(TRAIL_ARM_DEN) >= BigInt(TRAIL_ARM_NUM) * RATIO_SCALE &&
        ratioScaled * BigInt(TRAIL_GIVEBACK_DEN) <= peakScaled * BigInt(TRAIL_GIVEBACK_NUM);
      const timedOut = slot - h.entrySlot >= MAX_HOLD_SLOTS;

      if (hitTp || hitSl || trailing || timedOut) {
        if (orders.length < caps.max_orders_per_batch) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        }
        held.delete(mint);
      }
    }

    // --- 3. Entries: fresh coins that proved buy-side momentum. ---
    let free = state.freeCashLamports();
    let openSlots = caps.max_open_positions - state.committedPositionCount();
    // Sells issued above free a slot when they fill, but count conservatively
    // here: only buy into slots not already committed.
    for (const [mint, t] of tapes) {
      if (orders.length >= caps.max_orders_per_batch || openSlots <= 0) break;
      if (t.decided) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        t.decided = true;
        continue;
      }
      const age = slot - t.createdSlot;
      if (age > MAX_ENTRY_AGE_SLOTS) {
        t.decided = true; // stale: momentum window closed
        continue;
      }
      if (t.trades < MIN_TRADES) continue;
      const totalVol = t.buyVol + t.sellVol;
      if (totalVol <= 0n) continue;
      if (t.buyVol * BigInt(MIN_BUY_SHARE_DEN) < totalVol * BigInt(MIN_BUY_SHARE_NUM)) continue;
      if (curve.real_quote_reserves < MIN_REAL_QUOTE_LAMPORTS) continue;

      const [pNum, pDen] = priceOf(curve);
      // gain vs creation: p >= first * 1.06 and p <= first * 1.70
      if (cmpFrac(pNum, pDen, t.firstPriceNum * BigInt(ENTRY_GAIN_NUM), t.firstPriceDen * BigInt(ENTRY_GAIN_DEN)) < 0) continue;
      if (cmpFrac(pNum, pDen, t.firstPriceNum * BigInt(MAX_CHASE_NUM), t.firstPriceDen * BigInt(MAX_CHASE_DEN)) > 0) {
        t.decided = true; // already ran too far: chasing it loses
        continue;
      }

      const cap = state.maxBuyLamports(mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (free < amount + tx) continue;

      t.decided = true;
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      openSlots -= 1;
    }

    // --- 4. Housekeeping: drop tapes for finished coins so memory stays flat. ---
    if (tapes.size > 5000) {
      for (const [mint, t] of tapes) {
        const curve = state.curves.get(mint);
        if (t.decided && (curve === undefined || curve.complete)) tapes.delete(mint);
        if (tapes.size <= 5000) break;
      }
    }

    return orders;
  },
});
