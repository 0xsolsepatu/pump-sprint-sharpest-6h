// Pump.fun Paper Sprint strategy: confirmed early momentum with hard risk exits.
//
// Paper money only. The house replay harness simulates every fill on recorded
// pump.fun bonding-curve data; this bot never touches a wallet, a key, or the
// network. It only reads batches from the harness and returns order intents.
//
// Idea, in one paragraph: most new pump.fun coins die quietly, but the ones
// that move usually show it early -- many distinct buyers, buy volume that
// dwarfs sell volume, and a price already lifting off its launch level while
// the curve still holds only a few SOL of real reserve. This bot waits for
// that confirmation instead of sniping launches blind, sizes each paper buy
// as a small fraction of the curve's real reserve (well inside the harness
// cap), and then manages the position with a fixed take-profit, a fixed
// stop-loss, a trailing give-back rule, a time stop, and an inactivity exit.
// Capital preservation comes first: at most five positions, a small stake per
// coin, one attempt per coin in the normal case, a cap on total buys, and a
// portfolio-level kill switch that stops new buys long before the 50%
// drawdown guardrail could be threatened.
//
// Determinism: no clock, no environment, no Math.random. Every decision is a
// pure function of the batches seen so far, and candidate ties break on the
// mint string, so the two grading executions produce identical action logs.

import type { Batch, BotState, OrderInput } from './vendor/makefun-bot.ts';

export interface Params {
  /** Youngest a coin may be, in slots since its CreateEvent, to be bought. */
  minAgeSlots: number;
  /** Oldest a coin may be, in slots since its CreateEvent, to be bought. */
  maxAgeSlots: number;
  /** Real SOL reserve window for entries, in lamports. */
  minRealLamports: bigint;
  maxRealLamports: bigint;
  /** Price versus launch price must sit inside this multiple window. */
  minLaunchMultiple: number;
  maxLaunchMultiple: number;
  /** Short-horizon momentum window and the gain required across it. */
  momentumSlots: number;
  minMomentumGain: number;
  maxMomentumGain: number;
  /** Recent-flow window: buy volume must dominate sell volume by this ratio. */
  flowSlots: number;
  minBuySellRatio: number;
  minRecentBuys: number;
  minRecentBuyers: number;
  minTotalBuyers: number;
  /** Stake: this share of the harness size cap, clamped to the lamport range. */
  capShareBps: bigint;
  minStakeLamports: bigint;
  maxStakeLamports: bigint;
  /** Exit rules, as fractions of entry cost. */
  takeProfit: number;
  stopLoss: number;
  trailArmGain: number;
  trailGiveBack: number;
  maxHoldSlots: number;
  inactiveSlots: number;
  /** Portfolio guards. */
  maxBuys: number;
  equityFloorLamports: bigint;
  buySlippageBps: number;
  sellSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  minAgeSlots: 20,
  maxAgeSlots: 3000,
  minRealLamports: 10_000_000_000n,
  maxRealLamports: 45_000_000_000n,
  minLaunchMultiple: 1.4,
  maxLaunchMultiple: 2.5,
  momentumSlots: 150,
  minMomentumGain: 0.12,
  maxMomentumGain: 0.9,
  flowSlots: 300,
  minBuySellRatio: 3,
  minRecentBuys: 12,
  minRecentBuyers: 8,
  minTotalBuyers: 20,
  capShareBps: 8000n,
  minStakeLamports: 30_000_000n,
  maxStakeLamports: 300_000_000n,
  takeProfit: 0.6,
  stopLoss: -0.12,
  trailArmGain: 0.25,
  trailGiveBack: 0.18,
  maxHoldSlots: 4000,
  inactiveSlots: 400,
  maxBuys: 70,
  equityFloorLamports: 8_000_000_000n,
  buySlippageBps: 600,
  sellSlippageBps: 2000,
};

interface TradeMark {
  slot: number;
  price: number;
  isBuy: boolean;
  quoteLamports: bigint;
  user: string;
}

interface Coin {
  createdSlot: number | null;
  firstPrice: number;
  lastPrice: number;
  lastTradeSlot: number;
  buyers: Set<string>;
  trades: TradeMark[];
  attempts: number;
  cooldownUntilSlot: number;
  enteredSlot: number | null;
  peakGain: number;
}

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

