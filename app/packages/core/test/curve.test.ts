import test from 'node:test';
import assert from 'node:assert/strict';
import {
  USD_SCALE,
  capSwapSizeHbar,
  computeQCap,
  computeSpreadSizing,
  formatUsdc6,
  quoteBreachBuyLocal,
} from '../src/curve.js';

test('Spec §1.2 demo pool: B=$4,500, L=$2,000, Q_cap=$6,500, Cost(0->500) ≈ $9.97, effective=199 bps', () => {
  const B = 4_500n * USD_SCALE;
  const L = 2_000n * USD_SCALE;
  assert.equal(computeQCap(B, L), 6_500n * USD_SCALE);

  const q = quoteBreachBuyLocal(
    { juniorBond: B, seniorLiquidity: L, breachOI: 0n, baselineSpreadBps: 180 },
    500n * USD_SCALE,
  );
  assert.equal(q.marginalSpreadBps, 180);
  assert.equal(q.effectiveRateBps, 199);
  assert.equal(formatUsdc6(q.cost), '9.96'); // 9.968... -> 9.96/9.97 exact atomic
  assert.ok(q.cost >= 9_960_000n && q.cost <= 9_980_000n);
  assert.equal(q.postTradeSpreadBps, 238);
  assert.equal(q.seniorPremium + q.juniorPremium, q.cost);
  // 95% senior / 5% junior matching HazardHook.sol lines 300-303
  assert.equal(q.seniorPremium, (q.cost * 9_500n) / 10_000n);
  assert.equal(q.juniorPremium, q.cost - q.seniorPremium);
});

test('Spec §1.1 v2.4 spread-sized trade beats: 180->1.0, 238->1.0, 375->0.5, 2100->0.0', () => {
  assert.equal(computeSpreadSizing(180, 250, 500).sizeMultiplierBps, 10_000);
  assert.equal(computeSpreadSizing(238, 250, 500).sizeMultiplierBps, 10_000);
  assert.equal(computeSpreadSizing(375, 250, 500).sizeMultiplierBps, 5_000);
  assert.equal(computeSpreadSizing(500, 250, 500).sizeMultiplierBps, 0);
  assert.equal(computeSpreadSizing(2100, 250, 500).sizeMultiplierBps, 0);

  assert.equal(capSwapSizeHbar('1.0', '1.0', 10_000), '1.0');
  assert.equal(capSwapSizeHbar('1.0', '1.0', 5_000), '0.5');
  // LLM proposes smaller than cap -> LLM's smaller proposal wins
  assert.equal(capSwapSizeHbar('0.3', '1.0', 5_000), '0.3');
  // LLM proposes larger than cap -> deterministic code cap wins!
  assert.equal(capSwapSizeHbar('2.0', '1.0', 5_000), '0.5');
  assert.equal(capSwapSizeHbar('1.0', '1.0', 0), '0.0');
});

test('Theorem 2: self-sabotage buying full Q_cap yields strictly negative EV', () => {
  const B = 4_500n * USD_SCALE;
  const L = 2_000n * USD_SCALE;
  const qCap = computeQCap(B, L);
  const full = quoteBreachBuyLocal(
    { juniorBond: B, seniorLiquidity: L, breachOI: 0n, baselineSpreadBps: 180 },
    qCap,
  );
  // Operator pays full.cost + loses B, gets at most qCap payout (and forfeits junior share!)
  const netProfit = qCap - full.cost - B;
  assert.ok(netProfit < 0n, `Expected strictly negative EV, got ${netProfit}`);
});
