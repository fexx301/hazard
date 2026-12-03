import test from 'node:test';
import assert from 'node:assert/strict';
import { createHazardAgentRig } from '../src/desks.js';

test('SpreadGuardrailPolicy (Hedera Agent Kit v4 AbstractPolicy) blocks SPREAD_EXCEEDS_MAX_BPS and oversized LLM proposals, allows spread-capped 0.5 HBAR swap', async () => {
  process.env.HAZARD_DISABLE_ZKFETCH = '1';
  process.env.HAZARD_DISABLE_LLM = '1';

  const executedSwaps: Array<{ hbar: string; minOut: bigint }> = [];
  const rig = createHazardAgentRig({
    offlineTestMode: true,
    maxSpreadBps: 500,
    maxSwapHbar: 2.0,
    runtime: {
      disableHcs: true,
      swapExecutor: async (hbar, minOut) => {
        executedSwaps.push({ hbar, minOut });
        return {
          txHash: '0xmock_saucerswap_tx',
          hashscanUrl: 'https://hashscan.io/testnet/transaction/0xmock_saucerswap_tx',
          hbarIn: hbar,
          minSauceOutAtomic: minOut.toString(),
          actualSauceOutAtomic: '28400000',
          actualSauceOut: 28.4,
          effectiveSaucePerHbar: 56.8,
        };
      },
    },
  });

  try {
    // 1. Blocked at 2,100 bps (SPREAD_EXCEEDS_MAX_BPS)
    const blockedSpreadStr = await rig.api.run('saucerswap_swap_tool', {
      ensName: 'price-oracle.hazard.eth',
      poolStatus: 'INSURED',
      marginalSpreadBps: 2100,
      maxSpreadBps: 500,
      sizeMultiplierBps: 0,
      proposedHbar: '1.0',
      advisedHbar: '1.0',
      advisedExpectedSauceOutAtomic: '56850000',
      advisedMinSauceOutAtomic: '56565750',
      thesis: 'Should be blocked by AbstractPolicy',
    });
    const blockedSpread = JSON.parse(blockedSpreadStr);
    assert.equal(blockedSpread.raw.status, 'ERROR');
    assert.match(String(blockedSpread.raw.error ?? blockedSpread.humanMessage), /SPREAD_EXCEEDS_MAX_BPS/);
    assert.equal(executedSwaps.length, 0);

    // 2. Blocked if an unconstrained LLM tries to bypass 50% cap at 375 bps (proposes 1.0 when max is 0.5)
    const blockedOversizeStr = await rig.api.run('saucerswap_swap_tool', {
      ensName: 'price-oracle.hazard.eth',
      poolStatus: 'INSURED',
      marginalSpreadBps: 375,
      maxSpreadBps: 500,
      sizeMultiplierBps: 5000,
      proposedHbar: '1.0',
      advisedHbar: '1.0',
      advisedExpectedSauceOutAtomic: '56850000',
      advisedMinSauceOutAtomic: '56565750',
      skipDeterministicCapForPolicyTest: true,
      thesis: 'Oversized proposal should be blocked by AbstractPolicy',
    });
    const blockedOversize = JSON.parse(blockedOversizeStr);
    assert.equal(blockedOversize.raw.status, 'ERROR');
    assert.match(
      String(blockedOversize.raw.error ?? blockedOversize.humanMessage),
      /GUARDRAIL_SPREAD_CAP_VIOLATION/,
    );
    assert.equal(executedSwaps.length, 0);

    // 3. Allowed when deterministically capped to 0.5 HBAR at 375 bps (m=5000) AND audited by HazardHcsAuditHook!
    const okStr = await rig.api.run('saucerswap_swap_tool', {
      ensName: 'price-oracle.hazard.eth',
      poolStatus: 'INSURED',
      marginalSpreadBps: 375,
      maxSpreadBps: 500,
      sizeMultiplierBps: 5000,
      proposedHbar: '1.0',
      advisedHbar: '1.0',
      advisedExpectedSauceOutAtomic: '56850000',
      advisedMinSauceOutAtomic: '56565750',
      thesis: 'Spread widened to 375 bps; sizing down to 0.5 HBAR',
    });
    const ok = JSON.parse(okStr);
    assert.equal(ok.raw.status, 'SUCCESS');
    assert.equal(ok.raw.executedHbar, '0.5');
    assert.equal(executedSwaps.length, 1);
    assert.equal(executedSwaps[0].hbar, '0.5');
    // Audit hook captured the hazard.hcs.v1 message!
    assert.equal(rig.auditHook.entries.length, 1);
    assert.equal(rig.auditHook.entries[0].hcsMessage?.executedHbar, '0.5');
    assert.equal(rig.auditHook.entries[0].hcsMessage?.sizeMultiplierBps, 5000);
    assert.equal(rig.auditHook.entries[0].hcsMessage?.spreadBps, 375);
  } finally {
    rig.close();
  }
});
