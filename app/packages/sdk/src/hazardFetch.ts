import { hashscanTxUrl, reportProgress } from './progress.js';
import { ethers } from 'ethers';
import {
  USD_SCALE,
  computeSpreadSizing,
  formatUsdc6,
  loadDeployments,
  loadDeskWallets,
  loadInterfaces,
  quoteBreachBuyLocal,
  type BreachType,
  type HazardFetchOptions,
  type HazardFetchResult,
  type HcsMessageV1,
  type OracleQuoteResponse,
  type PoolStatus,
  type RefusalCode,
} from '@hazard/core';
import {
  captureZkTlsQuoteProof,
  executeHederaX402Fetch,
  submitHcsMessage,
  type PaidTransportResponse,
} from '@hazard/hedera';
import {
  agentIdFromName,
  ensureHzUsdAndBuyCover,
  quoteSepoliaBreachBuy,
  readSepoliaMarketSnapshot,
  resolveEnsTextV2,
  submitZkTlsBreachOnHedera,
} from './contracts.js';

export interface EnsRiskSnapshot {
  marginalSpreadBps: number;
  coverageUsdc: string;
  status: PoolStatus;
  epochId?: number;
  empiricalFailBps?: number;
  lastHcsSeq?: number;
  resolvedVia: 'ENS_UNIVERSAL_RESOLVER_V2' | 'ENS_GATEWAY' | 'SEPOLIA_HOOK' | 'LOCAL_ADAPTER';
}

export interface CachedCoverPolicy {
  lotId: string;
  epochId: number;
  coverUsdc: number;
  costPaid: string;
  fillTxHash?: string;
}

export interface HazardMarketAdapter {
  getRiskSnapshot: (ensName: string, agentId: string) => Promise<EnsRiskSnapshot>;
  quoteCover: (
    agentId: string,
    sharesUsdc: number,
  ) => Promise<{
    costAtomic: bigint;
    marginalSpreadBps: number;
    effectiveRateBps: number;
    postTradeSpreadBps: number;
  }>;
  buyCover: (
    agentId: string,
    sharesUsdc: number,
    maxCostAtomic: bigint,
  ) => Promise<{ lotId: string; costPaidAtomic: bigint; fillTxHash?: string }>;
  /** ENS agent.successor of a retired supplier (self-healing); adapters without it never follow */
  getSuccessor?: (ensName: string) => Promise<string | null>;
}

export interface HazardClientConfig {
  /** Override buyer wallet (defaults to W2 BUYER_LP from ~/.config/hazard/desks.env) */
  buyerAccountId?: string;
  buyerPrivateKey?: string;
  ensGatewayUrl?: string;
  hcsTopicId?: string;
  expectedPayeeAccountId?: string;
  expectedMaxPriceAtomicUsdc?: bigint;
  pinnedSchemaId?: string;
  /** Disable HCS writes (useful in unit tests) */
  disableHcs?: boolean;
  /** Disable x402 signing (useful in offline unit tests with mocked transport) */
  customFetchTransport?: (url: string, headers: Record<string, string>) => Promise<{
    status: number;
    body: unknown;
    rawText: string;
    txId?: string;
    offeredAmountAtomic?: string;
    offeredPayTo?: string;
  }>;
  /** Override market reads/writes (useful in unit tests or pre-market-registration simulation) */
  marketAdapter?: HazardMarketAdapter;
}

export interface ExtendedHazardFetchResult<T = unknown> extends HazardFetchResult<T> {
  hcsTxId?: string;
  hcsConsensusTs?: number;
  /** Set when the requested supplier was BREACHED and the call followed its ENS agent.successor chain */
  healedFrom?: string[];
  ensName?: string;
}

