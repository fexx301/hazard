export interface CurvePoint {
  openInterestUsdc: number;
  utilizationPct: number;
  marginalSpreadBps: number;
  sizeMultiplierBps: number;
  executedHbarAt1: number;
}

export interface ActivityEvent {
  id: string;
  at: string;
  desk: 'BUYER' | 'HUNTER' | 'ORACLE' | 'MARKET_MOVER' | 'ATTACK_LAB' | 'PROTOCOL';
  kind: string;
  title: string;
  detail: string;
  evidenceMode: 'LIVE_RUN' | 'CAPTURED_REAL_TX' | 'EMPIRICAL_SCAN' | 'SIMULATED_DESK';
  txHash?: string;
  explorerUrl?: string;
  hcsSequence?: number;
  spreadBps?: number;
  spreadAfterBps?: number; // odds after the desk's own cover purchase moved them
  sizeMultiplierBps?: number;
  proposedHbar?: string;
  executedHbar?: string;
  refusalCode?: string;
  market?: string;
  fillMissBps?: number;
  scaledLossUsd?: number;
}

export interface ProgressStage {
  at: string;
  stage: string;
  link?: string;
}

export interface ApiRiskRow {
  id: string;
  url: string;
  checks: number;
  failures: number;
  oddsBps: number;
  coverCostUsdc: string;
  verdict: 'full' | 'reduced' | 'refused';
}

export interface TelemetryRow {
  id: string;
  scope: string;
  url: string;
  listedUsd: number;
  liveHttp: number | null;
  liveAmountUsd: number | null;
  classification: string;
  latencyMs: number;
}

export interface HazardTerminalState {
  updatedAt: string;
  deployments: any;
  walletsAvailable: boolean;
  reclaimBudget: { used: number; limit: number; remaining: number };
  oracle: {
    faultMode: string;
    payTo: string;
    slaPriceAtomicUsdc: string;
    frozenSnapshot: any;
    latestSnapshot: any;
    recentPayments: any[];
  };
  ensGateway: {
    signerAddress: string;
    profile: any;
  };
  interactiveMarket: {
    ensName: string;
    epochId: number;
    status: 'UNINITIALIZED' | 'INSURED' | 'WATCH' | 'BREACHED';
    baselineSpreadBps: number;
    currentSpreadBps: number;
    juniorBondUsdc: string;
    seniorLiquidityUsdc: string;
    qCapUsdc: string;
    breachOIUsdc: string;
    availableCoverUsdc: string;
    utilizationPct: number;
    seniorPremiumsUsdc: string;
    juniorPremiumsUsdc: string;
    cachedBuyerLotId: string | null;
    maxSpreadBps: number;
    fullSizeBelowBps: number;
    coverUsdc: number;
    sizing: { marginalSpreadBps: number; sizeMultiplierBps: number };
    openingCostUsdc?: string;
    quoteForCover: {
      coverUsdc: number;
      costUsdc: string;
      effectiveRateBps: number;
      postTradeSpreadBps: number;
    } | null;
  };
  curveSeries: CurvePoint[];
  liveChain: {
    sepoliaSmokeMarket: any;
    sepoliaPrimaryMarket: any;
    hederaEpoch: any;
    saucerswapPool: {
      pairAddress: string;
      whbarReserveHbar: number;
      sauceReserveTokens: number;
      oneHbarQuoteSauce: number;
      spotSaucePerHbar: number;
      capturedAtSec: number;
    } | null;
    hcsMessages: Array<{
      sequenceNumber: number;
      consensusTimestamp: string;
      consensusTimestampSec: number;
      payerAccountId?: string;
      payload: any;
    }>;
  };
  telemetry: {
    sweptAt: string;
    durationMs: number;
    totalEndpoints: number;
    summary: {
      match: number;
      priceDriftHigher: number;
      priceDriftLower: number;
      deadOrError: number;
      non402Other: number;
      observedHigherOrDeadBps: number;
      observedHigherOnlyBps: number;
      p50LatencyMs: number;
      p95LatencyMs: number;
    };
    nov4BaselineSummary: {
      at: string;
      total: number;
      higher: number;
      deadOrError: number;
      observedHigherBps: number;
    };
    topDriftRows: TelemetryRow[];
    history: Array<any>;
    apiRiskBoard?: { checksPerApi: number; full: number; reduced: number; refused: number; rows: ApiRiskRow[] } | null;
  } | null;
  activity: ActivityEvent[];
  auditHookEntries: any[];
}