export function createStrategy(params: Params) {
  const coins = new Map<string, Coin>();
  let firstSlot: number | null = null;
  let buysSent = 0;
  const boughtMints = new Set<string>();

  function coinFor(mint: string): Coin {
    let coin = coins.get(mint);
    if (coin === undefined) {
      coin = {
        createdSlot: null,
        firstPrice: 0,
        lastPrice: 0,
        lastTradeSlot: -1,
        buyers: new Set<string>(),
        trades: [],
        attempts: 0,
        cooldownUntilSlot: -1,
        enteredSlot: null,
        peakGain: 0,
      };
      coins.set(mint, coin);
    }
    return coin;
  }

  function observe(batch: Batch): Set<string> {
    const touched = new Set<string>();
    for (const fill of batch.fills) {
      const coin = coins.get(fill.mint);
      if (coin === undefined) continue;
      if (fill.side === 'buy' && fill.status !== 'filled' && coin.attempts < 2) {
        // A rejected or failed buy never opened a position. Allow one retry
        // after a cooldown instead of abandoning a still-qualifying coin.
        boughtMints.delete(fill.mint);
        coin.cooldownUntilSlot = batch.slot + 200;
      }
      if (fill.side === 'sell' && fill.status === 'filled') {
        coin.enteredSlot = null;
        coin.peakGain = 0;
      }
    }
    for (const event of batch.events) {
      const coin = coinFor(event.mint);
      touched.add(event.mint);
      if (event.event === 'CreateEvent') {
        coin.createdSlot = event.slot;
        coin.firstPrice = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        coin.lastPrice = coin.firstPrice;
      } else if (event.event === 'TradeEvent') {
        const price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
        if (coin.firstPrice === 0) coin.firstPrice = price;
        coin.lastPrice = price;
        coin.lastTradeSlot = event.slot;
        if (event.is_buy) coin.buyers.add(event.user);
        coin.trades.push({
          slot: event.slot,
          price,
          isBuy: event.is_buy,
          quoteLamports: BigInt(event.quote_amount),
          user: event.user,
        });
        // Keep only the recent past: every rule below looks back at most a
        // few hundred slots, so older marks are dead weight.
        const cutoff = event.slot - 1200;
        while (coin.trades.length > 0 && coin.trades[0].slot < cutoff) coin.trades.shift();
      }
    }
    return touched;
  }

  function recentFlow(coin: Coin, slot: number, windowSlots: number) {
    let buyVolume = 0n;
    let sellVolume = 0n;
    let buys = 0;
    const buyers = new Set<string>();
    for (const trade of coin.trades) {
      if (trade.slot < slot - windowSlots) continue;
      if (trade.isBuy) {
        buyVolume += trade.quoteLamports;
        buys += 1;
        buyers.add(trade.user);
      } else {
        sellVolume += trade.quoteLamports;
      }
    }
    return { buyVolume, sellVolume, buys, buyers: buyers.size };
  }

  function momentumGain(coin: Coin, slot: number): number | null {
    // Price now versus the last trade at or before the lookback horizon. If
    // the coin is younger than the horizon, its earliest kept trade stands in.
    let reference: TradeMark | null = null;
    for (const trade of coin.trades) {
      if (trade.slot <= slot - params.momentumSlots) reference = trade;
      else break;
    }
    if (reference === null) reference = coin.trades[0] ?? null;
    if (reference === null || reference.price <= 0 || coin.lastPrice <= 0) return null;
    return coin.lastPrice / reference.price - 1;
  }

  function estimatedEquity(state: BotState): bigint {
    let equity = state.cash;
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      // Haircut the mark for curve fees and price impact on the way out.
      equity += BigInt(Math.floor(Number(holding.token_amount) * price * 0.97));
    }
    return equity;
  }

  function exitOrders(state: BotState, batch: Batch): OrderInput[] {
    const orders: OrderInput[] = [];
    const pendingSells = new Set<string>();
    for (const pending of state.pending.values()) {
      if (pending.order.side === 'sell') pendingSells.add(pending.order.mint);
    }
    for (const [mint, holding] of state.positions) {
      if (pendingSells.has(mint)) continue;
      const coin = coinFor(mint);
      if (coin.enteredSlot === null) {
        coin.enteredSlot = batch.slot;
        coin.peakGain = 0;
      }
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      const costPerToken = Number(holding.cost_lamports) / Number(holding.token_amount);
      const gain = costPerToken > 0 ? price / costPerToken - 1 : 0;
      if (gain > coin.peakGain) coin.peakGain = gain;
      const heldSlots = batch.slot - coin.enteredSlot;
      const flow = recentFlow(coin, batch.slot, params.flowSlots);
      const flowReversed =
        heldSlots >= 100 && gain < 0.05 && flow.sellVolume > flow.buyVolume * 2n && flow.sellVolume > 0n;
      const shouldSell =
        gain >= params.takeProfit ||
        gain <= params.stopLoss ||
        (coin.peakGain >= params.trailArmGain && gain <= coin.peakGain - params.trailGiveBack) ||
        heldSlots >= params.maxHoldSlots ||
        (heldSlots >= params.inactiveSlots && batch.slot - coin.lastTradeSlot >= params.inactiveSlots) ||
        curve.real_quote_reserves < 1_000_000_000n ||
        flowReversed;
      if (shouldSell) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: holding.token_amount,
          max_slippage_bps: params.sellSlippageBps,
        });
      }
    }
    return orders;
  }

  interface Candidate {
    mint: string;
    score: number;
    stake: bigint;
  }

  function entryCandidates(state: BotState, batch: Batch, touched: Set<string>): Candidate[] {
    const elapsed = firstSlot === null ? 0 : batch.slot - firstSlot;
    // Guardrail pacing: the entry needs round trips on at least 20 distinct
    // coins. Only late in the window, and only while that bar is still at
    // risk, relax confirmation thresholds rather than miss it entirely.
    const behindPace =
      (elapsed > 45000 && boughtMints.size < 8) || (elapsed > 70000 && boughtMints.size < 20);
    const minBuySellRatio = behindPace ? 1.4 : params.minBuySellRatio;
    const minRecentBuys = behindPace ? 5 : params.minRecentBuys;
    const minRecentBuyers = behindPace ? 3 : params.minRecentBuyers;
    const minTotalBuyers = behindPace ? 7 : params.minTotalBuyers;
    const minMomentumGain = behindPace ? 0.03 : params.minMomentumGain;
    const minRealLamports = behindPace ? 5_000_000_000n : params.minRealLamports;
    const minLaunchMultiple = behindPace ? 1.15 : params.minLaunchMultiple;

    const candidates: Candidate[] = [];
    for (const mint of touched) {
      if (boughtMints.has(mint) || state.positions.has(mint)) continue;
      const coin = coins.get(mint);
      const curve = state.curves.get(mint);
      if (coin === undefined || curve === undefined || curve.complete) continue;
      if (batch.slot < coin.cooldownUntilSlot) continue;
      if (coin.createdSlot === null) continue;
      const age = batch.slot - coin.createdSlot;
      if (age < params.minAgeSlots || age > params.maxAgeSlots) continue;
      if (curve.real_quote_reserves < minRealLamports) continue;
      if (curve.real_quote_reserves > params.maxRealLamports) continue;
      if (coin.firstPrice <= 0 || coin.lastPrice <= 0) continue;
      const launchMultiple = coin.lastPrice / coin.firstPrice;
      if (launchMultiple < minLaunchMultiple) continue;
      if (launchMultiple > params.maxLaunchMultiple) continue;
      if (coin.buyers.size < minTotalBuyers) continue;
      const momentum = momentumGain(coin, batch.slot);
      if (momentum === null) continue;
      if (momentum < minMomentumGain || momentum > params.maxMomentumGain) continue;
      const flow = recentFlow(coin, batch.slot, params.flowSlots);
      if (flow.buys < minRecentBuys || flow.buyers < minRecentBuyers) continue;
      if (flow.buyVolume < flow.sellVolume * BigInt(Math.round(minBuySellRatio * 10)) / 10n) continue;
      const cap = state.maxBuyLamports(mint);
      let stake = (cap * params.capShareBps) / 10_000n;
      if (stake > params.maxStakeLamports) stake = params.maxStakeLamports;
      if (stake < params.minStakeLamports) continue;
      // Rank by confirmed strength: flow dominance, buyer breadth, momentum.
      const ratio = flow.sellVolume === 0n ? 5 : Number(flow.buyVolume) / Number(flow.sellVolume);
      const score = Math.min(ratio, 5) + flow.buyers / 4 + momentum * 2 + coin.buyers.size / 25;
      candidates.push({ mint, score, stake });
    }
    candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    return candidates;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (firstSlot === null) firstSlot = batch.slot;
    const touched = observe(batch);
    const orders = exitOrders(state, batch);

    const { caps } = state.hello;
    if (buysSent >= params.maxBuys) return orders;
    if (estimatedEquity(state) < params.equityFloorLamports) return orders;

    let slots = caps.max_open_positions - state.committedPositionCount();
    // A sell sent this batch does not free its slot until it fills, so only
    // currently free slots may be reused for buys.
    let free = state.freeCashLamports();
    const tx = state.txFeeLamports();
    for (const candidate of entryCandidates(state, batch, touched)) {
      if (slots <= 0) break;
      if (orders.length >= caps.max_orders_per_batch) break;
      if (free < candidate.stake + tx) continue;
      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: candidate.stake,
        max_slippage_bps: params.buySlippageBps,
      });
      const coin = coinFor(candidate.mint);
      coin.attempts += 1;
      boughtMints.add(candidate.mint);
      buysSent += 1;
      free -= candidate.stake + tx;
      slots -= 1;
    }
    return orders;
  }

  return { onBatch };
}