function validateOracleQuoteSchema(
  body: unknown,
  pinnedSchemaId: string,
): { ok: boolean; reason?: string; quoteTs?: number } {
  if (!body || typeof body !== 'object') {
    return { ok: false, reason: 'Response body is not a JSON object' };
  }
  const obj = body as Record<string, unknown>;
  if (typeof obj.schema === 'string' && obj.schema !== pinnedSchemaId) {
    return {
      ok: false,
      reason: `Schema mismatch: expected ${pinnedSchemaId}, got ${obj.schema}`,
    };
  }
  if (
    typeof obj.quoteTs !== 'number' ||
    !Number.isFinite(obj.quoteTs) ||
    typeof obj.minSauceOut !== 'string' ||
    typeof obj.expectedSauceOut !== 'string' ||
    typeof obj.recommendedHbarIn !== 'string'
  ) {
    return {
      ok: false,
      reason: 'Missing required OracleQuoteResponse fields (quoteTs/minSauceOut/expectedSauceOut)',
    };
  }
  return { ok: true, quoteTs: obj.quoteTs };
}

function createLiveMarketAdapter(
  buyerPrivateKey: string,
  ensGatewayUrl: string,
): HazardMarketAdapter {
  const defaultPool = {
    juniorBond: 4_500n * USD_SCALE,
    seniorLiquidity: 2_000n * USD_SCALE,
    breachOI: 0n,
    baselineSpreadBps: 180,
  };

  return {
    async getSuccessor(ensName: string) {
      return ensName.endsWith('.eth') ? resolveEnsTextV2(ensName, 'agent.successor').catch(() => null) : null;
    },

    async getRiskSnapshot(ensName: string, agentId: string): Promise<EnsRiskSnapshot> {
      // 1. Primary path: resolve live ENSv2 text records through Sepolia UniversalResolver V2 (0x85ed...92cf)
      if (ensName.endsWith('.eth')) {
        try {
          const [spreadStr, covStr, statusStr] = await Promise.all([
            resolveEnsTextV2(ensName, 'agent.risk.spread_bps'),
            resolveEnsTextV2(ensName, 'agent.risk.coverage_usdc'),
            resolveEnsTextV2(ensName, 'agent.risk.status'),
          ]);
          if (spreadStr && statusStr) {
            return {
              marginalSpreadBps: Number(spreadStr),
              coverageUsdc: covStr ?? '0.00',
              status: statusStr as PoolStatus,
              epochId: 1,
              resolvedVia: 'ENS_UNIVERSAL_RESOLVER_V2',
            };
          }
        } catch {}
      }

      // 2. Fallback: ENS CCIP-Read gateway inspector if reachable
      try {
        const res = await fetch(`${ensGatewayUrl}/api/ens/${encodeURIComponent(ensName)}`, {
          signal: AbortSignal.timeout(2500),
        });
        if (res.ok) {
          const j: any = await res.json();
          if (j?.records?.['agent.risk.spread_bps']) {
            return {
              marginalSpreadBps: Number(j.records['agent.risk.spread_bps']),
              coverageUsdc: String(j.records['agent.risk.coverage_usdc'] ?? '6500'),
              status: (j.records['agent.risk.status'] as PoolStatus) ?? 'INSURED',
              epochId: Number(j.epochId ?? 1),
              empiricalFailBps: Number(j.records['agent.risk.empirical_fail_bps'] ?? 0),
              lastHcsSeq: Number(j.records['agent.risk.last_hcs_seq'] ?? 0),
              resolvedVia: 'ENS_GATEWAY',
            };
          }
        }
      } catch {}

      // 3. Fallback directly to live Sepolia HazardHook contract
      try {
        const snap = await readSepoliaMarketSnapshot(agentId);
        if (snap) {
          return {
            marginalSpreadBps: snap.currentSpreadBps,
            coverageUsdc: formatUsdc6(snap.availableCoverAtomic),
            status: snap.status,
            epochId: snap.epochId,
            resolvedVia: 'SEPOLIA_HOOK',
          };
        }
      } catch {}

      // No invented numbers: if neither ENS nor the hook can be read, refuse to price risk at all.
      throw new Error(`Cannot read the live risk of ${ensName} from ENS or the HazardHook; refusing to guess`);
    },

    async quoteCover(agentId: string, sharesUsdc: number) {
      return quoteSepoliaBreachBuy(agentId, sharesUsdc); // live hook quote only; errors propagate
    },

    async buyCover(agentId: string, sharesUsdc: number, maxCostAtomic: bigint) {
      const res = await ensureHzUsdAndBuyCover({
        privateKey: buyerPrivateKey,
        agentNameOrId: agentId,
        sharesUsdc,
        maxCostAtomic,
      });
      return {
        lotId: res.lotId,
        costPaidAtomic: res.costPaidAtomic,
        fillTxHash: res.txHash,
      };
    },
  };
}

