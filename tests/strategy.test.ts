// Deterministic unit tests on synthetic harness batches. No network, no
// clock, no randomness: the same batches must always yield the same orders.
// Run with: node --test tests/strategy.test.ts

import assert from 'node:assert/strict';
import test from 'node:test';

import { BotState } from '../vendor/makefun-bot.ts';
import { createStrategy, DEFAULT_PARAMS } from '../strategy.ts';

const MINT = 'A'.repeat(40);
const VIRTUAL_TOKENS = 1_000_000_000_000_000n;

function user(index: number): string {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  return alphabet[index % alphabet.length].repeat(40);
}

function hello() {
  return {
    type: 'hello',
    protocol: 'agent-fun/replay/v2',
    seed: '7',
    universe: {
      program: '6EF8rrecthR5Dkzon8Nwu78hRvfCKubJ14M5uBEwF6P',
      quote: 'SOL',
      mayhem: 'excluded',
      exclude_cashback: true,
      sample: { hash: 'sha256', modulus: 16, residue: 15 },
    },
    capital: { lamports: '10000000000' },
    caps: {
      max_open_positions: 5,
      max_order_bps_of_real_reserve: 100,
      max_orders_per_batch: 16,
      shorts: false,
      leverage: false,
    },
    latency_slots: 2,
    fees: {
      protocol_bps_fallback: 95,
      creator_bps_fallback: 30,
      base_fee_lamports: '5000',
      priority_fee_lamports: '100000',
      failed_tx_bps: 200,
    },
  };
}

function createBatch(seq: number, slot: number) {
  return {
    type: 'batch',
    seq,
    slot,
    events: [
      {
        event: 'CreateEvent',
        mint: MINT,
        slot,
        virtual_token_reserves: VIRTUAL_TOKENS.toString(),
        virtual_quote_reserves: '30000000000',
        real_token_reserves: '800000000000000',
      },
    ],
    marks: [],
    fills: [],
    account: { cash_lamports: '10000000000', positions: [] },
  };
}

function tradeBatch(seq: number, slot: number, virtualQuote: bigint, isBuy: boolean, trader: string, account: object) {
  const realQuote = virtualQuote > 30_000_000_000n ? virtualQuote - 30_000_000_000n : 0n;
  return {
    type: 'batch',
    seq,
    slot,
    events: [
      {
        event: 'TradeEvent',
        mint: MINT,
        slot,
        is_buy: isBuy,
        user: trader,
        quote_amount: '1000000000',
        virtual_token_reserves: VIRTUAL_TOKENS.toString(),
        virtual_quote_reserves: virtualQuote.toString(),
        real_token_reserves: '700000000000000',
        real_quote_reserves: realQuote.toString(),
      },
    ],
    marks: [],
    fills: [],
    account,
  };
}

const EMPTY_ACCOUNT = { cash_lamports: '10000000000', positions: [] };

function runMomentumSequence() {
  const state = new BotState(hello() as never);
  const strategy = createStrategy(DEFAULT_PARAMS);
  const allOrders: unknown[] = [];
  let batch = createBatch(0, 1000);
  state.applyBatch(batch as never);
  allOrders.push(strategy.onBatch(state, batch as never));
  // Twenty distinct buyers lift the virtual reserve from 30 to 49 SOL over
  // 200 slots: launch multiple about 1.63, real reserve about 19 SOL.
  for (let i = 1; i <= 20; i += 1) {
    const virtualQuote = 30_000_000_000n + BigInt(i) * 950_000_000n;
    batch = tradeBatch(i, 1000 + i * 10, virtualQuote, true, user(i), EMPTY_ACCOUNT);
    state.applyBatch(batch as never);
    allOrders.push(strategy.onBatch(state, batch as never));
  }
  return allOrders;
}

test('confirmed momentum from many distinct buyers triggers one paper buy', () => {
  const orders = runMomentumSequence().flat() as Array<{ side: string; mint: string; quote_lamports: bigint }>;
  const buys = orders.filter((order) => order.side === 'buy');
  assert.equal(buys.length, 1);
  assert.equal(buys[0].mint, MINT);
  assert.ok(buys[0].quote_lamports >= DEFAULT_PARAMS.minStakeLamports);
  assert.ok(buys[0].quote_lamports <= DEFAULT_PARAMS.maxStakeLamports);
});

test('the same batches always produce byte-identical orders', () => {
  const render = (value: unknown) =>
    JSON.stringify(value, (_key, entry) => (typeof entry === 'bigint' ? entry.toString() : entry));
  assert.equal(render(runMomentumSequence()), render(runMomentumSequence()));
});

test('sell-dominated flow never triggers a buy', () => {
  const state = new BotState(hello() as never);
  const strategy = createStrategy(DEFAULT_PARAMS);
  let batch = createBatch(0, 1000);
  state.applyBatch(batch as never);
  strategy.onBatch(state, batch as never);
  let buys = 0;
  for (let i = 1; i <= 20; i += 1) {
    const virtualQuote = 30_000_000_000n + BigInt(i) * 950_000_000n;
    batch = tradeBatch(i, 1000 + i * 10, virtualQuote, i % 4 === 0, user(i), EMPTY_ACCOUNT);
    state.applyBatch(batch as never);
    buys += strategy.onBatch(state, batch as never).filter((order) => order.side === 'buy').length;
  }
  assert.equal(buys, 0);
});

test('a position down past the stop-loss is sold in full', () => {
  const state = new BotState(hello() as never);
  const strategy = createStrategy(DEFAULT_PARAMS);
  let batch = createBatch(0, 1000);
  state.applyBatch(batch as never);
  strategy.onBatch(state, batch as never);
  // Hold 1,000,000 token units bought for 0.04 SOL (cost 4e-5 SOL per unit),
  // then a trade marks the curve at 3e-5 SOL per unit: about -25%.
  const account = {
    cash_lamports: '9900000000',
    positions: [{ mint: MINT, token_amount: '1000000', cost_lamports: '40000000' }],
  };
  batch = tradeBatch(1, 1100, 30_000_000_000n, false, user(3), account);
  state.applyBatch(batch as never);
  const orders = strategy.onBatch(state, batch as never);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].side, 'sell');
});
