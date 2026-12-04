import { reportProgress } from '@hazard/sdk';
import {
  HederaAgentAPI,
  AgentMode,
  ToolDiscovery,
  type Configuration,
} from '@hashgraph/hedera-agent-kit';
import { AccountId, Client, PrivateKey } from '@hiero-ledger/sdk';
import { loadDeployments, loadDeskWallets } from '@hazard/core';
import { executeMarketMoverShockSwap } from '@hazard/hedera';
import { HazardHcsAuditHook } from './hooks.js';
import { SpreadGuardrailPolicy } from './policies.js';
import { createHazardDeFiPlugin, type HazardPluginRuntime } from './plugin.js';
import { decideBuyerTrade, decideHunterShort } from './llm.js';

export interface HazardAgentRig {
  api: HederaAgentAPI;
  policy: SpreadGuardrailPolicy;
  auditHook: HazardHcsAuditHook;
  close: () => void;
}

/**
 * Builds a live Hedera Agent Kit v4 HederaAgentAPI wired with:
 *  - HazardDeFiPlugin (4 BaseTool subclasses)
 *  - SpreadGuardrailPolicy (AbstractPolicy blocking overspread / oversized swaps)
 *  - HazardHcsAuditHook (AbstractHook logging hazard.hcs.v1 receipts to HCS)
 */
export function createHazardAgentRig(opts: {
  runtime?: Partial<HazardPluginRuntime>;
  maxSpreadBps?: number;
  maxSwapHbar?: number;
  offlineTestMode?: boolean;
} = {}): HazardAgentRig {
  const deployments = loadDeployments();
  let buyerAcc = opts.runtime?.buyerAccountId ?? '';
  let buyerKey = opts.runtime?.buyerPrivateKey ?? '';
  let hunterAcc = opts.runtime?.hunterAccountId ?? '';
  let hunterKey = opts.runtime?.hunterPrivateKey ?? '';

  if (!opts.offlineTestMode && (!buyerKey || !hunterKey)) {
    const wallets = loadDeskWallets();
    buyerAcc = buyerAcc || wallets.BUYER_LP.hederaAccountId;
    buyerKey = buyerKey || wallets.BUYER_LP.privateKey;
    hunterAcc = hunterAcc || wallets.HUNTER.hederaAccountId;
    hunterKey = hunterKey || wallets.HUNTER.privateKey;
  } else {
    buyerAcc = buyerAcc || deployments.wallets.w2BuyerLp.hederaAccountId;
    hunterAcc = hunterAcc || deployments.wallets.w3Hunter.hederaAccountId;
  }

  const hcsTopicId =
    opts.runtime?.hcsTopicId !== undefined
      ? opts.runtime.hcsTopicId
      : (deployments.hederaTestnet?.hcsTopicId ?? null);

  const client = Client.forTestnet();
  if (buyerAcc && buyerKey) {
    const clean = buyerKey.startsWith('0x') ? buyerKey.slice(2) : buyerKey;
    client.setOperator(AccountId.fromString(buyerAcc), PrivateKey.fromStringECDSA(clean));
  }

  const policy = new SpreadGuardrailPolicy({
    maxSpreadBps: opts.maxSpreadBps ?? 500,
    maxSwapHbar: opts.maxSwapHbar ?? 2.0,
  });

  const auditHook = new HazardHcsAuditHook({
    hcsTopicId,
    signerAccountId: buyerAcc,
    signerPrivateKey: buyerKey,
    disableOnchainHcs: opts.offlineTestMode || opts.runtime?.disableHcs,
  });

  const plugin = createHazardDeFiPlugin({
    buyerAccountId: buyerAcc,
    buyerPrivateKey: buyerKey,
    hunterAccountId: hunterAcc,
    hunterPrivateKey: hunterKey,
    hcsTopicId,
    hazardClient: opts.runtime?.hazardClient,
    swapExecutor: opts.runtime?.swapExecutor,
    hunterShortExecutor: opts.runtime?.hunterShortExecutor,
    disableHcs: opts.offlineTestMode || opts.runtime?.disableHcs,
  });

  const configuration: Configuration = {
    plugins: [plugin],
    context: {
      accountId: buyerAcc,
      mode: AgentMode.AUTONOMOUS,
      hooks: [policy, auditHook],
    },
  };

  const discovery = ToolDiscovery.createFromConfiguration(configuration);
  const tools = discovery.getAllTools(configuration.context ?? {}, configuration);
  const api = new HederaAgentAPI(client, configuration.context, tools);

  return {
    api,
    policy,
    auditHook,
    close: () => client.close(),
  };
}

/**
 * Runs Desk 1 (Autonomous Trading Buyer) end-to-end:
 *   1. Calls hazard_paid_fetch_tool (ENS + Uniswap v4 spread/cover + v2.4 m(s) + Blocky402 x402)
 *   2. If REFUSE -> logs refusal, zero SaucerSwap spend
 *   3. If ALLOW -> asks LLM for swap proposal + 1-line thesis, runs saucerswap_swap_tool gated by SpreadGuardrailPolicy
 */
