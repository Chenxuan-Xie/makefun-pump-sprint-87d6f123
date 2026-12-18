// Filtered launch sniper for the pump.fun 6-hour paper sprint (agent-fun/replay/v2).
//
// Idea: most launches are bundled dumps; a minority show an organic opening tape.
// We only buy in the first few slots when that tape looks organic: the creator's
// own buy is modest and they have not sold, a handful (not a crowd) of other
// wallets are buying, sells are a small share of buys, the curve already holds
// real SOL, and price has risen but not run away from its creation price.
// Winners are harvested in two steps (half into strength, the rest on a trailing
// stop), losers are cut quickly, and nothing is held long. Position size is tiny
// versus the 10 SOL bankroll, concurrency is capped below the harness cap, and
// a loss budget pauses new entries long before the 50% drawdown guardrail.
// Tiny probe round trips on liquid, untouched curves keep the >=20-coin
// round-trip guardrail met even if few launches pass the filter.
//
// Deterministic: no clock, no randomness, no I/O beyond the batch stream.

import { runBot, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
// Entry filter (lamports / slots / ratios).
const MIN_AGE = 1; // slots after create before deciding
const MAX_AGE = 6; // last slot at which a first buy may be decided
const MIN_REAL = 1_500_000_000n; // 1.5 SOL real reserve: 1% cap then allows >=0.015
const MAX_REAL = 25_000_000_000n;
const MAX_DEV_BUY = 1_500_000_000n;
const MIN_BUYERS = 1;
const MAX_BUYERS = 4;
const MAX_SELL_RATIO = 0.25; // other-wallet sells / all buys, by SOL
const MAX_RUNUP = 1.8; // price vs creation price
const STAKE = 60_000_000n; // 0.06 SOL target per launch
const MIN_BUY = 15_000_000n; // 0.015 SOL, above the 0.01 round-trip minimum
const BUY_SLIP_BPS = 800;
const MAX_MAIN = 4; // concurrent sniper positions (harness cap is 5)
// Exits.
const TP1 = 1.25; // sell half at +25% over cost
const STOP = 0.88; // cut at -12% of cost
const TRAIL = 0.82; // after TP1, exit 18% below best value
const MAX_HOLD = 60; // slots
const STALE = 30; // slots without a trade while held
// Risk / pacing.
const LOSS_BUDGET = 350_000_000n; // pause entries if equity is 0.35 SOL under start
const PROBE_BUY = 12_000_000n; // 0.012 SOL probe round trips
const PROBE_MIN_REAL = 3_000_000_000n;
const TARGET_COINS = 28;

interface Coin {
  created: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  devBuy: bigint;
  devSold: boolean;
  buyers: Set<Pubkey>;
  bought: bigint;
  soldOthers: bigint;
  trades: number;
  lastTrade: number;
  decided: boolean;
  complete: boolean;
}
interface Held {
  opened: number;
  peak: bigint; // best estimated sell value (lamports)
  tookTp1: boolean;
  probe: boolean;
  exiting: boolean;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const tradedCoins = new Set<Pubkey>(); // coins with a filled buy >= round-trip min
let startCash: bigint | null = null;
let firstTime: number | null = null;
let nowTime = 0;
let entries = 0;

/** Estimated lamports from selling `tokens` into reserves (vq, vt), after ~1.25% curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const gross = (tokens * vq) / (vt + tokens);
  return gross - (gross * 125n) / 10_000n;
}

await runBot({
  onBatch(state, batch) {
    if (startCash === null) startCash = BigInt(state.hello.capital.lamports);
    const slot = batch.slot;
    for (const f of batch.fills) {
      if (f.status === 'filled' && f.side === 'buy' && BigInt(f.quote_lamports) >= 10_000_000n) {
        tradedCoins.add(f.mint);
      }
    }
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstTime === null) firstTime = e.block_time;
        nowTime = Math.max(nowTime, e.block_time);
      }
      if (e.event === 'CreateEvent') {
        coins.set(e.mint, {
          created: e.slot, creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves), vt0: BigInt(e.virtual_token_reserves),
          devBuy: 0n, devSold: false, buyers: new Set(), bought: 0n, soldOthers: 0n,
          trades: 0, lastTrade: e.slot, decided: false, complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = coins.get(e.mint);
        if (!c) continue;
        c.trades += 1;
        c.lastTrade = e.slot;
        const amt = BigInt(e.quote_amount);
        if (e.is_buy) {
          c.bought += amt;
          if (e.user === c.creator) c.devBuy += amt;
          else c.buyers.add(e.user);
        } else if (e.user === c.creator) c.devSold = true;
        else c.soldOthers += amt;
      } else {
        const c = coins.get(e.mint);
        if (c) c.complete = true;
      }
    }

    const orders: OrderInput[] = [];
    const capOrders = state.hello.caps.max_orders_per_batch;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();

    // --- exits first ---
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (!curve || curve.complete) { held.delete(mint); continue; }
      let h = held.get(mint);
      if (!h) {
        h = { opened: slot, peak: 0n, tookTp1: false, probe: false, exiting: false };
        held.set(mint, h);
      }
      if (h.exiting) continue;
      const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (value > h.peak) h.peak = value;
      const cost = pos.cost_lamports;
      const sellAll = (why: boolean) => {
        if (!why || orders.length >= capOrders) return false;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10_000 });
        h!.exiting = true;
        free -= tx;
        return true;
      };
      if (h.probe) { sellAll(true); continue; }
      if (c?.devSold) { sellAll(true); continue; }
      if (value * 100n <= cost * BigInt(Math.round(STOP * 100))) { sellAll(true); continue; }
      if (slot - h.opened >= MAX_HOLD) { sellAll(true); continue; }
      if (c && slot - c.lastTrade >= STALE) { sellAll(true); continue; }
      if (!h.tookTp1 && value * 100n >= cost * BigInt(Math.round(TP1 * 100))) {
        if (orders.length < capOrders) {
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount / 2n, max_slippage_bps: 10_000 });
          h.tookTp1 = true;
          h.peak = value / 2n;
          free -= tx;
        }
        continue;
      }
      if (h.tookTp1 && h.peak > 0n && value * 100n <= h.peak * BigInt(Math.round(TRAIL * 100))) {
        sellAll(true);
      }
    }
    // forget held records for positions that are gone
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && ![...state.pending.values()].some((p) => p.order.mint === mint)) {
        held.delete(mint);
      }
    }

    // --- equity / loss budget ---
    let equity = state.cash;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve) equity += sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
    }
    const paused = startCash !== null && equity < startCash - LOSS_BUDGET;
    const mainOpen = [...held.values()].filter((h) => !h.probe).length;
    const committed = state.committedPositionCount();

    // --- entries ---
    if (!paused && mainOpen < MAX_MAIN && committed < state.hello.caps.max_open_positions) {
      for (const e of batch.events) {
        if (orders.length >= capOrders) break;
        if (e.event !== 'TradeEvent') continue;
        const c = coins.get(e.mint);
        if (!c || c.decided || c.complete || state.positions.has(e.mint)) continue;
        const age = slot - c.created;
        if (age < MIN_AGE) continue;
        if (age > MAX_AGE) { c.decided = true; continue; }
        const curve = state.curves.get(e.mint);
        if (!curve || curve.complete) continue;
        const real = curve.real_quote_reserves;
        if (real < MIN_REAL) continue; // may still grow within the age window
        c.decided = true; // one decision per launch
        if (real > MAX_REAL) continue;
        if (c.devSold || c.devBuy > MAX_DEV_BUY) continue;
        if (c.buyers.size < MIN_BUYERS || c.buyers.size > MAX_BUYERS) continue;
        if (c.trades < 2) continue;
        if (c.bought === 0n || Number(c.soldOthers) > MAX_SELL_RATIO * Number(c.bought)) continue;
        // price run-up vs creation: (vq/vt) / (vq0/vt0)
        const runup = (Number(curve.virtual_quote_reserves) * Number(c.vt0)) /
          (Number(curve.virtual_token_reserves) * Number(c.vq0));
        if (!(runup >= 1.0 && runup <= MAX_RUNUP)) continue;
        const capBuy = state.maxBuyLamports(e.mint);
        const amount = capBuy < STAKE ? capBuy : STAKE;
        if (amount < MIN_BUY || free < amount + tx) continue;
        orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
        held.set(e.mint, { opened: slot, peak: 0n, tookTp1: false, probe: false, exiting: false });
        free -= amount + tx;
        entries += 1;
        if ([...held.values()].filter((h) => !h.probe).length >= MAX_MAIN) break;
      }
    }

    // --- guardrail probes: pace round-trip coins toward the target ---
    const elapsedH = firstTime === null ? 0 : (nowTime - firstTime) / 3600;
    const dueCoins = Math.min(TARGET_COINS, 4 + Math.floor(elapsedH * 6));
    if (
      tradedCoins.size < dueCoins &&
      committed + orders.filter((o) => o.side === 'buy').length < state.hello.caps.max_open_positions &&
      orders.length < capOrders
    ) {
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || held.has(mint) || tradedCoins.has(mint)) continue;
        if (curve.real_quote_reserves < PROBE_MIN_REAL) continue;
        const capBuy = state.maxBuyLamports(mint);
        if (capBuy < PROBE_BUY || free < PROBE_BUY + tx) continue;
        orders.push({ side: 'buy', mint, quote_lamports: PROBE_BUY, max_slippage_bps: 10_000 });
        held.set(mint, { opened: slot, peak: 0n, tookTp1: false, probe: true, exiting: false });
        free -= PROBE_BUY + tx;
        break; // one probe at a time
      }
    }
    void entries;
    void SOL;
    return orders;
  },
});
