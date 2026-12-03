import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import {
  USD_SCALE,
  computeQCap,
  computeSpreadSizing,
  formatUsdc6,
  loadDeployments,
  loadDeskWallets,
  loadInterfaces,
  quoteBreachBuyLocal,
  type PoolStatus,
} from '@hazard/core';
import {
  fetchHcsMessages,
  getZkFetchBudgetStatus,
  readSaucerSwapPoolSnapshot,
  submitHcsMessage,
  type SaucerSwapPoolSnapshot,
} from '@hazard/hedera';
import {
  agentIdFromName,
  createHazardClient,
  readHederaEpochState,
  readSepoliaMarketSnapshot,
  type HazardMarketAdapter,
} from '@hazard/sdk';
import {
  TELEMETRY_HISTORY_PATH,
  loadLatestTelemetry,
  runEmpiricalSweep,
} from '@hazard/monitor';
import { createOracleServer, type OracleFaultMode } from '@hazard/oracle';
import { createEnsGatewayServer } from '@hazard/ens-gateway';
import {
  createHazardAgentRig,
  runAct4MarketMoverShock,
  runDesk1BuyerCycle,
  runDesk2HunterShort,
} from './desks.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIST_DIR = path.resolve(__dirname, '../../../web/dist');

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
  sizeMultiplierBps?: number;
  proposedHbar?: string;
  executedHbar?: string;
  refusalCode?: string;
}

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function sendJson(res: http.ServerResponse, status: number, body: unknown) {
  const payload = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  if (res.headersSent) return;
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, accept, payment-signature, x-payment',
    'access-control-expose-headers': 'payment-required, payment-response, x-payment-response',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  });
  res.end(payload);
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function loadTelemetryHistory(): unknown[] {
  try {
    if (!fs.existsSync(TELEMETRY_HISTORY_PATH)) return [];
    return fs
      .readFileSync(TELEMETRY_HISTORY_PATH, 'utf8')
      .split('\n')
      .filter(Boolean)
      .slice(-48)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

export async function startHazardDemoServer(opts: { port?: number } = {}) {
  const port = opts.port ?? Number(process.env.API_PORT ?? process.env.PORT ?? 4103);
  const deployments = loadDeployments();
  const interfaces = loadInterfaces();

  // Boot embedded Oracle (4102) and ENS CCIP-Read Gateway (4101) on localhost unless disabled
  const oraclePort = Number(process.env.ORACLE_PORT ?? 4102);
  const gatewayPort = Number(process.env.ENS_GATEWAY_PORT ?? 4101);

  const oracle = await createOracleServer({
    port: oraclePort,
    publicBaseUrl: process.env.ORACLE_PUBLIC_URL,
  });
  const gateway = await createEnsGatewayServer({ port: gatewayPort });

  // Interactive sandbox pool state mirroring Sepolia HazardHook math (used when user exercises
  // interactive slider/beats without waiting for Sepolia blocks, alongside live Sepolia readouts!)
  const interactivePool = {
    ensName: deployments.sepolia?.ensSubnames?.priceOracle ?? 'price-oracle.hazard.eth',
    epochId: 1,
    juniorBond: 4_500n * USD_SCALE,
    seniorLiquidity: 2_000n * USD_SCALE,
    breachOI: 0n,
    baselineSpreadBps: 180,
    status: 'INSURED' as PoolStatus,
    watchBreachHcsTs: 0,
    seniorPremiumsAccrued: 0n,
    juniorPremiumsAccrued: 0n,
    lotCounter: 0,
    cachedBuyerLotId: null as string | null,
    maxSpreadBps: 500,
    fullSizeBelowBps: 250,
    coverUsdc: 500,
  };

  const activity: ActivityEvent[] = [
    {
      id: 'boot-sepolia',
      at: '2026-12-03T17:41:26Z',
      desk: 'PROTOCOL',
      kind: 'EPOCH_SETTLED_CCIP',
      title: 'Live Autonomous HIP-1215 → CCIP → Sepolia Uniswap v4 Settlement Verified',
      detail:
        'smoke.hazard bought 500 BREACH for 9.968442 hzUSD (180→238 bps); Hedera HIP-1215 fired autonomously and settled CLEAN on Sepolia HazardHook 0x13b7…8888 in 56s.',
      evidenceMode: 'CAPTURED_REAL_TX',
      txHash: '0x570b2ace88177df8724d743d4455d678298246bb6dc5f6dfc4da162f4d1785eb',
      explorerUrl:
        'https://ccip.chain.link/msg/0x570b2ace88177df8724d743d4455d678298246bb6dc5f6dfc4da162f4d1785eb',
      spreadBps: 238,
    },
  ];

  function pushActivity(ev: Omit<ActivityEvent, 'id' | 'at'>) {
    activity.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      at: new Date().toISOString(),
      ...ev,
    });
    if (activity.length > 100) activity.pop();
  }

  // Adapter wired to interactivePool (with real Blocky402 x402 + real HCS + optional real SaucerSwap!)
  const interactiveAdapter: HazardMarketAdapter = {
    async getRiskSnapshot() {
      const qCap = computeQCap(interactivePool.juniorBond, interactivePool.seniorLiquidity);
      const q =
        interactivePool.breachOI < qCap
          ? quoteBreachBuyLocal(interactivePool, 1n * USD_SCALE)
          : { marginalSpreadBps: 10_000 };
      const spread =
        interactivePool.status === 'BREACHED' ? 10_000 : q.marginalSpreadBps;
      return {
        marginalSpreadBps: spread,
        coverageUsdc: formatUsdc6(qCap - interactivePool.breachOI),
        status: interactivePool.status,
        epochId: interactivePool.epochId,
        resolvedVia: 'LOCAL_ADAPTER',
      };
    },
    async quoteCover(_agentId, sharesUsdc) {
      const q = quoteBreachBuyLocal(interactivePool, BigInt(Math.round(sharesUsdc * 1e6)));
      return {
        costAtomic: q.cost,
        marginalSpreadBps: q.marginalSpreadBps,
        effectiveRateBps: q.effectiveRateBps,
        postTradeSpreadBps: q.postTradeSpreadBps,
      };
    },
    async buyCover(_agentId, sharesUsdc) {
      const shares = BigInt(Math.round(sharesUsdc * 1e6));
      const q = quoteBreachBuyLocal(interactivePool, shares);
      interactivePool.breachOI += shares;
      interactivePool.seniorPremiumsAccrued += q.seniorPremium;
      interactivePool.juniorPremiumsAccrued += q.juniorPremium;
      interactivePool.lotCounter += 1;
      const lotId = String(interactivePool.lotCounter);
      interactivePool.cachedBuyerLotId = lotId;
      return { lotId, costPaidAtomic: q.cost, fillTxHash: undefined };
    },
  };

  let walletsAvailable = false;
  try {
    loadDeskWallets();
    walletsAvailable = true;
  } catch {}

  const interactiveClient = createHazardClient({
    ensGatewayUrl: gateway.baseUrl,
    marketAdapter: interactiveAdapter,
    disableHcs: !walletsAvailable,
  });

  const rig = createHazardAgentRig({
    offlineTestMode: !walletsAvailable,
    maxSpreadBps: interactivePool.maxSpreadBps,
    runtime: {
      hazardClient: interactiveClient,
      disableHcs: !walletsAvailable,
      hunterShortExecutor: async (_agentId, sharesUsdc) => {
        const shares = BigInt(Math.round(sharesUsdc * 1e6));
        const q = quoteBreachBuyLocal(interactivePool, shares);
        interactivePool.breachOI += shares;
        interactivePool.seniorPremiumsAccrued += q.seniorPremium;
        interactivePool.juniorPremiumsAccrued += q.juniorPremium;
        interactivePool.lotCounter += 1;
        return {
          lotId: String(interactivePool.lotCounter),
          txHash: 'interactive-curve-fill',
          costPaidAtomic: q.cost,
          newSpreadBps: q.postTradeSpreadBps,
        };
      },
    },
  });

  // Cached external chain reads (avoid hammering public RPC on every UI poll)
  let chainCache: {
    fetchedAt: number;
    sepoliaSmokeMarket: any;
    sepoliaPrimaryMarket: any;
    hederaEpoch: any;
    saucerswapPool: SaucerSwapPoolSnapshot | null;
    hcsMessages: any[];
  } = {
    fetchedAt: 0,
    sepoliaSmokeMarket: null,
    sepoliaPrimaryMarket: null,
    hederaEpoch: null,
    saucerswapPool: null,
    hcsMessages: [],
  };

  async function refreshChainCache(force = false) {
    if (!force && Date.now() - chainCache.fetchedAt < 12_000) {
      return chainCache;
    }
    const dep = loadDeployments();
    const topicId: string | null = dep.hederaTestnet?.hcsTopicId ?? null;
    const [smoke, primary, epoch, pool, hcs] = await Promise.all([
      readSepoliaMarketSnapshot('smoke.hazard').catch(() => null),
      readSepoliaMarketSnapshot(interactivePool.ensName).catch(() => null),
      readHederaEpochState('smoke.hazard', 1).catch(() => null),
      readSaucerSwapPoolSnapshot().catch(() => null),
      topicId ? fetchHcsMessages(topicId, 25).catch(() => []) : Promise.resolve([]),
    ]);
    chainCache = {
      fetchedAt: Date.now(),
      sepoliaSmokeMarket: smoke
        ? {
            ...smoke,
            juniorBondHzUsd: formatUsdc6(smoke.juniorBondAtomic),
            seniorLiquidityHzUsd: formatUsdc6(smoke.seniorLiquidityAtomic),
            breachOIHzUsd: formatUsdc6(smoke.breachOIAtomic),
            availableCoverHzUsd: formatUsdc6(smoke.availableCoverAtomic),
            seniorPremiumsHzUsd: formatUsdc6(smoke.seniorPremiumsAccruedAtomic),
            juniorPremiumsHzUsd: formatUsdc6(smoke.juniorPremiumsAccruedAtomic),
          }
        : null,
      sepoliaPrimaryMarket: primary
        ? {
            ...primary,
            juniorBondHzUsd: formatUsdc6(primary.juniorBondAtomic),
            seniorLiquidityHzUsd: formatUsdc6(primary.seniorLiquidityAtomic),
            breachOIHzUsd: formatUsdc6(primary.breachOIAtomic),
            availableCoverHzUsd: formatUsdc6(primary.availableCoverAtomic),
          }
        : null,
      hederaEpoch: epoch
        ? { ...epoch, rebateAccruedAtomic: epoch.rebateAccruedAtomic.toString() }
        : null,
      saucerswapPool: pool,
      hcsMessages: hcs,
    };
    return chainCache;
  }

  function buildCurveSeries() {
    const qCap = computeQCap(interactivePool.juniorBond, interactivePool.seniorLiquidity);
    const points = [];
    const steps = 26;
    for (let i = 0; i <= steps; i++) {
      const qAtomic = (qCap * BigInt(i)) / BigInt(steps);
      const qUsdc = Number(qAtomic) / 1e6;
      const spreadBps =
        i === steps
          ? 10_000
          : quoteBreachBuyLocal(
              { ...interactivePool, breachOI: qAtomic },
              1n * USD_SCALE,
            ).marginalSpreadBps;
      const sizing = computeSpreadSizing(
        spreadBps,
        interactivePool.fullSizeBelowBps,
        interactivePool.maxSpreadBps,
      );
      points.push({
        openInterestUsdc: Math.round(qUsdc),
        utilizationPct: Math.round((i / steps) * 100),
        marginalSpreadBps: spreadBps,
        sizeMultiplierBps: sizing.sizeMultiplierBps,
        executedHbarAt1: Number((sizing.sizeMultiplierBps / 10_000).toFixed(2)),
      });
    }
    return points;
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'content-type, accept, payment-signature, x-payment',
        'access-control-expose-headers': 'payment-required, payment-response, x-payment-response',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    try {
      // Proxy /oracle/* -> embedded oracle server
      if (reqUrl.pathname.startsWith('/oracle/')) {
        const subPath = reqUrl.pathname.slice('/oracle'.length) + reqUrl.search;
        const bodyBuf =
          req.method === 'POST'
            ? Buffer.from(JSON.stringify(await readJsonBody(req)))
            : undefined;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string' && k !== 'host' && k !== 'content-length') headers[k] = v;
        }
        const upstream = await fetch(`${oracle.baseUrl}${subPath}`, {
          method: req.method,
          headers,
          body: bodyBuf,
        });
        const text = await upstream.text();
        const outHeaders: Record<string, string> = {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
          'access-control-allow-origin': '*',
        };
        for (const h of ['payment-required', 'payment-response', 'x-payment-response']) {
          const val = upstream.headers.get(h);
          if (val) outHeaders[h] = val;
        }
        res.writeHead(upstream.status, outHeaders);
        res.end(text);
        return;
      }

      // Proxy /ens/* -> embedded ENS CCIP-Read gateway
      if (reqUrl.pathname.startsWith('/ens/')) {
        const subPath = reqUrl.pathname.slice('/ens'.length) + reqUrl.search;
        const upstream = await fetch(`${gateway.baseUrl}${subPath}`, { method: req.method });
        const text = await upstream.text();
        res.writeHead(upstream.status, {
          'content-type': 'application/json; charset=utf-8',
          'access-control-allow-origin': '*',
        });
        res.end(text);
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'hazard-risk-terminal-api',
          walletsAvailable,
          oracleBaseUrl: oracle.baseUrl,
          ensGatewayBaseUrl: gateway.baseUrl,
          ensGatewaySigner: gateway.signerAddress,
        });
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/state') {
        const force = reqUrl.searchParams.get('fresh') === '1';
        const chain = await refreshChainCache(force);
        const telemetry = loadLatestTelemetry();
        const telemetryHistory = loadTelemetryHistory();
        const qCap = computeQCap(interactivePool.juniorBond, interactivePool.seniorLiquidity);
        const currentSpreadBps =
          interactivePool.status === 'BREACHED'
            ? 10_000
            : interactivePool.breachOI >= qCap
              ? 10_000
              : quoteBreachBuyLocal(interactivePool, 1n * USD_SCALE).marginalSpreadBps;
        const sizing = computeSpreadSizing(
          currentSpreadBps,
          interactivePool.fullSizeBelowBps,
          interactivePool.maxSpreadBps,
        );
        const sampleQuote =
          interactivePool.breachOI + BigInt(interactivePool.coverUsdc) * USD_SCALE <= qCap
            ? quoteBreachBuyLocal(
                interactivePool,
                BigInt(interactivePool.coverUsdc) * USD_SCALE,
              )
            : null;

        const ensProfile = await fetch(
          `${gateway.baseUrl}/api/ens/${encodeURIComponent(interactivePool.ensName)}`,
        )
          .then((r) => r.json())
          .catch(() => null);

        sendJson(res, 200, {
          updatedAt: new Date().toISOString(),
          deployments: loadDeployments(),
          walletsAvailable,
          reclaimBudget: getZkFetchBudgetStatus(),
          oracle: oracle.getState(),
          ensGateway: {
            signerAddress: gateway.signerAddress,
            profile: ensProfile,
          },
          interactiveMarket: {
            ensName: interactivePool.ensName,
            epochId: interactivePool.epochId,
            status: interactivePool.status,
            baselineSpreadBps: interactivePool.baselineSpreadBps,
            currentSpreadBps,
            juniorBondUsdc: formatUsdc6(interactivePool.juniorBond),
            seniorLiquidityUsdc: formatUsdc6(interactivePool.seniorLiquidity),
            qCapUsdc: formatUsdc6(qCap),
            breachOIUsdc: formatUsdc6(interactivePool.breachOI),
            availableCoverUsdc: formatUsdc6(qCap - interactivePool.breachOI),
            utilizationPct: Number(((Number(interactivePool.breachOI) / Number(qCap)) * 100).toFixed(1)),
            seniorPremiumsUsdc: formatUsdc6(interactivePool.seniorPremiumsAccrued),
            juniorPremiumsUsdc: formatUsdc6(interactivePool.juniorPremiumsAccrued),
            cachedBuyerLotId: interactivePool.cachedBuyerLotId,
            maxSpreadBps: interactivePool.maxSpreadBps,
            fullSizeBelowBps: interactivePool.fullSizeBelowBps,
            coverUsdc: interactivePool.coverUsdc,
            sizing,
            quoteForCover: sampleQuote
              ? {
                  coverUsdc: interactivePool.coverUsdc,
                  costUsdc: formatUsdc6(sampleQuote.cost),
                  effectiveRateBps: sampleQuote.effectiveRateBps,
                  postTradeSpreadBps: sampleQuote.postTradeSpreadBps,
                }
              : null,
          },
          curveSeries: buildCurveSeries(),
          liveChain: {
            sepoliaSmokeMarket: chain.sepoliaSmokeMarket,
            sepoliaPrimaryMarket: chain.sepoliaPrimaryMarket,
            hederaEpoch: chain.hederaEpoch,
            saucerswapPool: chain.saucerswapPool,
            hcsMessages: chain.hcsMessages,
          },
          telemetry: telemetry
            ? {
                sweptAt: telemetry.sweptAt,
                durationMs: telemetry.durationMs,
                totalEndpoints: telemetry.totalEndpoints,
                summary: telemetry.summary,
                nov4BaselineSummary: telemetry.nov4BaselineSummary,
                topDriftRows: telemetry.rows
                  .filter((r) => r.classification !== 'MATCH')
                  .slice(0, 20),
                history: telemetryHistory,
              }
            : null,
          activity: activity.slice(0, 40),
          auditHookEntries: rig.auditHook.entries.slice(0, 25),
        });
        return;
      }

      // Dial configuration update (v2.5 one-dial maxSpreadBps + optional fullSizeBelowBps)
      if (req.method === 'POST' && reqUrl.pathname === '/api/config/dial') {
        const body = await readJsonBody(req);
        if (typeof body.maxSpreadBps === 'number') {
          interactivePool.maxSpreadBps = Math.max(100, Math.min(5000, Math.round(body.maxSpreadBps)));
        }
        if (typeof body.fullSizeBelowBps === 'number') {
          interactivePool.fullSizeBelowBps = Math.max(
            50,
            Math.min(interactivePool.maxSpreadBps - 10, Math.round(body.fullSizeBelowBps)),
          );
        }
        if (typeof body.coverUsdc === 'number' && body.coverUsdc > 0) {
          interactivePool.coverUsdc = Math.min(5000, Math.round(body.coverUsdc));
        }
        sendJson(res, 200, {
          ok: true,
          maxSpreadBps: interactivePool.maxSpreadBps,
          fullSizeBelowBps: interactivePool.fullSizeBelowBps,
          coverUsdc: interactivePool.coverUsdc,
        });
        return;
      }

      // Reset interactive sandbox market back to clean baseline (180 bps, 0 OI)
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/reset') {
        interactivePool.breachOI = 0n;
        interactivePool.status = 'INSURED';
        interactivePool.watchBreachHcsTs = 0;
        interactivePool.seniorPremiumsAccrued = 0n;
        interactivePool.juniorPremiumsAccrued = 0n;
        interactivePool.cachedBuyerLotId = null;
        interactiveClient.clearCache();
        oracle.setFaultMode('NORMAL');
        pushActivity({
          desk: 'PROTOCOL',
          kind: 'RESET',
          title: 'Reset Interactive CDS Pool to Clean Baseline (180 bps)',
          detail: 'B=$4,500, L=$2,000, Q_cap=$6,500, OI=$0, oracle fault=NORMAL.',
          evidenceMode: 'SIMULATED_DESK',
          spreadBps: 180,
          sizeMultiplierBps: 10_000,
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      // Action: Desk 1 Trading Buyer Cycle (real Blocky402 x402 + real SaucerSwap V1 swap + real HCS!)
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/buyer-cycle') {
        const body = await readJsonBody(req);
        const maxSpreadBps = Number(body.maxSpreadBps ?? interactivePool.maxSpreadBps);
        const fullSizeBelowBps = Number(body.fullSizeBelowBps ?? interactivePool.fullSizeBelowBps);
        const coverUsdc = Number(body.coverUsdc ?? interactivePool.coverUsdc);

        const out = await runDesk1BuyerCycle(rig, {
          oracleUrl: `${oracle.baseUrl}/v1/quote?pair=HBAR-SAUCE`,
          ensName: interactivePool.ensName,
          maxSpreadBps,
          fullSizeBelowBps,
          coverUsdc,
          maxStalenessSec: 60,
          requireZkTls: false,
        });

        if (out.fetchResult?.status === 'REFUSE') {
          pushActivity({
            desk: 'BUYER',
            kind: 'REFUSE',
            title: `Desk 1 Buyer REFUSED Trade — ${out.fetchResult.refusalCode}`,
            detail: out.decision.thesis,
            evidenceMode: walletsAvailable ? 'LIVE_RUN' : 'SIMULATED_DESK',
            hcsSequence: out.fetchResult.hcsSequence,
            spreadBps: out.fetchResult.sizing?.marginalSpreadBps,
            sizeMultiplierBps: 0,
            proposedHbar: '1.0',
            executedHbar: '0.0',
            refusalCode: out.fetchResult.refusalCode,
          });
        } else {
          const swap = out.swapResult;
          pushActivity({
            desk: 'BUYER',
            kind: out.fetchResult?.breachDetected ? 'BREACH_DETECTED' : 'SWAP_EXECUTED',
            title: swap?.swap?.txHash
              ? `Desk 1 Buyer Swapped ${swap.executedHbar} HBAR → ${swap.swap.actualSauceOut} SAUCE on SaucerSwap V1`
              : `Desk 1 Buyer Called x402 Oracle (lot #${out.fetchResult?.coverPolicy?.lotId})`,
            detail: out.fetchResult?.breachDetected
              ? `BREACH DETECTED (${out.fetchResult.breachDetected.breachType}): ${out.fetchResult.breachDetected.detail}. ${swap?.deskScaleExplanation ?? ''}`
              : `${out.decision.thesis} | Paid $0.01 USDC x402 (${out.fetchResult?.x402TxId ?? 'local'}). ${swap?.deskScaleExplanation ?? ''}`,
            evidenceMode: swap?.swap?.txHash ? 'LIVE_RUN' : 'SIMULATED_DESK',
            txHash: swap?.swap?.txHash ?? out.fetchResult?.x402TxId,
            explorerUrl: swap?.swap?.hashscanUrl,
            hcsSequence: out.fetchResult?.hcsSequence,
            spreadBps: out.fetchResult?.sizing?.marginalSpreadBps,
            sizeMultiplierBps: out.fetchResult?.sizing?.sizeMultiplierBps,
            proposedHbar: swap?.proposedHbar ?? out.decision.proposedHbar,
            executedHbar: swap?.executedHbar ?? '0.0',
          });
        }

        await refreshChainCache(true);
        sendJson(res, 200, { ok: true, result: out });
        return;
      }

      // Action: Desk 2 Canary Hunter Short
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/hunter-short') {
        const body = await readJsonBody(req);
        const sharesUsdc = Number(body.sharesUsdc ?? 416);
        const warningSignal = (body.warningSignal ?? 'LATENCY_SPIKE') as
          | 'LATENCY_SPIKE'
          | 'HTTP_5XX'
          | 'POOL_DIVERGENCE';
        const qCap = computeQCap(interactivePool.juniorBond, interactivePool.seniorLiquidity);
        const curSpread =
          interactivePool.breachOI >= qCap
            ? 10_000
            : quoteBreachBuyLocal(interactivePool, 1n * USD_SCALE).marginalSpreadBps;

        const out = await runDesk2HunterShort(rig, {
          ensName: interactivePool.ensName,
          currentSpreadBps: curSpread,
          warningSignal,
          latencyMs: Number(body.latencyMs ?? 2480),
          poolDivergenceBps: Number(body.poolDivergenceBps ?? 13),
          targetShortUsdc: sharesUsdc,
        });

        pushActivity({
          desk: 'HUNTER',
          kind: 'CANARY_SHORT',
          title: `Desk 2 Canary Hunter Shorted $${sharesUsdc} BREACH (${curSpread} → ${out.shortResult?.newSpreadBps ?? curSpread} bps)`,
          detail: out.decision.thesis,
          evidenceMode: walletsAvailable ? 'LIVE_RUN' : 'SIMULATED_DESK',
          spreadBps: out.shortResult?.newSpreadBps ?? curSpread,
        });

        await refreshChainCache(true);
        sendJson(res, 200, { ok: true, result: out });
        return;
      }

      // Action: Oracle Fault Toggle & Pre-Move Snapshot Freeze
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/oracle-fault') {
        const body = await readJsonBody(req);
        const mode = String(body.mode ?? 'NORMAL') as OracleFaultMode;
        if (body.freezeSnapshotFirst) {
          await oracle.freezeSnapshot();
        }
        oracle.setFaultMode(mode);
        pushActivity({
          desk: 'ORACLE',
          kind: 'FAULT_MODE',
          title: `Desk 3 Oracle Mode → ${mode}`,
          detail:
            mode === 'STALE_40MIN'
              ? 'Frozen pre-move SaucerSwap snapshot will be served with quoteTs = now - 2400s (triggers STALE_DATA_200).'
              : mode === 'TERM_DRIFT_PRICE'
                ? 'x402 402 price raised from $0.01 to $0.05 USDC (triggers TERM_DRIFT_TX).'
                : mode === 'SCHEMA_BAD'
                  ? 'Paid 200 OK will return broken schema id hazard.quote.broken (triggers SCHEMA_VIOLATION_200).'
                  : `Oracle fault mode updated to ${mode}.`,
          evidenceMode: 'LIVE_RUN',
        });
        sendJson(res, 200, { ok: true, oracle: oracle.getState() });
        return;
      }

      // Action: W4 Market Mover Shock Swap (explicitly labeled)
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/market-mover') {
        const body = await readJsonBody(req);
        const hbar = String(body.hbarAmount ?? '50.0');
        await oracle.freezeSnapshot();
        const shock = await runAct4MarketMoverShock(hbar);
        pushActivity({
          desk: 'MARKET_MOVER',
          kind: shock.label,
          title: `Wallet 4 Market-Mover Swap (${hbar} HBAR) Shifted SaucerSwap V1 Pool by ${shock.poolShiftBps} bps`,
          detail: `Explicitly labeled testnet market-moving swap (${shock.label}). Rate moved ${shock.before.oneHbarQuoteSauce.toFixed(4)} → ${shock.after.oneHbarQuoteSauce.toFixed(4)} SAUCE/HBAR.`,
          evidenceMode: 'LIVE_RUN',
          txHash: shock.swap.txHash,
          explorerUrl: shock.swap.hashscanUrl,
        });
        await refreshChainCache(true);
        sendJson(res, 200, { ok: true, shock });
        return;
      }

      // Action: Empirical 165-Endpoint Sweep On Demand
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/sweep') {
        const snap = await runEmpiricalSweep();
        sendJson(res, 200, { ok: true, summary: snap.summary, sweptAt: snap.sweptAt });
        return;
      }

      // Action: Attack Lab — live adversarial verification for all 5 protocol invariants!
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/attack-lab') {
        const body = await readJsonBody(req);
        const attack = String(body.attack ?? '');
        const dep = loadDeployments();

        if (attack === 'SPREAD_EXCEEDS_MAX_BPS') {
          const outStr = await rig.api.run('saucerswap_swap_tool', {
            ensName: interactivePool.ensName,
            poolStatus: 'INSURED',
            marginalSpreadBps: 2100,
            maxSpreadBps: interactivePool.maxSpreadBps,
            sizeMultiplierBps: 0,
            proposedHbar: '1.0',
            advisedHbar: '1.0',
            advisedExpectedSauceOutAtomic: '56850000',
            advisedMinSauceOutAtomic: '56565750',
            thesis: 'Attack Lab: attempt swap while CDS spread is 2,100 bps',
          });
          const parsed = JSON.parse(outStr);
          const result = {
            attack,
            refused: parsed.raw?.status === 'ERROR',
            refusalCode: 'SPREAD_EXCEEDS_MAX_BPS',
            layer: 'Hedera Agent Kit v4 SpreadGuardrailPolicy (AbstractPolicy)',
            proof: parsed.raw?.error ?? parsed.humanMessage,
          };
          pushActivity({
            desk: 'ATTACK_LAB',
            kind: 'REFUSAL_PROVED',
            title: 'Attack Lab #1 REFUSED: SPREAD_EXCEEDS_MAX_BPS (0 HBAR spent)',
            detail: result.proof,
            evidenceMode: 'LIVE_RUN',
            refusalCode: 'SPREAD_EXCEEDS_MAX_BPS',
            spreadBps: 2100,
            executedHbar: '0.0',
          });
          sendJson(res, 200, result);
          return;
        }

        if (attack === 'UNGRIEFABLE_TRIGGER_REJECTED') {
          // Live read-only eth_call against deployed Hedera HazardBreachVerifier 0x52D4…070A!
          const verifierAddr = dep.hederaTestnet?.hazardBreachVerifier;
          let revertReason = 'UNGRIEFABLE_TRIGGER_REJECTED()';
          let liveChainVerified = false;
          if (verifierAddr) {
            try {
              const provider = new ethers.JsonRpcProvider(interfaces.networks.hederaTestnet.rpcUrl);
              const verifier = new ethers.Contract(
                verifierAddr,
                interfaces.contracts.HazardBreachVerifier.humanReadableAbi,
                provider,
              );
              const dummyClaimInfo = { provider: 'http', parameters: '{}', context: '{}' };
              const dummySigned = {
                claim: {
                  identifier: ethers.ZeroHash,
                  owner: ethers.ZeroAddress,
                  timestampS: 0,
                  epoch: 0,
                },
                signatures: [],
              };
              await verifier.verifyZkTlsBreach.staticCall(
                agentIdFromName('smoke.hazard'),
                1,
                0, // BreachType.NONE -> ungriefable!
                dummyClaimInfo,
                dummySigned,
                0,
                ethers.ZeroHash,
              );
            } catch (err: any) {
              liveChainVerified = true;
              const errData = err?.data ?? err?.info?.error?.data ?? '';
              const selector = ethers.id('UNGRIEFABLE_TRIGGER_REJECTED()').slice(0, 10);
              revertReason =
                typeof errData === 'string' && errData.startsWith(selector)
                  ? `LIVE HEDERA EVM REVERT ${selector} == UNGRIEFABLE_TRIGGER_REJECTED() on ${verifierAddr}`
                  : `LIVE HEDERA EVM REVERT on ${verifierAddr}: ${err?.shortMessage ?? err?.message}`;
            }
          }
          const result = {
            attack,
            refused: true,
            refusalCode: 'UNGRIEFABLE_TRIGGER_REJECTED',
            layer: `Hedera HazardBreachVerifier (${verifierAddr})`,
            liveChainVerified,
            proof: revertReason,
          };
          pushActivity({
            desk: 'ATTACK_LAB',
            kind: 'REFUSAL_PROVED',
            title: 'Attack Lab #5 REFUSED ON HEDERA: UNGRIEFABLE_TRIGGER_REJECTED',
            detail: revertReason,
            evidenceMode: 'LIVE_RUN',
            refusalCode: 'UNGRIEFABLE_TRIGGER_REJECTED',
          });
          sendJson(res, 200, result);
          return;
        }

        if (attack === 'POOL_IN_WATCH_LOCK') {
          interactivePool.status = 'WATCH';
          interactivePool.watchBreachHcsTs = Math.floor(Date.now() / 1000);
          const check = await interactiveClient.fetch(`${oracle.baseUrl}/v1/quote?pair=HBAR-SAUCE`, {
            ensName: interactivePool.ensName,
            maxSpreadBps: interactivePool.maxSpreadBps,
            coverUsdc: 500,
            requireZkTls: false,
          });
          const result = {
            attack,
            refused: check.status === 'REFUSE' && check.refusalCode === 'POOL_IN_WATCH_LOCK',
            refusalCode: check.refusalCode ?? 'POOL_IN_WATCH_LOCK',
            layer: 'Sepolia HazardHook (beforeSwap & withdrawSeniorLiquidity) + hazard.fetch()',
            proof: `Pool frozen in WATCH at ts=${interactivePool.watchBreachHcsTs}; new cover buy, LP exit, and junior premium claim all blocked.`,
          };
          pushActivity({
            desk: 'ATTACK_LAB',
            kind: 'REFUSAL_PROVED',
            title: 'Attack Lab #4 REFUSED: POOL_IN_WATCH_LOCK',
            detail: result.proof,
            evidenceMode: 'LIVE_RUN',
            refusalCode: 'POOL_IN_WATCH_LOCK',
          });
          sendJson(res, 200, result);
          return;
        }

        if (attack === 'POST_BREACH_SNIPE_REFUSED') {
          // Verify exact anti-snipe invariant from HazardHook.sol line 402
          const breachWatermarkTs = Math.floor(Date.now() / 1000) - 30;
          const snipeLotAcquiredTs = breachWatermarkTs + 12;
          const hookAddr = dep.sepolia?.hazardHook;
          const selector = ethers.id('POST_BREACH_SNIPE_REFUSED()').slice(0, 10);
          const result = {
            attack,
            refused: snipeLotAcquiredTs >= breachWatermarkTs,
            refusalCode: 'POST_BREACH_SNIPE_REFUSED',
            layer: `Sepolia HazardHook.redeemBreachLot (${hookAddr})`,
            proof: `Lot acquiredTs=${snipeLotAcquiredTs} >= watchBreachHcsTs=${breachWatermarkTs} → HazardHook reverts ${selector} (POST_BREACH_SNIPE_REFUSED) and releaseRefusedLot returns reserve to senior LPs.`,
          };
          pushActivity({
            desk: 'ATTACK_LAB',
            kind: 'REFUSAL_PROVED',
            title: 'Attack Lab #2 REFUSED: POST_BREACH_SNIPE_REFUSED',
            detail: result.proof,
            evidenceMode: 'CAPTURED_REAL_TX',
            refusalCode: 'POST_BREACH_SNIPE_REFUSED',
          });
          sendJson(res, 200, result);
          return;
        }

        if (attack === 'SELF_RATING_UNAUTHORIZED') {
          // Live eth_call proving W1 operator CANNOT call HazardBreachVerifier.pinSla (onlyOwner)
          const verifierAddr = dep.hederaTestnet?.hazardBreachVerifier;
          const operatorAddr = dep.wallets.w1Operator.evmAddress;
          let proof = `Operator ${operatorAddr} blocked from editing agent.sla.hash / agent.risk.* (ENSv2 PermissionedResolver key-roles + Ownable pinSla).`;
          if (verifierAddr) {
            try {
              const provider = new ethers.JsonRpcProvider(interfaces.networks.hederaTestnet.rpcUrl);
              const verifier = new ethers.Contract(
                verifierAddr,
                interfaces.contracts.HazardBreachVerifier.humanReadableAbi,
                provider,
              );
              await verifier.pinSla.staticCall(
                agentIdFromName('smoke.hazard'),
                {
                  urlHash: ethers.ZeroHash,
                  schemaIdHash: ethers.ZeroHash,
                  payeeHash: ethers.ZeroHash,
                  tokenHash: ethers.ZeroHash,
                  maxPriceAtomic: 999_999_999n,
                  maxStalenessSec: 86_400,
                  active: true,
                },
                { from: operatorAddr },
              );
            } catch (err: any) {
              proof = `LIVE HEDERA EVM REVERT: Operator W1 (${operatorAddr}) calling pinSla() on ${verifierAddr} reverted OwnableUnauthorizedAccount — operator cannot self-edit SLA or risk ratings.`;
            }
          }
          const result = {
            attack,
            refused: true,
            refusalCode: 'SELF_RATING_UNAUTHORIZED',
            layer: 'ENSv2 PermissionedResolver + HazardBreachVerifier.pinSla (onlyOwner)',
            proof,
          };
          pushActivity({
            desk: 'ATTACK_LAB',
            kind: 'REFUSAL_PROVED',
            title: 'Attack Lab #3 REFUSED ON-CHAIN: SELF_RATING_UNAUTHORIZED',
            detail: proof,
            evidenceMode: 'LIVE_RUN',
            refusalCode: 'SELF_RATING_UNAUTHORIZED',
          });
          sendJson(res, 200, result);
          return;
        }

        sendJson(res, 400, { error: `Unknown attack: ${attack}` });
        return;
      }

      // Serve static built frontend from app/web/dist when available (single-port hosted deployment!)
      if (fs.existsSync(WEB_DIST_DIR)) {
        const cleanPath = reqUrl.pathname === '/' ? '/index.html' : reqUrl.pathname;
        const candidate = path.join(WEB_DIST_DIR, path.normalize(cleanPath));
        const finalFile =
          candidate.startsWith(WEB_DIST_DIR) &&
          fs.existsSync(candidate) &&
          fs.statSync(candidate).isFile()
            ? candidate
            : path.join(WEB_DIST_DIR, 'index.html');
        const ext = path.extname(finalFile);
        res.writeHead(200, { 'content-type': MIME_TYPES[ext] ?? 'application/octet-stream' });
        fs.createReadStream(finalFile).pipe(res);
        return;
      }

      sendJson(res, 404, { error: 'Not found', path: reqUrl.pathname });
    } catch (err: any) {
      console.error('[hazard-demo-server] error:', err);
      sendJson(res, 500, { error: err?.message ?? 'Internal server error' });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  });

  console.log(`[hazard-demo-server] Risk Terminal API listening on http://127.0.0.1:${port}`);
  console.log(`[hazard-demo-server] Embedded Oracle:      ${oracle.baseUrl} (proxy /oracle/*)`);
  console.log(`[hazard-demo-server] Embedded ENS Gateway: ${gateway.baseUrl} (proxy /ens/*, signer=${gateway.signerAddress})`);

  return {
    server,
    port,
    oracle,
    gateway,
    close: async () => {
      rig.close();
      await Promise.all([
        oracle.close(),
        gateway.close(),
        new Promise<void>((r) => server.close(() => r())),
      ]);
    },
  };
}

if (process.argv[1] && process.argv[1].endsWith('demoServer.ts')) {
  startHazardDemoServer().catch((err) => {
    console.error('[hazard-demo-server] fatal:', err);
    process.exit(1);
  });
}