export function createHazardClient(config: HazardClientConfig = {}) {
  const deployments = loadDeployments();
  const interfaces = loadInterfaces();

  let buyerAccountId: string = config.buyerAccountId ?? '';
  let buyerPrivateKey: string = config.buyerPrivateKey ?? '';
  if (!buyerAccountId || !buyerPrivateKey) {
    try {
      const wallets = loadDeskWallets();
      buyerAccountId = buyerAccountId || wallets.BUYER_LP.hederaAccountId;
      buyerPrivateKey = buyerPrivateKey || wallets.BUYER_LP.privateKey;
    } catch {
      buyerAccountId = buyerAccountId || deployments.wallets.w2BuyerLp.hederaAccountId;
    }
  }

  const ensGatewayUrl = config.ensGatewayUrl ?? deployments.services?.ensGatewayUrl ?? 'http://localhost:4101';
  const hcsTopicId: string | null = config.hcsTopicId ?? deployments.hederaTestnet?.hcsTopicId ?? null;
  const expectedPayee = config.expectedPayeeAccountId ?? deployments.wallets.w1Operator.hederaAccountId;
  const expectedMaxPriceAtomic = config.expectedMaxPriceAtomicUsdc ?? 10_000n; // $0.01 USDC
  const pinnedSchemaId: string = config.pinnedSchemaId ?? interfaces.oracleQuoteSchema?.pinnedSchemaId ?? 'hazard.quote.v1';

  const market = config.marketAdapter ?? createLiveMarketAdapter(buyerPrivateKey, ensGatewayUrl);
  const policyCache = new Map<string, CachedCoverPolicy>();

  async function logToHcs(msg: HcsMessageV1): Promise<{
    sequenceNumber?: number;
    txId?: string;
    consensusTimestampSec?: number;
  }> {
    if (config.disableHcs || !hcsTopicId || !buyerPrivateKey || !buyerAccountId) {
      return {};
    }
    try {
      const receipt = await submitHcsMessage(buyerAccountId, buyerPrivateKey, hcsTopicId, msg);
      return {
        sequenceNumber: receipt.sequenceNumber,
        txId: receipt.transactionId,
        consensusTimestampSec: receipt.consensusTimestampSec,
      };
    } catch (err: any) {
      console.warn('[hazard.fetch] HCS submit warning:', err?.message ?? err);
      return {};
    }
  }

  async function hazardFetch<T = OracleQuoteResponse>(
    url: string,
    opts: HazardFetchOptions & { followSuccessor?: boolean; _healedFrom?: string[] },
  ): Promise<ExtendedHazardFetchResult<T>> {
    const agentId = agentIdFromName(opts.ensName);
    const fullSizeBelowBps = opts.fullSizeBelowBps ?? 250;
    const maxStalenessSec = opts.maxStalenessSec ?? 60;
    const requireZkTls = opts.requireZkTls ?? true;
    const autoFileBreach = opts.autoFileBreach ?? true;

    // 1. Read ENS / live Sepolia market state
    reportProgress(`Reading the odds for ${opts.ensName} from ENS`);
    const ensSnap = await market.getRiskSnapshot(opts.ensName, agentId);
    const epochId = ensSnap.epochId ?? 1;
    const ensSnapshot = {
      marginalSpreadBps: ensSnap.marginalSpreadBps,
      coverageUsdc: ensSnap.coverageUsdc,
      status: ensSnap.status,
    };

    // 2. Compute v2.4 spread sizing m(s)
    const sizing = computeSpreadSizing(
      ensSnap.marginalSpreadBps,
      fullSizeBelowBps,
      opts.maxSpreadBps,
    );

    const buildRefusal = async (
      refusalCode: RefusalCode,
      quote: { marginalSpreadBps: number; effectiveRateBps: number; quotedPremiumUsdc: string },
      reason: string,
    ): Promise<ExtendedHazardFetchResult<T>> => {
      const hcs = await logToHcs({
        v: 'hazard.hcs.v1',
        kind: 'CALL_RECEIPT',
        agentId,
        ensName: opts.ensName,
        epochId,
        breachType: 'NONE',
        warningSignal: 'NONE',
        spreadBps: quote.marginalSpreadBps,
        sizeMultiplierBps: 0,
        proposedHbar: '1.0',
        executedHbar: '0.0',
        decision: 'REFUSE',
        refusalCode,
        thesis: reason.slice(0, 190),
        observedAt: Math.floor(Date.now() / 1000),
      });
      return {
        status: 'REFUSE',
        refusalCode,
        ensSnapshot,
        quote,
        sizing: { marginalSpreadBps: quote.marginalSpreadBps, sizeMultiplierBps: 0 },
        hcsSequence: hcs.sequenceNumber,
        hcsTxId: hcs.txId,
        hcsConsensusTs: hcs.consensusTimestampSec,
      };
    };

    // 3. Hard status gate: WATCH or BREACHED blocks calls immediately
    if (ensSnap.status === 'WATCH') {
      return buildRefusal(
        'POOL_IN_WATCH_LOCK',
        {
          marginalSpreadBps: ensSnap.marginalSpreadBps,
          effectiveRateBps: ensSnap.marginalSpreadBps,
          quotedPremiumUsdc: '0.00',
        },
        `Pool for ${opts.ensName} is frozen in WATCH lock`,
      );
    }
    if (ensSnap.status === 'BREACHED') {
      // Self-healing: a retired supplier's ENS name points to its successor, a freshly bonded market for the
      // same service. Follow it (at most 3 hops); the successor goes through every gate above and below again.
      const trail = opts._healedFrom ?? [];
      if (opts.followSuccessor !== false && trail.length < 3) {
        const successor = market.getSuccessor ? await market.getSuccessor(opts.ensName) : null;
        if (successor && successor !== opts.ensName && !trail.includes(successor)) {
          reportProgress(`${opts.ensName} is BREACHED; ENS points to its successor ${successor}`);
          const healed = await hazardFetch<T>(url, { ...opts, ensName: successor, _healedFrom: [...trail, opts.ensName] });
          return { ...healed, healedFrom: [...trail, opts.ensName], ensName: successor };
        }
      }
      return buildRefusal(
        'SPREAD_EXCEEDS_MAX_BPS',
        {
          marginalSpreadBps: 10_000,
          effectiveRateBps: 10_000,
          quotedPremiumUsdc: '0.00',
        },
        `Pool for ${opts.ensName} is already SETTLED_BREACHED (spread=10000 bps)`,
      );
    }

    // 4. Quote cover & check cached epoch policy
    const cacheKey = `${agentId}:${epochId}`;
    let cached = policyCache.get(cacheKey);
    if (!cached && opts.cachedLotId) {
      cached = {
        lotId: opts.cachedLotId,
        epochId,
        coverUsdc: opts.coverUsdc,
        costPaid: '0.00',
      };
    }

    let quoteObj = {
      marginalSpreadBps: ensSnap.marginalSpreadBps,
      effectiveRateBps: ensSnap.marginalSpreadBps,
      quotedPremiumUsdc: '0.00',
    };
    let quotedCostAtomic = 0n;

    try {
      reportProgress('Quoting cover on the Uniswap v4 hook');
      const q = await market.quoteCover(agentId, opts.coverUsdc);
      quotedCostAtomic = q.costAtomic;
      quoteObj = {
        marginalSpreadBps: q.marginalSpreadBps,
        effectiveRateBps: q.effectiveRateBps,
        quotedPremiumUsdc: formatUsdc6(q.costAtomic),
      };
    } catch (err: any) {
      if (String(err?.message ?? '').includes('COVER_CAP_EXCEEDED') && !cached) {
        return buildRefusal(
          'COVER_CAP_EXCEEDED',
          quoteObj,
          `Requested cover $${opts.coverUsdc} exceeds Q_cap for ${opts.ensName}`,
        );
      }
    }

    // Recompute sizing with freshest marginal spread from quote
    const liveSizing = computeSpreadSizing(
      quoteObj.marginalSpreadBps,
      fullSizeBelowBps,
      opts.maxSpreadBps,
    );

    // 5. Hard spread refusal gate (v2.4):
    // - If buying new cover, refuse if effectiveRateBps > maxSpreadBps
    // - Even with cached cover, refuse if marginalSpreadBps >= maxSpreadBps (m(s) == 0)
    if ((!cached && quoteObj.effectiveRateBps > opts.maxSpreadBps) || liveSizing.sizeMultiplierBps === 0) {
      return buildRefusal(
        'SPREAD_EXCEEDS_MAX_BPS',
        quoteObj,
        `Spread ${quoteObj.marginalSpreadBps} bps (effective ${quoteObj.effectiveRateBps} bps) exceeds maxSpreadBps=${opts.maxSpreadBps}`,
      );
    }

    // 6. Buy or reuse epoch cover policy
    let coverPolicy: {
      lotId: string;
      cached: boolean;
      coverUsdc: number;
      costPaid: string;
      fillTxHash?: string;
    };

    if (cached && cached.coverUsdc >= opts.coverUsdc) {
      coverPolicy = {
        lotId: cached.lotId,
        cached: true,
        coverUsdc: cached.coverUsdc,
        costPaid: cached.costPaid,
        fillTxHash: cached.fillTxHash,
      };
    } else {
      const maxCost = (quotedCostAtomic * 102n) / 100n + 10n;
      reportProgress(`Buying $${opts.coverUsdc} of cover on Sepolia`);
      const bought = await market.buyCover(agentId, opts.coverUsdc, maxCost);
      reportProgress('Cover bought', bought.fillTxHash ? `https://sepolia.etherscan.io/tx/${bought.fillTxHash}` : undefined);
      const costStr = formatUsdc6(bought.costPaidAtomic);
      policyCache.set(cacheKey, {
        lotId: bought.lotId,
        epochId,
        coverUsdc: opts.coverUsdc,
        costPaid: costStr,
        fillTxHash: bought.fillTxHash,
      });
      coverPolicy = {
        lotId: bought.lotId,
        cached: false,
        coverUsdc: opts.coverUsdc,
        costPaid: costStr,
        fillTxHash: bought.fillTxHash,
      };
    }

    // 7. Execute paid x402 call (Hedera Circle USDC 0.0.429274 via Blocky402)
    let status = 200;
    let responseBody: any = null;
    let x402TxId: string | undefined;
    let offeredAmountAtomic: string | undefined;
    let offeredPayTo: string | undefined;
    let zkProofDigest: string | undefined;
    let capturedOnchainProof: any;

    if (config.customFetchTransport) {
      const res = await config.customFetchTransport(url, opts.headers ?? {});
      status = res.status;
      responseBody = res.body;
      x402TxId = res.txId;
      offeredAmountAtomic = res.offeredAmountAtomic;
      offeredPayTo = res.offeredPayTo;
    } else {
      const useZkTlsTransport =
        requireZkTls &&
        url.startsWith('https://') &&
        process.env.NODE_ENV !== 'test' &&
        process.env.HAZARD_DISABLE_ZKFETCH !== '1';

      const paidTransport = useZkTlsTransport
        ? async (
            targetUrl: string,
            publicHeaders: Record<string, string>,
            secretPaymentHeaders: Record<string, string>,
          ): Promise<PaidTransportResponse> => {
            reportProgress('Proving the paid response with zero-knowledge TLS (about 10 seconds)');
            const zk = await captureZkTlsQuoteProof({
              url: targetUrl,
              method: 'GET',
              publicHeaders,
              secretHeaders: secretPaymentHeaders,
              responseMatches: [
                { type: 'regex', value: '"schema":"(?<schema>[^"]+)"' },
                { type: 'regex', value: '"quoteTs":(?<quoteTs>\\d+)' },
                // the sizing fields too, so the proven response can be checked as a whole quote (not misread as a schema violation)
                { type: 'regex', value: '"recommendedHbarIn":"(?<recommendedHbarIn>[^"]+)"' },
                { type: 'regex', value: '"expectedSauceOut":"(?<expectedSauceOut>[^"]+)"' },
                { type: 'regex', value: '"minSauceOut":"(?<minSauceOut>[^"]+)"' },
              ],
            });
            zkProofDigest = zk.proofDigest;
            capturedOnchainProof = zk.onchainProof;
            // Parse response body from claimInfo or extracted parameters
            // extracted values arrive as strings; quoteTs is numeric in the oracle's JSON
            const ep = (zk.extractedParameters ?? {}) as Record<string, string>;
            let rawText = JSON.stringify({ ...ep, ...(ep.quoteTs !== undefined ? { quoteTs: Number(ep.quoteTs) } : {}) });
            try {
              const paramsObj = JSON.parse(zk.proof.claimData?.parameters || '{}');
              if (typeof paramsObj.responseBody === 'string') rawText = paramsObj.responseBody;
            } catch {}
            return { status: 200, rawText, zkProof: zk };
          }
        : undefined;

      reportProgress('Paying $0.01 for advice over x402 on Hedera');
      const x402Res = await executeHederaX402Fetch<T>({
        url,
        payerAccountId: buyerAccountId,
        payerHexPrivateKey: buyerPrivateKey,
        extraHeaders: opts.headers,
        onChallenge: (req) => {
          offeredAmountAtomic = req.amount;
          offeredPayTo = req.payTo;
        },
        paidTransport,
      });

      status = x402Res.status;
      responseBody = x402Res.body;
      x402TxId = x402Res.txId;
    }

    // 8. Check for verifiable operator-controlled SLA breaches
    const nowSec = Math.floor(Date.now() / 1000);
    let breachDetected: ExtendedHazardFetchResult<T>['breachDetected'];

    if (offeredAmountAtomic && BigInt(offeredAmountAtomic) > expectedMaxPriceAtomic) {
      breachDetected = {
        breachType: 'TERM_DRIFT_TX',
        detail: `x402 price drifted to ${offeredAmountAtomic} atomic USDC (> SLA ${expectedMaxPriceAtomic}); logged on HCS only, on-chain drift filing is disabled until terms are operator-signed`,
        proofDigest: zkProofDigest,
        observedAtSec: nowSec,
      };
    } else if (offeredPayTo && offeredPayTo !== expectedPayee) {
      breachDetected = {
        breachType: 'TERM_DRIFT_TX',
        detail: `x402 payee drifted to ${offeredPayTo} (!= SLA ${expectedPayee}); logged on HCS only, on-chain drift filing is disabled until terms are operator-signed`,
        proofDigest: zkProofDigest,
        observedAtSec: nowSec,
      };
    } else if (status === 200) {
      const schemaCheck = validateOracleQuoteSchema(responseBody, pinnedSchemaId);
      if (!schemaCheck.ok) {
        breachDetected = {
          breachType: 'SCHEMA_VIOLATION_200',
          detail: schemaCheck.reason ?? 'Schema violation on paid 200 OK',
          proofDigest: zkProofDigest,
          observedAtSec: nowSec,
        };
      } else if (
        typeof schemaCheck.quoteTs === 'number' &&
        nowSec - schemaCheck.quoteTs > maxStalenessSec
      ) {
        breachDetected = {
          breachType: 'STALE_DATA_200',
          detail: `Quote age ${nowSec - schemaCheck.quoteTs}s exceeds maxStalenessSec=${maxStalenessSec}s`,
          proofDigest: zkProofDigest,
          quoteTs: schemaCheck.quoteTs,
          observedAtSec: nowSec,
        };
      }
    }

    if (x402TxId) reportProgress('Advice paid for', hashscanTxUrl(x402TxId));
    if (breachDetected) reportProgress(`Breach detected: ${breachDetected.detail}`);
    reportProgress('Writing the decision to the Hedera audit log');
    // 9. Anchor receipt or breach proof to Hedera HCS
    const hcs = await logToHcs({
      v: 'hazard.hcs.v1',
      kind: breachDetected ? 'BREACH_PROOF_ANCHOR' : 'CALL_RECEIPT',
      agentId,
      ensName: opts.ensName,
      epochId,
      hederaX402TxId: x402TxId,
      breachType: breachDetected?.breachType ?? 'NONE',
      warningSignal: 'NONE',
      proofDigest: zkProofDigest,
      spreadBps: liveSizing.marginalSpreadBps,
      sizeMultiplierBps: liveSizing.sizeMultiplierBps,
      decision: breachDetected ? 'BREACH' : 'ALLOW',
      thesis: breachDetected
        ? breachDetected.detail.slice(0, 190)
        : `Paid x402 call allowed under cover lot #${coverPolicy.lotId} (m=${liveSizing.sizeMultiplierBps} bps)`,
      quoteTs:
        typeof responseBody?.quoteTs === 'number' ? responseBody.quoteTs : undefined,
      observedAt: nowSec,
    });

    // 10. Optional on-chain breach filing on Hedera HazardBreachVerifier when we have a real zkProof
    if (
      breachDetected &&
      autoFileBreach &&
      capturedOnchainProof &&
      buyerPrivateKey &&
      (breachDetected.breachType === 'STALE_DATA_200' ||
        breachDetected.breachType === 'SCHEMA_VIOLATION_200')
    ) {
      try {
        const breachCode: 2 | 3 = breachDetected.breachType === 'STALE_DATA_200' ? 2 : 3;
        const hcsTxHash = ethers.keccak256(ethers.toUtf8Bytes(hcs.txId ?? `${agentId}:${nowSec}`));
        reportProgress('Filing the breach proof with the verifier on Hedera');
        const filed = await submitZkTlsBreachOnHedera({
          privateKey: buyerPrivateKey,
          agentNameOrId: agentId,
          epochId,
          breachTypeCode: breachCode,
          onchainProof: capturedOnchainProof,
          hcsConsensusTs: hcs.consensusTimestampSec ?? nowSec,
          hcsTxHash,
        });
        breachDetected.filedOnHederaTxHash = filed.txHash;
        reportProgress('Breach proof verified and recorded on Hedera', filed.hashscanUrl);
      } catch (err: any) {
        console.warn('[hazard.fetch] on-chain breach filing warning:', err?.message ?? err);
      }
    }

    return {
      status: 'ALLOW',
      ensSnapshot,
      quote: quoteObj,
      coverPolicy,
      sizing: liveSizing,
      x402TxId,
      zkProofDigest,
      hcsSequence: hcs.sequenceNumber,
      hcsTxId: hcs.txId,
      hcsConsensusTs: hcs.consensusTimestampSec,
      response: responseBody as T,
      breachDetected,
    };
  }

  return {
    fetch: hazardFetch,
    policyCache,
    clearCache: () => policyCache.clear(),
  };
}

let defaultClient: ReturnType<typeof createHazardClient> | null = null;

export const hazard = {
  fetch<T = OracleQuoteResponse>(
    url: string,
    opts: HazardFetchOptions,
  ): Promise<ExtendedHazardFetchResult<T>> {
    if (!defaultClient) {
      defaultClient = createHazardClient();
    }
    return defaultClient.fetch<T>(url, opts);
  },
  createClient: createHazardClient,
};
