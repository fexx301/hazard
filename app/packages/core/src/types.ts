export type PoolStatus = 'UNINITIALIZED' | 'INSURED' | 'WATCH' | 'BREACHED';
export type EpochOutcome = 'OPEN' | 'PENDING_SETTLEMENT' | 'SETTLED_CLEAN' | 'SETTLED_BREACHED';
export type BreachType = 'NONE' | 'TERM_DRIFT_TX' | 'STALE_DATA_200' | 'SCHEMA_VIOLATION_200';
export type WarningSignal = 'NONE' | 'LATENCY_SPIKE' | 'HTTP_5XX' | 'POOL_DIVERGENCE';
export type EvidenceMode = 'LIVE_RUN' | 'CAPTURED_REAL_TX' | 'EMPIRICAL_SCAN' | 'SIMULATED_DESK';

export type RefusalCode =
  | 'SPREAD_EXCEEDS_MAX_BPS'
  | 'POST_BREACH_SNIPE_REFUSED'
  | 'SELF_RATING_UNAUTHORIZED'
  | 'POOL_IN_WATCH_LOCK'
  | 'UNGRIEFABLE_TRIGGER_REJECTED'
  | 'COVER_CAP_EXCEEDED'
  | 'STALE_WATCH_ATTESTATION'
  | 'EPOCH_NOT_SETTLED_CLEAN'
  | 'JUNIOR_PREMIUM_ALREADY_CLAIMED';

export const POOL_STATUS_BY_CODE: Record<number, PoolStatus> = {
  0: 'UNINITIALIZED',
  1: 'INSURED',
  2: 'WATCH',
  3: 'BREACHED',
};

export const EPOCH_OUTCOME_BY_CODE: Record<number, EpochOutcome> = {
  0: 'OPEN',
  1: 'PENDING_SETTLEMENT',
  2: 'SETTLED_CLEAN',
  3: 'SETTLED_BREACHED',
};

export const BREACH_TYPE_BY_CODE: Record<number, BreachType> = {
  0: 'NONE',
  1: 'TERM_DRIFT_TX',
  2: 'STALE_DATA_200',
  3: 'SCHEMA_VIOLATION_200',
};

export const BREACH_CODE_BY_TYPE: Record<BreachType, number> = {
  NONE: 0,
  TERM_DRIFT_TX: 1,
  STALE_DATA_200: 2,
  SCHEMA_VIOLATION_200: 3,
};

export interface HcsMessageV1 {
  v: 'hazard.hcs.v1';
  kind: 'CALL_RECEIPT' | 'CANARY_WARNING' | 'BREACH_PROOF_ANCHOR' | 'EPOCH_CLOSE';
  agentId: string;
  ensName: string;
  epochId: number;
  hederaX402TxId?: string;
  saucerswapTxHash?: string;
  breachType: BreachType;
  warningSignal: WarningSignal;
  proofDigest?: string;
  spreadBps?: number;
  sizeMultiplierBps?: number;
  proposedHbar?: string;
  executedHbar?: string;
  decision?: 'ALLOW' | 'REFUSE' | 'SHORT' | 'BREACH' | 'SETTLE';
  refusalCode?: RefusalCode;
  thesis?: string;
  quoteTs?: number;
  observedAt: number;
}

export interface OracleQuoteResponse {
  schema: string;
  pair: 'HBAR-SAUCE';
  recommendedDirection: 'HBAR_TO_SAUCE' | 'HOLD';
  recommendedHbarIn: string;
  fairRateSaucePerHbar: number;
  expectedSauceOut: string;
  slippageBps: number;
  minSauceOut: string;
  quoteTs: number;
  fairValueSource: 'TESTNET_PRE_MOVE_POOL_SNAPSHOT' | 'PRODUCTION_CEX_CONSENSUS';
  commentary: string;
}

export interface HazardFetchOptions {
  ensName: string;
  maxSpreadBps: number;
  coverUsdc: number;
  fullSizeBelowBps?: number;
  maxStalenessSec?: number;
  requireZkTls?: boolean;
  autoFileBreach?: boolean;
  /** Optional override for cached cover policy lotId in current epoch */
  cachedLotId?: string;
  /** Optional headers passed through to paid endpoint */
  headers?: Record<string, string>;
}

export interface HazardFetchResult<T = unknown> {
  status: 'ALLOW' | 'REFUSE';
  refusalCode?: RefusalCode;
  ensSnapshot: {
    marginalSpreadBps: number;
    coverageUsdc: string;
    status: PoolStatus;
  };
  quote: {
    marginalSpreadBps: number;
    effectiveRateBps: number;
    quotedPremiumUsdc: string;
  };
  coverPolicy?: {
    lotId: string;
    cached: boolean;
    coverUsdc: number;
    costPaid: string;
    fillTxHash?: string;
  };
  sizing: {
    marginalSpreadBps: number;
    sizeMultiplierBps: number;
  };
  x402TxId?: string;
  zkProofDigest?: string;
  hcsSequence?: number;
  breachDetected?: {
    breachType: BreachType;
    detail: string;
    proofDigest?: string;
    quoteTs?: number;
    observedAtSec?: number;
    filedOnHederaTxHash?: string;
  };
  response?: T;
}

export interface DeskWalletConfig {
  role: 'OPERATOR' | 'BUYER_LP' | 'HUNTER' | 'MARKET_MOVER';
  evmAddress: string;
  privateKey: string;
  hederaAccountId: string;
}
