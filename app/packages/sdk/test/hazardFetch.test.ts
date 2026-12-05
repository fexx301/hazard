import test from 'node:test';
import assert from 'node:assert/strict';
import { USD_SCALE, quoteBreachBuyLocal } from '@hazard/core';
import { createHazardClient, type HazardMarketAdapter } from '../src/hazardFetch.js';

function createMockMarket(initial: {
  breachOI: bigint;
  status?: 'INSURED' | 'WATCH' | 'BREACHED';
}): { adapter: HazardMarketAdapter; state: { breachOI: bigint; status: 'INSURED' | 'WATCH' | 'BREACHED'; buys: number } } {
  const state = {
    breachOI: initial.breachOI,
    status: initial.status ?? 'INSURED',
    buys: 0,
  };
  const pool = () => ({
    juniorBond: 4_500n * USD_SCALE,
    seniorLiquidity: 2_000n * USD_SCALE,
    breachOI: state.breachOI,
    baselineSpreadBps: 180,
  });

  const adapter: HazardMarketAdapter = {
    async getRiskSnapshot() {
      const q = quoteBreachBuyLocal(pool(), 1n * USD_SCALE);
      return {
        marginalSpreadBps: state.status === 'BREACHED' ? 10_000 : q.marginalSpreadBps,
        coverageUsdc: '6500.00',
        status: state.status,
        epochId: 1,
        resolvedVia: 'LOCAL_ADAPTER',
      };
    },
    async quoteCover(_agentId, sharesUsdc) {
      const q = quoteBreachBuyLocal(pool(), BigInt(Math.round(sharesUsdc * 1e6)));
      return {
        costAtomic: q.cost,
        marginalSpreadBps: q.marginalSpreadBps,
        effectiveRateBps: q.effectiveRateBps,
        postTradeSpreadBps: q.postTradeSpreadBps,
      };
    },
    async buyCover(_agentId, sharesUsdc) {
      const shares = BigInt(Math.round(sharesUsdc * 1e6));
      const q = quoteBreachBuyLocal(pool(), shares);
      state.breachOI += shares;
      state.buys += 1;
      return { lotId: String(state.buys), costPaidAtomic: q.cost, fillTxHash: '0xmocktx' };
    },
  };

  return { adapter, state };
}

test('hazard.fetch() Beat 1 -> Beat 3 -> Beat 4: buys & caches cover, scales sizing, refuses at >maxSpreadBps', async () => {
  process.env.HAZARD_DISABLE_ZKFETCH = '1';
  const mock = createMockMarket({ breachOI: 0n });
  let httpCalls = 0;

  const client = createHazardClient({
    disableHcs: true,
    marketAdapter: mock.adapter,
    customFetchTransport: async () => {
      httpCalls += 1;
      return {
        status: 200,
        rawText: '{}',
        txId: `0.0.7162784@mock.${httpCalls}`,
        offeredAmountAtomic: '10000',
        offeredPayTo: '0.0.11654585',
        body: {
          schema: 'hazard.quote.v1',
          pair: 'HBAR-SAUCE',
          recommendedDirection: 'HBAR_TO_SAUCE',
          recommendedHbarIn: '1.0',
          fairRateSaucePerHbar: 56.85,
          expectedSauceOut: '56850000',
          slippageBps: 50,
          minSauceOut: '56565750',
          quoteTs: Math.floor(Date.now() / 1000),
          fairValueSource: 'TESTNET_PRE_MOVE_POOL_SNAPSHOT',
          commentary: 'Fresh quote',
        },
      };
    },
  });

  // Beat 1: clean pool (180 bps) -> buys $500 cover, m = 10_000 (100%)
  const r1 = await client.fetch('http://oracle.local/v1/quote?pair=HBAR-SAUCE', {
    ensName: 'price-oracle.hazard.eth',
    maxSpreadBps: 500,
    fullSizeBelowBps: 250,
    coverUsdc: 500,
    requireZkTls: false,
  });
  assert.equal(r1.status, 'ALLOW');
  assert.equal(r1.coverPolicy?.cached, false);
  assert.equal(r1.coverPolicy?.lotId, '1');
  assert.equal(r1.sizing.marginalSpreadBps, 180);
  assert.equal(r1.sizing.sizeMultiplierBps, 10_000);
  assert.equal(mock.state.buys, 1);
  assert.equal(httpCalls, 1);

  // Beat 3: Hunter shorts +416 BREACH -> OI = 916 -> spread ~375 bps -> cached cover reused, m ≈ 5000 (50%)
  mock.state.breachOI += 416n * USD_SCALE;
  const r3 = await client.fetch('http://oracle.local/v1/quote?pair=HBAR-SAUCE', {
    ensName: 'price-oracle.hazard.eth',
    maxSpreadBps: 500,
    fullSizeBelowBps: 250,
    coverUsdc: 500,
    requireZkTls: false,
  });
  assert.equal(r3.status, 'ALLOW');
  assert.equal(r3.coverPolicy?.cached, true);
  assert.equal(mock.state.buys, 1); // Did NOT re-buy cover!
  assert.ok(r3.sizing.marginalSpreadBps >= 370 && r3.sizing.marginalSpreadBps <= 380);
  assert.ok(r3.sizing.sizeMultiplierBps >= 4800 && r3.sizing.sizeMultiplierBps <= 5200);
  assert.equal(httpCalls, 2);

  // Beat 4: Hunter shorts further -> OI = 2,900 -> spread ~2,135 bps -> REFUSE SPREAD_EXCEEDS_MAX_BPS (zero HTTP spend!)
  mock.state.breachOI = 2_900n * USD_SCALE;
  const r4 = await client.fetch('http://oracle.local/v1/quote?pair=HBAR-SAUCE', {
    ensName: 'price-oracle.hazard.eth',
    maxSpreadBps: 500,
    fullSizeBelowBps: 250,
    coverUsdc: 500,
    requireZkTls: false,
  });
  assert.equal(r4.status, 'REFUSE');
  assert.equal(r4.refusalCode, 'SPREAD_EXCEEDS_MAX_BPS');
  assert.equal(r4.sizing.sizeMultiplierBps, 0);
  assert.equal(httpCalls, 2); // Refused BEFORE paying or calling oracle!
});