export async function runDesk1BuyerCycle(
  rig: HazardAgentRig,
  params: {
    oracleUrl: string;
    ensName: string;
    maxSpreadBps?: number;
    fullSizeBelowBps?: number;
    coverUsdc?: number;
    maxStalenessSec?: number;
    requireZkTls?: boolean;
  },
) {
  const maxSpreadBps = params.maxSpreadBps ?? 500;
  const fullSizeBelowBps = params.fullSizeBelowBps ?? 250;

  const fetchOutStr = await rig.api.run('hazard_paid_fetch_tool', {
    url: params.oracleUrl,
    ensName: params.ensName,
    maxSpreadBps,
    fullSizeBelowBps,
    coverUsdc: params.coverUsdc ?? 500,
    maxStalenessSec: params.maxStalenessSec ?? 60,
    requireZkTls: params.requireZkTls ?? false,
  });
  const fetchOut = JSON.parse(fetchOutStr);
  const raw = fetchOut.raw?.fetchResult ?? fetchOut.raw ?? fetchOut;

  if (fetchOut.raw?.status === 'ERROR' || raw.status === 'REFUSE') {
    return {
      fetchResult: raw,
      decision: {
        action: 'REFUSE' as const,
        proposedHbar: '0.0',
        thesis: fetchOut.humanMessage ?? `Refused: ${raw.refusalCode}`,
        model: 'guardrail-short-circuit',
      },
      swapResult: null,
    };
  }

  const quote = raw.response;
  const decision = await decideBuyerTrade({
    ensName: params.ensName,
    marginalSpreadBps: raw.sizing.marginalSpreadBps,
    maxSpreadBps,
    fullSizeBelowBps,
    sizeMultiplierBps: raw.sizing.sizeMultiplierBps,
    advisedHbar: quote?.recommendedHbarIn ?? '1.0',
    coverCached: Boolean(raw.coverPolicy?.cached),
    oracleCommentary: quote?.commentary ?? '',
  });

  if (decision.action === 'REFUSE' || !quote?.minSauceOut) {
    return { fetchResult: raw, decision, swapResult: null };
  }

  reportProgress('Swapping on SaucerSwap at the size the odds allow');
  const swapOutStr = await rig.api.run('saucerswap_swap_tool', {
    ensName: params.ensName,
    epochId: 1,
    poolStatus: raw.ensSnapshot?.status ?? 'INSURED',
    marginalSpreadBps: raw.sizing.marginalSpreadBps,
    maxSpreadBps,
    sizeMultiplierBps: raw.sizing.sizeMultiplierBps,
    proposedHbar: decision.proposedHbar,
    advisedHbar: quote.recommendedHbarIn ?? '1.0',
    advisedExpectedSauceOutAtomic: quote.expectedSauceOut,
    advisedMinSauceOutAtomic: quote.minSauceOut,
    thesis: decision.thesis,
    hederaX402TxId: raw.x402TxId,
  });
  const swapOut = JSON.parse(swapOutStr);
  if (swapOut?.raw?.swap?.hashscanUrl) reportProgress(`Swapped ${swapOut.raw.executedHbar} HBAR`, swapOut.raw.swap.hashscanUrl);

  return {
    fetchResult: raw,
    decision,
    swapResult: swapOut.raw ?? swapOut,
  };
}

/**
 * Runs Desk 2 (Canary Risk Hunter): evaluates signal via LLM and buys BREACH cover via W3.
 */
export async function runDesk2HunterShort(
  rig: HazardAgentRig,
  params: {
    ensName: string;
    currentSpreadBps: number;
    warningSignal: 'LATENCY_SPIKE' | 'HTTP_5XX' | 'POOL_DIVERGENCE';
    latencyMs: number;
    poolDivergenceBps: number;
    targetShortUsdc: number;
    /** An operator's explicit instruction (a demo step button): the model still writes the thesis, but the bet is placed. */
    instructed?: boolean;
  },
) {
  const decision = await decideHunterShort(params);
  if (decision.action === 'HOLD') {
    if (!params.instructed) return { decision, shortResult: null };
    decision.thesis = `Instructed bet; model advised hold: ${decision.thesis}`.slice(0, 190); // canary_short_tool caps the thesis at 190
  }
  const outStr = await rig.api.run('canary_short_tool', {
    ensName: params.ensName,
    epochId: 1,
    sharesUsdc: params.targetShortUsdc,
    warningSignal: params.warningSignal,
    thesis: decision.thesis,
  });
  const parsed = JSON.parse(outStr);
  return { decision, shortResult: parsed.raw ?? parsed };
}

/**
 * Executes Act 4 labeled market-moving swap from Wallet 4 (MARKET_MOVER, 0.0.11693472).
 */
export async function runAct4MarketMoverShock(hbarAmountStr = '50.0') {
  const wallets = loadDeskWallets();
  return executeMarketMoverShockSwap(wallets.MARKET_MOVER.privateKey, hbarAmountStr);
}
