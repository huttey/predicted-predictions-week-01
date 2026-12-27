// Offline unit tests for Island Calm Probability pure strategy functions.
// Run: node --test tests/strategy.test.mjs   (no network, no keys)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CALM, computeSignal, decideTarget, passesDeadband, capBuyNotional, floorQty } from '../node/bot.mjs';

const EQ = 10_000; // full size = $80, calm half = $40, deadband = $30

test('signal needs 8 prices, fast3 vs slow8, threshold 0.003', () => {
  assert.equal(computeSignal([0.7, 0.7, 0.7]), null);
  assert.equal(computeSignal(Array(8).fill(0.7)), 0);
  assert.equal(computeSignal([0.7, 0.7, 0.7, 0.7, 0.7, 0.72, 0.73, 0.74]), 1);
  assert.equal(computeSignal([0.74, 0.73, 0.72, 0.71, 0.7, 0.68, 0.67, 0.66]), -1);
  // Tiny wiggle stays flat.
  assert.equal(computeSignal([0.7, 0.7, 0.7, 0.7, 0.7, 0.701, 0.701, 0.701]), 0);
});

test('calm entry: flat favorite, tight spread, no position -> half size', () => {
  const d = decideTarget({ price: 0.7, spread: 0.02, signal: 0, qty: 0, equity: EQ });
  assert.equal(d.reason, 'calm-entry-half');
  assert.equal(d.targetNotional, EQ * CALM.defaultMaxPosFrac * 0.5);
  assert.ok(passesDeadband(d.targetNotional, EQ), 'half entry must clear the deadband');
});

test('positive momentum -> full size; flat while holding -> hold, no churn', () => {
  assert.equal(decideTarget({ price: 0.7, spread: 0.01, signal: 1, qty: 0, equity: EQ }).targetNotional, 80);
  const held = decideTarget({ price: 0.7, spread: 0.01, signal: 0, qty: 100, entryPrice: 0.7, equity: EQ });
  assert.equal(held.reason, 'hold');
  assert.equal(held.targetNotional, 70);
});

test('no entry outside the calm band or on a wide spread', () => {
  for (const price of [0.3, 0.54, 0.89, 0.94]) {
    assert.equal(decideTarget({ price, spread: 0.01, signal: 1, qty: 0, equity: EQ }).targetNotional, 0, `price ${price}`);
  }
  assert.equal(decideTarget({ price: 0.7, spread: 0.05, signal: 0, qty: 0, equity: EQ }).targetNotional, 0);
  assert.equal(decideTarget({ price: 0.55, spread: 0.03, signal: 0, qty: 0, equity: EQ }).reason, 'calm-entry-half');
  assert.equal(decideTarget({ price: 0.88, spread: 0.03, signal: 1, qty: 0, equity: EQ }).reason, 'momentum-full');
});

test('exits: negative momentum, take-profit 0.95, stop 0.08 below entry', () => {
  assert.equal(decideTarget({ price: 0.7, signal: -1, qty: 100, entryPrice: 0.7, equity: EQ }).reason, 'negative-momentum');
  assert.equal(decideTarget({ price: 0.95, signal: 1, qty: 100, entryPrice: 0.7, equity: EQ }).reason, 'take-profit');
  assert.equal(decideTarget({ price: 0.62, signal: 0, qty: 100, entryPrice: 0.7, equity: EQ }).reason, 'stop');
  // 0.07 below entry is not a stop yet.
  assert.equal(decideTarget({ price: 0.63, signal: 0, qty: 100, entryPrice: 0.7, equity: EQ }).reason, 'hold');
});

test('a crashed small position can still exit (exit must not be deadband-blocked)', () => {
  // Bought $40 of a 0.80 favorite; it fell to 0.60. Position now ~$30 on
  // $10k equity, right at the 0.3% deadband — the stop exit must go through.
  const qty = 50;
  const d = decideTarget({ price: 0.6, signal: 0, qty, entryPrice: 0.8, equity: EQ });
  assert.equal(d.reason, 'stop');
  const delta = d.targetNotional - qty * 0.6;
  assert.ok(passesDeadband(delta, EQ, d), `exit delta ${delta} blocked by deadband`);
  // Even smaller: $20 left. Still must exit.
  const d2 = decideTarget({ price: 0.5, signal: -1, qty: 40, entryPrice: 0.8, equity: EQ });
  assert.ok(passesDeadband(d2.targetNotional - 20, EQ, d2));
  // But a small non-exit adjustment stays blocked.
  assert.equal(passesDeadband(10, EQ, { targetNotional: 70, reason: 'hold' }), false);
  assert.equal(passesDeadband(-10, EQ, { targetNotional: 70, reason: 'momentum-full' }), false);
});

test('gross cap trims buys at ~8% of equity', () => {
  assert.equal(capBuyNotional(80, 0, EQ), 80);
  assert.equal(capBuyNotional(80, 760, EQ), 40);
  assert.equal(capBuyNotional(80, 800, EQ), 0);
  assert.equal(capBuyNotional(-50, 800, EQ), -50);
});

test('defaults are the calm ones', () => {
  assert.equal(CALM.defaultMaxPosFrac, 0.008);
  assert.equal(CALM.maxContracts, 10);
  assert.equal(CALM.historyLen, 8);
  assert.equal(floorQty(12.345), '12.34');
});