test('hazard.fetch() refuses POOL_IN_WATCH_LOCK and detects STALE_DATA_200', async () => {
  process.env.HAZARD_DISABLE_ZKFETCH = '1';
  const watchMock = createMockMarket({ breachOI: 0n, status: 'WATCH' });
  const watchClient = createHazardClient({ disableHcs: true, marketAdapter: watchMock.adapter });
  const rWatch = await watchClient.fetch('http://oracle.local/v1/quote', {
    ensName: 'price-oracle.hazard.eth',
    maxSpreadBps: 500,
    coverUsdc: 500,
    requireZkTls: false,
  });
  assert.equal(rWatch.status, 'REFUSE');
  assert.equal(rWatch.refusalCode, 'POOL_IN_WATCH_LOCK');

  // Stale quote detection
  const staleMock = createMockMarket({ breachOI: 0n, status: 'INSURED' });
  const staleClient = createHazardClient({
    disableHcs: true,
    marketAdapter: staleMock.adapter,
    customFetchTransport: async () => ({
      status: 200,
      rawText: '{}',
      txId: '0.0.7162784@stale',
      offeredAmountAtomic: '10000',
      offeredPayTo: '0.0.11654585',
      body: {
        schema: 'hazard.quote.v1',
        pair: 'HBAR-SAUCE',
        recommendedDirection: 'HBAR_TO_SAUCE',
        recommendedHbarIn: '1.0',
        fairRateSaucePerHbar: 56.85,
        expectedSauceOut: '56850000',
        slippageBps: 50,
        minSauceOut: '56565750',
        quoteTs: Math.floor(Date.now() / 1000) - 2400, // 40 min stale!
        fairValueSource: 'TESTNET_PRE_MOVE_POOL_SNAPSHOT',
        commentary: 'Stale fault',
      },
    }),
  });
  const rStale = await staleClient.fetch('http://oracle.local/v1/quote', {
    ensName: 'price-oracle.hazard.eth',
    maxSpreadBps: 500,
    coverUsdc: 500,
    maxStalenessSec: 60,
    requireZkTls: false,
  });
  assert.equal(rStale.status, 'ALLOW');
  assert.equal(rStale.breachDetected?.breachType, 'STALE_DATA_200');
});

test('hazard.fetch() heals: a BREACHED supplier is followed to its ENS successor, which passes every gate again', async () => {
  process.env.HAZARD_DISABLE_ZKFETCH = '1';
  const fresh = createMockMarket({ breachOI: 0n });
  const statusOf: Record<string, 'INSURED' | 'BREACHED'> = { 'old.hazard.eth': 'BREACHED', 'new.hazard.eth': 'INSURED' };
  const adapter = {
    ...fresh.adapter,
    async getRiskSnapshot(ensName: string, agentId: string) {
      const snap = await fresh.adapter.getRiskSnapshot(ensName, agentId);
      return statusOf[ensName] === 'BREACHED' ? { ...snap, status: 'BREACHED' as const, marginalSpreadBps: 10_000 } : snap;
    },
    async getSuccessor(ensName: string) {
      return ensName === 'old.hazard.eth' ? 'new.hazard.eth' : null;
    },
  };
  const transport = async () => ({
    status: 200, rawText: '{}', txId: '0.0.7162784@mock.heal', offeredAmountAtomic: '10000', offeredPayTo: '0.0.11654585',
    body: { schema: 'hazard.quote.v1', pair: 'HBAR-SAUCE', recommendedDirection: 'HBAR_TO_SAUCE', recommendedHbarIn: '1.0',
      fairRateSaucePerHbar: 56.85, expectedSauceOut: '56850000', slippageBps: 50, minSauceOut: '56565750',
      quoteTs: Math.floor(Date.now() / 1000), fairValueSource: 'TESTNET_PRE_MOVE_POOL_SNAPSHOT', commentary: 'Fresh quote' },
  });
  const client = createHazardClient({ disableHcs: true, marketAdapter: adapter, customFetchTransport: transport });
  const opts = { maxSpreadBps: 500, fullSizeBelowBps: 250, coverUsdc: 500, requireZkTls: false };

  const healed = await client.fetch('http://oracle.local/v1/quote?pair=HBAR-SAUCE', { ...opts, ensName: 'old.hazard.eth' });
  assert.equal(healed.status, 'ALLOW');
  assert.deepEqual(healed.healedFrom, ['old.hazard.eth']);
  assert.equal(healed.ensName, 'new.hazard.eth');
  assert.equal(healed.sizing.sizeMultiplierBps, 10_000); // a fresh market: full size again
  assert.equal(fresh.state.buys, 1); // cover bought on the successor

  // no successor on record: still a hard refusal
  delete statusOf['new.hazard.eth'];
  statusOf['lonely.hazard.eth'] = 'BREACHED';
  const refused = await client.fetch('http://oracle.local/v1/quote?pair=HBAR-SAUCE', { ...opts, ensName: 'lonely.hazard.eth' });
  assert.equal(refused.status, 'REFUSE');
});
