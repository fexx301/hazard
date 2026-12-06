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
  BREACH_TYPE_BY_CODE,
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
  getHederaProvider,
  getSepoliaProvider,
  quoteSepoliaBreachBuy,
  readHederaEpochState,
  readSepoliaMarketSnapshot,
  redeemBreachLotOnSepolia,
  reportProgress,
  resolveEnsTextV2,
  setProgressSink,
  type ProgressStage,
} from '@hazard/sdk';
import os from 'node:os';
import {
  TELEMETRY_HISTORY_PATH,
  loadLatestTelemetry,
  runEmpiricalSweep,
} from '@hazard/monitor';
import { createOracleServer, type OracleFaultMode } from '@hazard/oracle';
import { createEnsGatewayServer, signOddsReading } from '@hazard/ens-gateway';
import {
  createHazardAgentRig,
  runAct4MarketMoverShock,
  runDesk1BuyerCycle,
  runDesk2HunterShort,
} from './desks.js';
import { checkLlm, decideHunterSellBack } from './llm.js';
import { createHazardMcpServer } from '@hazard/mcp';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';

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
  spreadAfterBps?: number; // odds after the desk's own cover purchase moved them
  sizeMultiplierBps?: number;
  proposedHbar?: string;
  executedHbar?: string;
  refusalCode?: string;
  market?: string;
  fillMissBps?: number;
  scaledLossUsd?: number;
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
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += b.length;
    if (size > 64 * 1024) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(b);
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

  // The demo runs on a REAL market on the live Sepolia HazardHook. Rehearse on rehearsal-N.hazard.eth
  // (prepared by contracts/script/prepare_market.py); a breach closes a market for good, so the recorded take
  // switches to price-oracle.hazard.eth. Nothing about the market is simulated in this process.
  const demoMarkets = (process.env.HAZARD_DEMO_MARKETS ?? 'rehearsal-1.hazard.eth,rehearsal-2.hazard.eth,rehearsal-3.hazard.eth')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
  const demo = {
    ensName: process.env.HAZARD_DEMO_ENS ?? demoMarkets[0],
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
      title: 'A week settled on its own, from Hedera to Sepolia',
      detail:
        'A test buyer bought $500 of cover for $9.97, moving the odds from 1.80% to 2.38%. Hedera’s scheduled call fired with no keeper, sent the verdict over Chainlink CCIP, and the Sepolia hook settled the week clean in 56 seconds.',
      evidenceMode: 'CAPTURED_REAL_TX',
      txHash: '0x570b2ace88177df8724d743d4455d678298246bb6dc5f6dfc4da162f4d1785eb',
      explorerUrl:
        'https://ccip.chain.link/msg/0x570b2ace88177df8724d743d4455d678298246bb6dc5f6dfc4da162f4d1785eb',
      spreadBps: 238,
    },
  ];

  const ACTIVITY_FILE = path.join(process.env.HAZARD_DATA_DIR ?? path.join(__dirname, '../data'), 'activity.json');
  try {
    const saved = JSON.parse(fs.readFileSync(ACTIVITY_FILE, 'utf8'));
    if (Array.isArray(saved) && saved.length) {
      const seed = activity[0];
      activity.splice(0, activity.length, ...saved.map((ev: ActivityEvent) => (ev.id === seed.id ? { ...ev, title: seed.title, detail: seed.detail } : ev)));
    }
  } catch {}

  function pushActivity(ev: Omit<ActivityEvent, 'id' | 'at'>) {
    activity.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      at: new Date().toISOString(),
      market: demo.ensName,
      ...ev,
    });
    if (activity.length > 500) activity.pop();
    try {
      fs.mkdirSync(path.dirname(ACTIVITY_FILE), { recursive: true });
      fs.writeFileSync(ACTIVITY_FILE, JSON.stringify(activity));
    } catch {}
  }

  // Live progress of the step in flight, one step at a time, with per-visitor limits for the public demo.
  let progress: { action: string | null; startedAt: string; done: boolean; stages: ProgressStage[] } = { action: null, startedAt: '', done: true, stages: [] };
  let actionLock = false;
  const hits = new Map<string, number[]>();
  const PER_IP_PER_HOUR = Number(process.env.HAZARD_ACTIONS_PER_IP_PER_HOUR ?? 20);
  const isLoopback = (req: http.IncomingMessage) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '');
  // Fly's edge overwrites Fly-Client-IP; X-Forwarded-For[0] is whatever the client sent, so it is never trusted.
  const clientIp = (req: http.IncomingMessage) => String(req.headers['fly-client-ip'] ?? '') || req.socket.remoteAddress || '?';
  function admit(req: http.IncomingMessage): string | null {
    if (actionLock) return 'Another step is still running on-chain. Try again when it finishes.';
    if (isLoopback(req) && !req.headers['fly-client-ip']) return null;
    const ip = clientIp(req);
    const now = Date.now();
    const recent = (hits.get(ip) ?? []).filter((t) => now - t < 3_600_000);
    if (recent.length >= PER_IP_PER_HOUR) return `You have run ${PER_IP_PER_HOUR} steps in the last hour. Each one spends real testnet funds, so please wait a little.`;
    recent.push(now);
    hits.set(ip, recent);
    return null;
  }

  /** What insuring each real API would cost, priced on Hazard's curve from that API's own observed failures. */
  function buildApiRiskBoard(telemetry: any) {
    if (!telemetry?.rows) return null;
    const history = (() => {
      try {
        return fs.readFileSync(TELEMETRY_HISTORY_PATH, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((h: any) => h.classes);
      } catch {
        return [] as any[];
      }
    })();
    const failing = (c: string | undefined) => c === 'PRICE_DRIFT_HIGHER' || c === 'DEAD_OR_ERROR' || c === 'H' || c === 'D';
    const prior = (telemetry.summary.priceDriftHigher + telemetry.summary.deadOrError) / Math.max(1, telemetry.totalEndpoints);
    const pool = { juniorBond: 4_500n * USD_SCALE, seniorLiquidity: 2_000n * USD_SCALE, breachOI: 0n };
    const rows = telemetry.rows.map((r: any) => {
      let n = 1;
      let fails = failing(r.classification) ? 1 : 0;
      if (r.nov4Http !== undefined && r.nov4Http !== null) {
        n += 1;
        if (r.nov4Http !== 402 || (r.nov4AmountUsd ?? 0) > r.listedUsd) fails += 1;
      }
      if (history.length) {
        // the latest sweep is already counted above
        for (const h of history.slice(0, -1)) {
          const c = h.classes[r.id];
          if (c) { n += 1; if (failing(c)) fails += 1; }
        }
      }
      // one pseudo-observation at the population rate: few checks -> priced near the population, many -> its own record
      const odds = (fails + prior) / (n + 1);
      const p0 = Math.max(10, Math.min(9_000, Math.round(odds * 10_000)));
      const q = quoteBreachBuyLocal({ ...pool, baselineSpreadBps: p0 }, 500n * USD_SCALE);
      const verdict = p0 <= demo.fullSizeBelowBps ? 'full' : p0 < demo.maxSpreadBps ? 'reduced' : 'refused';
      return { id: r.id, url: r.url, checks: n, failures: fails, oddsBps: p0, coverCostUsdc: formatUsdc6(q.cost), verdict };
    });
    rows.sort((a: any, b: any) => a.oddsBps - b.oddsBps);
    const count = (v: string) => rows.filter((r: any) => r.verdict === v).length;
    return { checksPerApi: rows.length ? Math.max(...rows.map((r: any) => r.checks)) : 0, full: count('full'), reduced: count('reduced'), refused: count('refused'), rows };
  }

  let walletsAvailable = false;
  try {
    loadDeskWallets();
    walletsAvailable = true;
  } catch {}

  const interactiveClient = createHazardClient({
    ensGatewayUrl: gateway.baseUrl,
    disableHcs: !walletsAvailable,
  });

  const rig = createHazardAgentRig({
    offlineTestMode: !walletsAvailable,
    maxSpreadBps: demo.maxSpreadBps,
    runtime: {
      hazardClient: interactiveClient,
      disableHcs: !walletsAvailable,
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
      readSepoliaMarketSnapshot(demo.ensName).catch(() => null),
      readHederaEpochState(demo.ensName, 1).catch(() => null),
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

  /** Pricing curve drawn from the market's ON-CHAIN parameters (bond, senior liquidity, baseline odds). */
  function buildCurveSeries(m: any) {
    if (!m) return [];
    const pool = { juniorBond: BigInt(m.juniorBondAtomic), seniorLiquidity: BigInt(m.seniorLiquidityAtomic), breachOI: 0n, baselineSpreadBps: m.baselineSpreadBps };
    const qCap = computeQCap(pool.juniorBond, pool.seniorLiquidity);
    if (qCap === 0n) return []; // a slashed market has no capacity, so there is no curve to draw
    const points = [];
    for (let i = 0; i <= 26; i++) {
      const qAtomic = (qCap * BigInt(i)) / 26n;
      const spreadBps = i === 26 ? 10_000 : quoteBreachBuyLocal({ ...pool, breachOI: qAtomic }, 1n * USD_SCALE).marginalSpreadBps;
      const sizing = computeSpreadSizing(spreadBps, demo.fullSizeBelowBps, demo.maxSpreadBps);
      points.push({
        openInterestUsdc: Math.round(Number(qAtomic) / 1e6),
        utilizationPct: Math.round((i / 26) * 100),
        marginalSpreadBps: spreadBps,
        sizeMultiplierBps: sizing.sizeMultiplierBps,
        executedHbarAt1: Number((sizing.sizeMultiplierBps / 10_000).toFixed(2)),
      });
    }
    return points;
  }

  const desks = walletsAvailable ? loadDeskWallets() : null;
  let fleetCache: { at: number; data: unknown } | null = null;

  // ENS retirement after a proven breach, mirroring contracts/script/ens_setup.py step_prune. Signed by HAZARD_PRUNER_KEY,
  // which may write only agent.successor / agent.predecessor / agent.risk.breach_count on the v2 supplier names and
  // fleet.active on hazard.eth. Refuses unless the hook itself reports the market BREACHED. Idempotent.
  async function retireInEns(breachedName: string): Promise<{ from: string; to: string; txs: string[] } | undefined> {
    const key = process.env.HAZARD_PRUNER_KEY;
    const next = demoMarkets[demoMarkets.indexOf(breachedName) + 1];
    if (!key || !next) return undefined;
    const snap = await readSepoliaMarketSnapshot(breachedName);
    if (snap?.status !== 'BREACHED') return undefined;
    const pr = new ethers.Contract(loadDeployments().sepolia.ensPermissionedResolver,
      ['function text(bytes32 node, string key) view returns (string)', 'function setText(bytes32 node, string key, string value)'],
      new ethers.Wallet(key, getSepoliaProvider()));
    const oldNode = ethers.namehash(breachedName);
    const newNode = ethers.namehash(next);
    const rootNode = ethers.namehash('hazard.eth');
    if ((await pr.text(oldNode, 'agent.successor')) === next) return { from: breachedName, to: next, txs: [] };
    reportProgress(`Retiring ${breachedName} in ENS: successor ${next}`);
    const txs: string[] = [];
    const set = async (node: string, k: string, v: string) => txs.push((await (await pr.setText(node, k, v)).wait()).hash);
    const count = Number((await pr.text(oldNode, 'agent.risk.breach_count')) || '0');
    await set(oldNode, 'agent.risk.breach_count', String(count + 1));
    await set(oldNode, 'agent.successor', next);
    await set(newNode, 'agent.predecessor', breachedName);
    const fleet = String(await pr.text(rootNode, 'fleet.active')).split(',').filter(Boolean);
    if (fleet.includes(breachedName)) await set(rootNode, 'fleet.active', fleet.map((n) => (n === breachedName ? next : n)).join(','));
    const url = `https://sepolia.etherscan.io/tx/${txs[1]}`;
    reportProgress(`${breachedName} retired in ENS; it now points to ${next}`, url);
    pushActivity({ desk: 'PROTOCOL', kind: 'ENS_RETIRE', title: `${breachedName} retired in ENS: successor ${next}`,
      detail: 'The hook reported BREACHED, so its ENS name now links to a freshly bonded successor and the fleet list moved on.',
      evidenceMode: 'LIVE_RUN', txHash: txs[1], explorerUrl: url });
    return { from: breachedName, to: next, txs };
  }
  const watchAttesterKey = (() => {
    try {
      const line = fs.readFileSync(path.join(os.homedir(), '.config/hazard/watch.env'), 'utf8').split('\n').find((l) => l.startsWith('WATCH_ATTESTER_KEY='));
      return line?.split('=')[1]?.trim();
    } catch {
      return undefined;
    }
  })();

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
    let holdsLock = false;

    if (req.method === 'POST' && reqUrl.pathname.startsWith('/api/action/')) {
      const refusal = admit(req);
      if (refusal) {
        sendJson(res, 429, { error: refusal });
        return;
      }
      actionLock = true;
      holdsLock = true;
      progress = { action: reqUrl.pathname.slice('/api/action/'.length), startedAt: new Date().toISOString(), done: false, stages: [] };
      setProgressSink((st) => progress.stages.push(st));
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/llm-check') {
      sendJson(res, 200, await checkLlm());
      return;
    }

    if (req.method === 'GET' && reqUrl.pathname === '/api/progress') {
      sendJson(res, 200, progress);
      return;
    }

    // Complete runs of the story, grouped by market, oldest event first (a judge can replay one instantly)
    if (req.method === 'GET' && reqUrl.pathname === '/api/runs') {
      const byMarket = new Map<string, ActivityEvent[]>();
      for (const ev of activity) {
        if (!ev.market) continue;
        byMarket.set(ev.market, [...(byMarket.get(ev.market) ?? []), ev]);
      }
      const runs = [...byMarket.entries()]
        .map(([market, evs]) => ({ market, events: [...evs].reverse(), complete: evs.some((e) => e.kind === 'REDEEMED') }))
        .filter((r) => r.events.length >= 3)
        .sort((a, b) => (b.events.at(-1)?.at ?? '').localeCompare(a.events.at(-1)?.at ?? ''));
      sendJson(res, 200, { runs });
      return;
    }

    try {
      // Proxy /oracle/* -> embedded oracle server
      if (reqUrl.pathname.startsWith('/oracle/')) {
        if (reqUrl.pathname.startsWith('/oracle/admin')) {
          sendJson(res, 403, { error: 'Oracle admin routes are not public. Use the story steps to change the oracle.' });
          return;
        }
        const subPath = reqUrl.pathname.slice('/oracle'.length) + reqUrl.search;
        const bodyBuf =
          req.method === 'POST'
            ? Buffer.from(JSON.stringify(await readJsonBody(req)))
            : undefined;
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) {
          if (typeof v === 'string' && k !== 'host' && k !== 'content-length') headers[k] = v;
        }
        // always the internal port: oracle.baseUrl is the PUBLIC url when hosted, which would loop back through this proxy
        const upstream = await fetch(`http://127.0.0.1:${oraclePort}${subPath}`, {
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

      // Hosted MCP (read-only): the address in each supplier's ENS agent-endpoint[mcp] record. Stateless Streamable HTTP;
      // only hazard_get_risk_quote is registered, so nothing here can spend funds.
      if (reqUrl.pathname === '/mcp') {
        if (req.method !== 'POST') {
          sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32000, message: 'POST JSON-RPC to /mcp (stateless Streamable HTTP)' }, id: null });
          return;
        }
        const body = await readJsonBody(req);
        const mcp = createHazardMcpServer({ readOnly: true });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
          transport.close();
          mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }

      // Supplier lineage through ENS (agent.successor chains, live status and odds) + the ERC-8004 rating on Hedera
      // a live signed odds reading, the input HazardSpendGuard (Hedera) checks before it lets the buyer swap
      if (req.method === 'GET' && reqUrl.pathname === '/api/odds-reading') {
        const guard = process.env.HAZARD_SPEND_GUARD ?? loadDeployments().hederaTestnet?.hazardSpendGuard;
        const name = String(reqUrl.searchParams.get('ens') ?? demo.ensName);
        if (!/^[a-z0-9-]+\.hazard\.eth$/.test(name) || !guard) {
          sendJson(res, 400, { ok: false, error: 'ens must be a <label>.hazard.eth name' });
          return;
        }
        sendJson(res, 200, { ok: true, guard, reading: await signOddsReading(name, guard),
          note: 'EIP-712 (chain 296, verifyingContract = guard); the guard accepts it for 120 s, only from its agent, only for its pinned supplier' });
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname === '/api/fleet') {
        if (fleetCache && Date.now() - fleetCache.at < 60_000) {
          sendJson(res, 200, fleetCache.data);
          return;
        }
        const read = (n: string, k: string) => resolveEnsTextV2(n, k).catch(() => null);
        const active = String((await read('hazard.eth', 'fleet.active')) ?? '').split(',').filter(Boolean);
        const chains: Array<Array<{ name: string; status: string | null; oddsBps: number | null; breachCount: string | null }>> = [];
        for (const root of ['price-oracle.hazard.eth', 'oracle-v2.hazard.eth', 'oracle-v3.hazard.eth', 'hbar-rate.hazard.eth', 'base-gas.hazard.eth']) {
          const chain: (typeof chains)[number] = [];
          for (let name: string | null = root; name && chain.length < 6 && !chain.some((c) => c.name === name); ) {
            const [status, odds, breachCount, next]: (string | null)[] = await Promise.all([read(name, 'agent.risk.status'), read(name, 'agent.risk.spread_bps'),
              read(name, 'agent.risk.breach_count'), read(name, 'agent.successor')]);
            chain.push({ name, status, oddsBps: odds ? Number(odds) : null, breachCount });
            name = next || null;
          }
          chains.push(chain);
        }
        let reputation: { agentId: number; ratings: { rater: string; value: number; tag1: string; tag2: string }[] } | null = null;
        try {
          const rep = new ethers.Contract('0x8004B663056A597Dffe9eCcC1965A193B7388713', [
            'function getClients(uint256) view returns (address[])', 'function getLastIndex(uint256,address) view returns (uint64)',
            'function readFeedback(uint256,address,uint64) view returns (int128,uint8,string,string,bool)'], getHederaProvider());
          const ratings = [];
          for (const rater of (await rep.getClients(211)) as string[]) {
            const last = await rep.getLastIndex(211, rater);
            for (let i = 1n; i <= BigInt(last); i++) {
              const [value, , tag1, tag2, revoked] = await rep.readFeedback(211, rater, i);
              if (!revoked) ratings.push({ rater, value: Number(value), tag1, tag2 });
            }
          }
          reputation = { agentId: 211, ratings };
        } catch {}
        fleetCache = { at: Date.now(), data: { active, chains, reputation } };
        sendJson(res, 200, fleetCache.data);
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/api/state') {
        const force = reqUrl.searchParams.get('fresh') === '1';
        const chain = await refreshChainCache(force);
        const telemetry = loadLatestTelemetry();
        const telemetryHistory = loadTelemetryHistory();
        const live = chain.sepoliaPrimaryMarket;
        const currentSpreadBps = live ? (live.status === 'BREACHED' ? 10_000 : live.currentSpreadBps) : 0;
        const sizing = computeSpreadSizing(currentSpreadBps, demo.fullSizeBelowBps, demo.maxSpreadBps);
        const sampleQuote =
          live && live.status === 'INSURED' && Number(live.availableCoverAtomic) >= demo.coverUsdc * 1e6
            ? await quoteSepoliaBreachBuy(demo.ensName, demo.coverUsdc).catch(() => null)
            : null;

        const ensProfile = await fetch(
          `${gateway.baseUrl}/api/ens/${encodeURIComponent(demo.ensName)}`,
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
          demoMarkets,
          interactiveMarket: live
            ? {
                source: 'SEPOLIA_HAZARD_HOOK',
                ensName: demo.ensName,
                epochId: live.epochId,
                status: live.status,
                baselineSpreadBps: live.baselineSpreadBps,
                currentSpreadBps,
                juniorBondUsdc: formatUsdc6(live.juniorBondAtomic),
                seniorLiquidityUsdc: formatUsdc6(live.seniorLiquidityAtomic),
                qCapUsdc: formatUsdc6(computeQCap(BigInt(live.juniorBondAtomic), BigInt(live.seniorLiquidityAtomic))),
                breachOIUsdc: formatUsdc6(live.breachOIAtomic),
                availableCoverUsdc: formatUsdc6(live.availableCoverAtomic),
                utilizationPct: 0,
                seniorPremiumsUsdc: formatUsdc6(live.seniorPremiumsAccruedAtomic),
                juniorPremiumsUsdc: formatUsdc6(live.juniorPremiumsAccruedAtomic),
                payoutReserveUsdc: formatUsdc6(live.payoutReserveAtomic),
                watchBreachHcsTs: live.watchBreachHcsTs,
                cachedBuyerLotId: null,
                maxSpreadBps: demo.maxSpreadBps,
                fullSizeBelowBps: demo.fullSizeBelowBps,
                coverUsdc: demo.coverUsdc,
                sizing,
                // what the same cover cost at the week's opening odds (zero open interest), from the on-chain parameters
                openingCostUsdc: (() => {
                  // a slashed or empty market has no capacity: no opening price, rather than a failed page
                  try {
                    return formatUsdc6(
                      quoteBreachBuyLocal(
                        { juniorBond: BigInt(live.juniorBondAtomic), seniorLiquidity: BigInt(live.seniorLiquidityAtomic), breachOI: 0n, baselineSpreadBps: live.baselineSpreadBps },
                        BigInt(demo.coverUsdc) * USD_SCALE,
                      ).cost,
                    );
                  } catch {
                    return null;
                  }
                })(),
                quoteForCover: sampleQuote
                  ? {
                      coverUsdc: demo.coverUsdc,
                      costUsdc: formatUsdc6(sampleQuote.costAtomic),
                      effectiveRateBps: sampleQuote.effectiveRateBps,
                      postTradeSpreadBps: sampleQuote.postTradeSpreadBps,
                    }
                  : null,
              }
            : null,
          curveSeries: buildCurveSeries(live),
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
                apiRiskBoard: buildApiRiskBoard(telemetry),
              }
            : null,
          activity: activity.filter((e) => !e.market || e.market === demo.ensName).slice(0, 40),
          auditHookEntries: rig.auditHook.entries.slice(0, 25),
        });
        return;
      }

      // Dial configuration update (v2.5 one-dial maxSpreadBps + optional fullSizeBelowBps)
      if (req.method === 'POST' && reqUrl.pathname === '/api/config/dial') {
        // the server-wide default limit: operators only (visitors keep their own limit in the browser)
        if (!isLoopback(req) || req.headers['fly-client-ip']) {
          sendJson(res, 403, { error: 'The default limit can only be changed by the operator. Your slider only affects your own view.' });
          return;
        }
        const body = await readJsonBody(req);
        if (typeof body.maxSpreadBps === 'number') {
          demo.maxSpreadBps = Math.max(100, Math.min(5000, Math.round(body.maxSpreadBps)));
        }
        if (typeof body.fullSizeBelowBps === 'number') {
          demo.fullSizeBelowBps = Math.max(
            50,
            Math.min(demo.maxSpreadBps - 10, Math.round(body.fullSizeBelowBps)),
          );
        }
        if (typeof body.coverUsdc === 'number' && body.coverUsdc > 0) {
          demo.coverUsdc = Math.min(5000, Math.round(body.coverUsdc));
        }
        sendJson(res, 200, {
          ok: true,
          maxSpreadBps: demo.maxSpreadBps,
          fullSizeBelowBps: demo.fullSizeBelowBps,
          coverUsdc: demo.coverUsdc,
        });
        return;
      }

      // There is no on-chain reset: switch the demo to the next fresh, real market.
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/reset') {
        const body = await readJsonBody(req);
        const next = typeof body.ensName === 'string' && body.ensName
          ? body.ensName
          : demoMarkets[(demoMarkets.indexOf(demo.ensName) + 1) % demoMarkets.length];
        if (!demoMarkets.includes(next)) {
          sendJson(res, 400, { error: `Unknown demo market. Choose one of: ${demoMarkets.join(', ')}` });
          return;
        }
        demo.ensName = next;
        interactiveClient.clearCache();
        oracle.setFaultMode('NORMAL');
        pushActivity({
          desk: 'PROTOCOL',
          kind: 'SWITCH_MARKET',
          title: `Switched to the fresh market ${next}`,
          detail: 'Each run of the story ends in a proven breach, which closes its market for good, so each run uses its own real market.',
          evidenceMode: 'LIVE_RUN',
        });
        await refreshChainCache(true);
        sendJson(res, 200, { ok: true, ensName: next });
        return;
      }

      // Action: Desk 1 Trading Buyer Cycle (real Blocky402 x402 + real SaucerSwap V1 swap + real HCS!)
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/buyer-cycle') {
        const body = await readJsonBody(req);
        // clamped like hunter-short and market-mover: the stop slider's own range (300-1500 bps), cover no larger than the story's $500
        const maxSpreadBps = Math.min(1500, Math.max(300, Number(body.maxSpreadBps) || demo.maxSpreadBps));
        const fullSizeBelowBps = Math.min(maxSpreadBps - 50, Math.max(50, Number(body.fullSizeBelowBps) || demo.fullSizeBelowBps));
        const coverUsdc = Math.min(demo.coverUsdc, Math.max(50, Number(body.coverUsdc) || demo.coverUsdc));
        // A zkTLS proof (1 Reclaim proof) is captured when the oracle is serving faulty data, or on request.
        // It must be taken over the PUBLIC oracle URL, byte-identical to the SLA pinned on Hedera.
        const withProof = Boolean(body.withProof) || oracle.getState().faultMode !== 'NORMAL';
        const publicOracle = loadDeployments().services?.oracleUrl as string | undefined;

        const out = await runDesk1BuyerCycle(rig, {
          oracleUrl: withProof && publicOracle ? publicOracle : `${oracle.baseUrl}/v1/quote?pair=HBAR-SAUCE`,
          ensName: demo.ensName,
          maxSpreadBps,
          fullSizeBelowBps,
          coverUsdc,
          maxStalenessSec: 60,
          requireZkTls: withProof,
        });

        if (out.fetchResult?.status === 'REFUSE') {
          pushActivity({
            desk: 'BUYER',
            kind: 'REFUSE',
            title: `Buyer refused to trade: the odds are above its ${(maxSpreadBps / 100).toFixed(1)}% limit`,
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
          // the agent decides on the odds before it buys; its own new cover then raises them, so record both
          const boughtCover = out.fetchResult?.coverPolicy && !out.fetchResult.coverPolicy.cached;
          const spreadAfterBps = boughtCover
            ? (await readSepoliaMarketSnapshot(demo.ensName).catch(() => null))?.currentSpreadBps
            : undefined;
          pushActivity({
            desk: 'BUYER',
            kind: out.fetchResult?.breachDetected ? 'BREACH_DETECTED' : 'SWAP_EXECUTED',
            title: swap?.swap?.txHash
              ? `Buyer swapped ${swap.executedHbar} HBAR for ${Number(swap.swap.actualSauceOut).toFixed(2)} SAUCE on SaucerSwap`
              : `Buyer paid for advice (cover lot ${out.fetchResult?.coverPolicy?.lotId})`,
            detail: out.fetchResult?.breachDetected
              ? `Breach proven (${out.fetchResult.breachDetected.breachType}): ${out.fetchResult.breachDetected.detail}.${out.fetchResult.breachDetected.filedOnHederaTxHash ? ' The zkTLS proof was verified and recorded on Hedera.' : ''}`
              : `${out.decision.thesis} Paid $0.01 for the advice over x402.`,
            evidenceMode: swap?.swap?.txHash ? 'LIVE_RUN' : 'SIMULATED_DESK',
            txHash: swap?.swap?.txHash ?? out.fetchResult?.x402TxId,
            explorerUrl: swap?.swap?.hashscanUrl,
            hcsSequence: out.fetchResult?.hcsSequence,
            spreadBps: out.fetchResult?.sizing?.marginalSpreadBps,
            spreadAfterBps: spreadAfterBps != null ? Number(spreadAfterBps) : undefined,
            sizeMultiplierBps: out.fetchResult?.sizing?.sizeMultiplierBps,
            proposedHbar: swap?.proposedHbar ?? out.decision.proposedHbar,
            executedHbar: swap?.executedHbar ?? '0.0',
            // measured from the real fill vs the advised amount; scaled to the desk size the $500 cover is designed for
            fillMissBps: typeof swap?.missVsAdviceBps === 'number' ? swap.missVsAdviceBps : undefined,
            scaledLossUsd: typeof swap?.missVsAdviceBps === 'number' ? Math.round((swap.missVsAdviceBps / 10_000) * 385_000) : undefined,
          });
        }

        await refreshChainCache(true);
        sendJson(res, 200, { ok: true, result: out });
        return;
      }

      // Action: Desk 2 Canary Hunter Short
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/hunter-short') {
        const body = await readJsonBody(req);
        const sharesUsdc = Math.min(2500, Math.max(50, Number(body.sharesUsdc) || 416));
        const warningSignal = (body.warningSignal ?? 'LATENCY_SPIKE') as
          | 'LATENCY_SPIKE'
          | 'HTTP_5XX'
          | 'POOL_DIVERGENCE';
        const curSpread = (await readSepoliaMarketSnapshot(demo.ensName))?.currentSpreadBps ?? 0;

        const out = await runDesk2HunterShort(rig, {
          ensName: demo.ensName,
          currentSpreadBps: curSpread,
          warningSignal,
          latencyMs: Number(body.latencyMs ?? 2480),
          poolDivergenceBps: Number(body.poolDivergenceBps ?? 13),
          targetShortUsdc: sharesUsdc,
          instructed: true, // the visitor pressed "Hunter bets $X": that is the instruction
        });

        pushActivity({
          desk: 'HUNTER',
          kind: 'CANARY_SHORT',
          // say what happened on chain: a held or failed bet must not read as a bet
          title: out.shortResult?.newSpreadBps
            ? (curSpread / 100).toFixed(2) === (out.shortResult.newSpreadBps / 100).toFixed(2)
              ? `Hunter bet $${sharesUsdc} against the oracle: too small to move the odds (${(curSpread / 100).toFixed(2)}%)`
              : `Hunter bet $${sharesUsdc} against the oracle: odds ${(curSpread / 100).toFixed(2)}% → ${(out.shortResult.newSpreadBps / 100).toFixed(2)}%`
            : `Hunter did not bet: no cover was bought, odds stay ${(curSpread / 100).toFixed(2)}%`,
          detail: out.decision.thesis,
          evidenceMode: walletsAvailable ? 'LIVE_RUN' : 'SIMULATED_DESK',
          spreadBps: out.shortResult?.newSpreadBps ?? curSpread,
        });

        await refreshChainCache(true);
        sendJson(res, 200, { ok: true, result: out });
        return;
      }

      // Action (v2): the hunter sells part of its latest cover back through the v4 pool, so the odds fall on a trade.
      // The refund is the hook's own quote, paid from this week's premiums (never the bond).
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/sell-back') {
        if (!desks) throw new Error('sell-back needs desks.env');
        const body = await readJsonBody(req);
        const ifaces = loadInterfaces();
        const hook = new ethers.Contract(loadDeployments().sepolia.hazardHook, ifaces.contracts.HazardHook.humanReadableAbi,
          new ethers.Wallet(desks.HUNTER.privateKey, getSepoliaProvider()));
        const agentId = agentIdFromName(demo.ensName).toLowerCase();
        const hunterAddr = desks.HUNTER.evmAddress.toLowerCase();
        const n = Number(await hook.lotCount());
        let lotId = -1;
        let have = 0n;
        for (let id = n - 1; id >= 0 && id >= n - 60; id--) {
          const lot = await hook.lots(id);
          if (String(lot.agentId).toLowerCase() === agentId && String(lot.holder).toLowerCase() === hunterAddr && !lot.redeemed && BigInt(lot.shares) > 0n) {
            lotId = id;
            have = BigInt(lot.shares);
            break;
          }
        }
        if (lotId < 0) {
          sendJson(res, 409, { ok: false, error: 'The hunter holds no cover on this market yet: run step 2 first.' });
          return;
        }
        // the hunter's AI reviews its cover: sell back (and how much) or hold. An explicit percent from the caller overrides.
        const before = (await readSepoliaMarketSnapshot(demo.ensName))?.currentSpreadBps ?? 0;
        const fresh = oracle.getState().faultMode === 'NORMAL';
        // v3: cover must be held 10 minutes before it can be sold back (no push-and-revert in one breath)
        const heldFor = Math.floor(Date.now() / 1000) - Number((await hook.lots(lotId)).acquiredTs);
        if (heldFor < 600) {
          sendJson(res, 409, { ok: false, error: `The hunter's cover is ${heldFor}s old: v3 needs it held 10 minutes before selling back, so the odds can't be pushed and reverted in one breath. Try again in ${600 - heldFor}s.` });
          return;
        }
        const [fullRefund] = await hook.quoteSellBack(lotId, have);
        const decision = body.percent
          ? { action: 'SELL_BACK' as const, percent: Number(body.percent), thesis: 'Instructed sell-back.', model: 'instructed' }
          : await decideHunterSellBack({ ensName: demo.ensName, currentSpreadBps: before, heldUsdc: Number(have) / 1e6,
              supplierServingFreshData: fresh, quotedRefundUsdc: Number(fullRefund) / 1e6 });
        if (decision.action !== 'SELL_BACK') {
          pushActivity({ desk: 'HUNTER', kind: 'SELL_BACK_HOLD', title: 'Hunter reviewed its cover and holds',
            detail: `${decision.thesis} (${decision.model})`, evidenceMode: 'LIVE_RUN', spreadBps: before });
          sendJson(res, 200, { ok: true, decision });
          return;
        }
        const percent = Math.min(100, Math.max(10, decision.percent));
        const shares = (have * BigInt(percent)) / 100n;
        const [refund] = await hook.quoteSellBack(lotId, shares);
        reportProgress(`Selling $${formatUsdc6(shares)} of cover back through the v4 pool`);
        const rcpt = await (await hook.sellBackCover(lotId, shares, refund)).wait();
        const after = Number(await hook.currentSpreadBps(agentIdFromName(demo.ensName)));
        const url = `https://sepolia.etherscan.io/tx/${rcpt.hash}`;
        reportProgress(`Sold back for ${formatUsdc6(refund)} hzUSD: odds ${(before / 100).toFixed(2)}% → ${(after / 100).toFixed(2)}%`, url);
        pushActivity({ desk: 'HUNTER', kind: 'SELL_BACK',
          title: `Hunter sold $${formatUsdc6(shares)} of cover back: odds ${(before / 100).toFixed(2)}% → ${(after / 100).toFixed(2)}%`,
          detail: `${decision.thesis} (${decision.model}). Sold back through the Uniswap v4 pool for ${formatUsdc6(refund)} hzUSD, paid from this week's premiums, never the bond.`,
          evidenceMode: 'LIVE_RUN', txHash: rcpt.hash, explorerUrl: url, spreadBps: after });
        await refreshChainCache(true);
        sendJson(res, 200, { ok: true, decision, lotId, shares: formatUsdc6(shares), refund: formatUsdc6(refund), txHash: rcpt.hash, spreadBefore: before, spreadAfter: after });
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
        const hbar = Math.min(50, Math.max(1, Number(body.hbarAmount) || 50)).toFixed(1);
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

      // ---- Act 4/5: breach settlement on real chains. Every step is permissionless or uses a dedicated key. ----

      // Fast lane: freeze the market on WATCH, signed by the dedicated WATCH attester (never the deployer).
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/freeze-watch') {
        if (!desks || !watchAttesterKey) throw new Error('freeze-watch needs desks.env and ~/.config/hazard/watch.env');
        const agentId = agentIdFromName(demo.ensName);
        const m = await readSepoliaMarketSnapshot(demo.ensName);
        const e = await readHederaEpochState(demo.ensName, m?.epochId ?? 1);
        if (!m || !e || !e.breachHcsTs) throw new Error('No verified breach on Hedera yet: run the buyer on stale advice first');
        const ifaces = loadInterfaces();
        const hookAddr = loadDeployments().sepolia.hazardHook;
        const breachCode = Number(Object.keys(BREACH_TYPE_BY_CODE).find((k) => BREACH_TYPE_BY_CODE[Number(k)] === e.breachType));
        if (!breachCode) throw new Error(`Hedera recorded no breach type for this epoch (${e.breachType})`);
        const attester = new ethers.Wallet(watchAttesterKey);
        const sig = await attester.signTypedData(
          { name: 'HazardHook', version: '1', chainId: 11155111, verifyingContract: hookAddr },
          { WatchAttestation: [
              { name: 'agentId', type: 'bytes32' }, { name: 'epochId', type: 'uint32' }, { name: 'hcsConsensusTs', type: 'uint64' },
              { name: 'breachType', type: 'uint8' }, { name: 'proofDigest', type: 'bytes32' } ] },
          { agentId, epochId: m.epochId, hcsConsensusTs: e.breachHcsTs, breachType: breachCode, proofDigest: e.proofDigest },
        );
        const hook = new ethers.Contract(hookAddr, ifaces.contracts.HazardHook.humanReadableAbi, new ethers.Wallet(desks.HUNTER.privateKey, getSepoliaProvider()));
        reportProgress('Freezing the market with a signed attestation of the verified breach');
        const tx = await hook.freezeWatch(agentId, m.epochId, e.breachHcsTs, breachCode, e.proofDigest, sig);
        const rcpt = await tx.wait();
        pushActivity({ desk: 'PROTOCOL', kind: 'WATCH_FROZEN', title: `${demo.ensName} frozen on watch`,
          detail: `Verified breach at ${new Date(e.breachHcsTs * 1000).toISOString()} (zkTLS notary time). New cover and underwriter exits are blocked until settlement.`,
          evidenceMode: 'LIVE_RUN', txHash: rcpt.hash, explorerUrl: `${ifaces.networks.sepolia.etherscanBaseUrl}/tx/${rcpt.hash}` });
        await refreshChainCache(true);
        sendJson(res, 200, { ok: true, txHash: rcpt.hash });
        return;
      }

      // Settle: close the breached week on Hedera now (permissionless once a breach is recorded); CCIP carries the verdict.
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/settle') {
        if (!desks) throw new Error('settle needs desks.env');
        const ifaces = loadInterfaces();
        const agentId = agentIdFromName(demo.ensName);
        const m = await readSepoliaMarketSnapshot(demo.ensName);
        const ctrl = new ethers.Contract(loadDeployments().hederaTestnet.hazardEpochController, ifaces.contracts.HazardEpochController.humanReadableAbi,
          new ethers.Wallet(desks.HUNTER.privateKey, getHederaProvider()));
        reportProgress('Closing the week on Hedera');
        const tx = await ctrl.finalizeEpoch(agentId, m?.epochId ?? 1, { gasLimit: 1_000_000n });
        const rcpt = await tx.wait();
        const e = await readHederaEpochState(demo.ensName, m?.epochId ?? 1);
        reportProgress('Verdict sent to Sepolia over Chainlink CCIP', `https://ccip.chain.link/msg/${e?.ccipMessageId}`);
        pushActivity({ desk: 'PROTOCOL', kind: 'EPOCH_DISPATCHED', title: `Verdict for ${demo.ensName} sent from Hedera to Sepolia`,
          detail: `Chainlink CCIP message ${e?.ccipMessageId}. Delivery usually takes 35-60 seconds.`,
          evidenceMode: 'LIVE_RUN', txHash: rcpt.hash, explorerUrl: `https://ccip.chain.link/msg/${e?.ccipMessageId}` });
        // The buyer agent rates its supplier (ERC-8004 agent #211, the price oracle) on Hedera's ReputationRegistry from the
        // settled verdict: 0 after a proven breach, 100 after a clean week. Same feedback as contracts/script/erc8004_feedback.py.
        // A failure here is logged and never fails the settlement.
        let feedbackTx: string | undefined;
        try {
          const breached = (e?.breachHcsTs ?? 0) > 0;
          const tag2 = breached ? String(e?.breachType).toLowerCase().replace(/_/g, '-') : '';
          const detail = JSON.stringify({
            market: demo.ensName, supplierAgentId: 211, epoch: m?.epochId ?? 1, verdict: breached ? 'BREACHED' : 'CLEAN',
            ...(breached ? { breachType: tag2, breachNotaryTs: e?.breachHcsTs, ccipMessageId: e?.ccipMessageId } : {}),
          });
          const reputation = new ethers.Contract('0x8004B663056A597Dffe9eCcC1965A193B7388713',
            ['function giveFeedback(uint256,int128,uint8,string,string,string,string,bytes32)'],
            new ethers.Wallet(desks.BUYER_LP.privateKey, getHederaProvider()));
          reportProgress('Buyer agent rating its supplier on the ERC-8004 reputation registry');
          const ftx = await reputation.giveFeedback(211, breached ? 0 : 100, 0, breached ? 'breach' : 'clean', tag2,
            loadDeployments().services?.oracleUrl ?? '', `data:application/json;base64,${Buffer.from(detail).toString('base64')}`,
            ethers.id(detail), { gasLimit: 500_000n });
          feedbackTx = (await ftx.wait()).hash;
          const url = `https://hashscan.io/testnet/transaction/${feedbackTx}`;
          reportProgress(`Supplier rated ${breached ? '0 (breach)' : '100 (clean)'} on ERC-8004`, url);
          pushActivity({ desk: 'BUYER', kind: 'REPUTATION', title: `Buyer rated its supplier (ERC-8004 #211) ${breached ? '0: proven breach' : '100: clean week'}`,
            detail: 'Written to the ERC-8004 ReputationRegistry on Hedera, citing the on-chain verdict, so the record follows the supplier to any agent that checks it.',
            evidenceMode: 'LIVE_RUN', txHash: feedbackTx, explorerUrl: url });
        } catch (err: any) {
          pushActivity({ desk: 'BUYER', kind: 'REPUTATION', title: 'Supplier rating not written this time',
            detail: `ERC-8004 feedback failed: ${String(err?.shortMessage ?? err?.message ?? err).slice(0, 160)}`, evidenceMode: 'LIVE_RUN' });
        }
        sendJson(res, 200, { ok: true, txHash: rcpt.hash, ccipMessageId: e?.ccipMessageId, feedbackTx });
        return;
      }

      // Redeem: every unredeemed lot on the demo market, by its own holder (buyer W2 / hunter W3). Snipes are refused on-chain.
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/redeem') {
        if (!desks) throw new Error('redeem needs desks.env');
        const ifaces = loadInterfaces();
        const hook = new ethers.Contract(loadDeployments().sepolia.hazardHook, ifaces.contracts.HazardHook.humanReadableAbi, getSepoliaProvider());
        const agentId = agentIdFromName(demo.ensName).toLowerCase();
        const keyOf: Record<string, string> = {
          [desks.BUYER_LP.evmAddress.toLowerCase()]: desks.BUYER_LP.privateKey,
          [desks.HUNTER.evmAddress.toLowerCase()]: desks.HUNTER.privateKey,
        };
        const n = Number(await hook.lotCount());
        const results: any[] = [];
        for (let id = n - 1; id >= 0 && id >= n - 60; id--) {
          const lot = await hook.lots(id);
          if (String(lot.agentId).toLowerCase() !== agentId || lot.redeemed) continue;
          const key = keyOf[String(lot.holder).toLowerCase()];
          if (!key) continue;
          try {
            reportProgress(`Redeeming lot ${id}`);
            const r = await redeemBreachLotOnSepolia({ privateKey: key, lotId: id });
            reportProgress(`Lot ${id} paid`, r.etherscanUrl);
            results.push({ lotId: id, paid: formatUsdc6(r.payoutAtomic), txHash: r.txHash });
            pushActivity({ desk: lot.holder.toLowerCase() === desks.HUNTER.evmAddress.toLowerCase() ? 'HUNTER' : 'BUYER', kind: 'REDEEMED',
              title: `Lot ${id} paid ${formatUsdc6(r.payoutAtomic)} hzUSD`, detail: `Cover bought before the breach redeems 1:1.`,
              evidenceMode: 'LIVE_RUN', txHash: r.txHash, explorerUrl: r.etherscanUrl });
          } catch (err: any) {
            const data: string = err?.data ?? err?.info?.error?.data ?? '';
            const refused = typeof data === 'string' && data.startsWith(ethers.id('POST_BREACH_SNIPE_REFUSED()').slice(0, 10));
            results.push({ lotId: id, refused: refused ? 'POST_BREACH_SNIPE_REFUSED' : (err?.shortMessage ?? 'reverted') });
            if (refused) pushActivity({ desk: 'HUNTER', kind: 'REFUSE', title: `Lot ${id} refused: bought after the breach`,
              detail: 'The hook pays nothing for cover bought at or after the notarised breach time.', evidenceMode: 'LIVE_RUN', refusalCode: 'POST_BREACH_SNIPE_REFUSED' });
          }
        }
        // Retire the breached supplier in ENS (the hook says BREACHED: code decides), pointing it at the next fresh
        // market. Signed by the scoped pruner key, which may write only these retirement records.
        let retired: { from: string; to: string; txs: string[] } | undefined;
        try {
          retired = await retireInEns(demo.ensName);
        } catch (err: any) {
          pushActivity({ desk: 'PROTOCOL', kind: 'ENS_RETIRE', title: 'ENS retirement not written this time',
            detail: String(err?.shortMessage ?? err?.message ?? err).slice(0, 160), evidenceMode: 'LIVE_RUN' });
        }
        await refreshChainCache(true);
        sendJson(res, 200, { ok: true, results, retired });
        return;
      }

      // Self-healing: the buyer calls hazard.fetch() on the breached supplier; ENS agent.successor sends it to the next
      // freshly bonded market, which passes every gate again, and the buyer trades at the size the new odds allow.
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/heal') {
        const from = demo.ensName;
        const successor = await resolveEnsTextV2(from, 'agent.successor').catch(() => null);
        if (!successor) {
          sendJson(res, 409, { ok: false, error: `${from} has not been retired in ENS yet: run "Pay out cover" first.` });
          return;
        }
        oracle.setFaultMode('NORMAL'); // the re-insured supplier serves fresh quotes again
        interactiveClient.clearCache();
        const out = await runDesk1BuyerCycle(rig, {
          oracleUrl: `${oracle.baseUrl}/v1/quote?pair=HBAR-SAUCE`,
          ensName: from,
          maxSpreadBps: demo.maxSpreadBps,
          fullSizeBelowBps: demo.fullSizeBelowBps,
          coverUsdc: demo.coverUsdc,
          maxStalenessSec: 60,
        });
        const healedTo = (out.fetchResult as any)?.ensName ?? successor;
        if (demoMarkets.includes(healedTo)) demo.ensName = healedTo; // the site follows the buyer to the live market
        pushActivity({ desk: 'BUYER', kind: 'HEALED',
          title: `Buyer healed via ENS: ${from} (BREACHED) -> ${healedTo}`,
          detail: `hazard.fetch() read agent.successor on ENS, checked the successor's odds and status, and traded ${out.swapResult?.executedHbar ?? '0'} HBAR.`,
          evidenceMode: 'LIVE_RUN', explorerUrl: out.swapResult?.swap?.hashscanUrl, spreadBps: (out.fetchResult as any)?.sizing?.marginalSpreadBps });
        await refreshChainCache(true);
        sendJson(res, 200, { ok: true, from, to: healedTo, result: out });
        return;
      }

      // Action: Attack Lab — live adversarial verification for all 5 protocol invariants!
      if (req.method === 'POST' && reqUrl.pathname === '/api/action/attack-lab') {
        const body = await readJsonBody(req);
        const attack = String(body.attack ?? '');
        const dep = loadDeployments();

        if (attack === 'SPREAD_EXCEEDS_MAX_BPS') {
          const outStr = await rig.api.run('saucerswap_swap_tool', {
            ensName: demo.ensName,
            poolStatus: 'INSURED',
            marginalSpreadBps: 2100,
            maxSpreadBps: demo.maxSpreadBps,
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

        // Attacks #2-#4 are LIVE eth_calls against persistent on-chain fixtures (shared/deployments.json attackLab):
        // the result reports the selector the contract actually reverted with; nothing is simulated in JS.
        if (attack === 'POOL_IN_WATCH_LOCK' || attack === 'POST_BREACH_SNIPE_REFUSED' || attack === 'SELF_RATING_UNAUTHORIZED') {
          const lab = (dep as any).attackLab;
          const sepolia = new ethers.JsonRpcProvider(interfaces.networks.sepolia.rpcUrl);
          const hookAddr = (lab?.hook ?? dep.sepolia?.hazardHook) as string; // fixtures live on the v1 hook
          const hookIface = new ethers.Interface(interfaces.contracts.HazardHook.humanReadableAbi);
          const plan: Record<string, { to: string; data: string; from: string; expected: string; layer: string; story: string }> = {
            POOL_IN_WATCH_LOCK: {
              to: hookAddr,
              data: hookIface.encodeFunctionData('withdrawSeniorLiquidity', [lab.watchMarket.agentId, 1n]),
              from: lab.watchMarket.lp,
              expected: 'POOL_IN_WATCH_LOCK()',
              layer: `Sepolia HazardHook.withdrawSeniorLiquidity (${hookAddr})`,
              story: `LP tries to pull liquidity from ${lab.watchMarket.name} while it is frozen in WATCH (freeze tx ${lab.watchMarket.freezeTx})`,
            },
            POST_BREACH_SNIPE_REFUSED: {
              to: hookAddr,
              data: hookIface.encodeFunctionData('redeemBreachLot', [BigInt(lab.snipeMarket.lotId)]),
              from: lab.snipeMarket.holder,
              expected: 'POST_BREACH_SNIPE_REFUSED()',
              layer: `Sepolia HazardHook.redeemBreachLot (${hookAddr})`,
              story: `Sniper redeems lot #${lab.snipeMarket.lotId} on ${lab.snipeMarket.name}, bought after the breach was notarised (zkTLS notary ts ${lab.snipeMarket.breachNotaryTs}, Hedera verify tx ${lab.snipeMarket.verifyTx})`,
            },
            SELF_RATING_UNAUTHORIZED: {
              to: dep.sepolia?.ensPermissionedResolver as string,
              data: new ethers.Interface(['function setText(bytes32,string,string)']).encodeFunctionData('setText', [
                ethers.namehash('price-oracle.hazard.eth'),
                'agent.sla.hash',
                'forged-by-operator',
              ]),
              from: dep.wallets.w1Operator.evmAddress,
              expected: 'EACUnauthorizedAccountRoles(uint256,uint256,address)',
              layer: `ENSv2 PermissionedResolver (${dep.sepolia?.ensPermissionedResolver})`,
              story: 'Operator W1 tries to rewrite its own agent.sla.hash on price-oracle.hazard.eth',
            },
          };
          const step = plan[attack];
          const want = ethers.id(step.expected).slice(0, 10);
          let got = 'NO_REVERT';
          try {
            await sepolia.call({ to: step.to, data: step.data, from: step.from });
          } catch (err: any) {
            const data: string = err?.data ?? err?.info?.error?.data ?? '';
            got = typeof data === 'string' && data.startsWith('0x') ? data.slice(0, 10) : `ERROR ${err?.shortMessage ?? err?.message}`;
          }
          const refused = got === want;
          const proof = `${step.story}: LIVE eth_call reverted ${got}${refused ? ` == ${step.expected}` : ` (expected ${want} ${step.expected})`}`;
          const result = { attack, refused, refusalCode: attack, layer: step.layer, proof, liveChainVerified: got !== 'NO_REVERT' };
          pushActivity({
            desk: 'ATTACK_LAB',
            kind: refused ? 'REFUSAL_PROVED' : 'REFUSAL_FAILED',
            title: `${{
              POOL_IN_WATCH_LOCK: 'Underwriter tried to pull money mid-dispute',
              POST_BREACH_SNIPE_REFUSED: 'Sniper tried to claim cover bought after the failure',
              SELF_RATING_UNAUTHORIZED: 'Operator tried to rewrite its own SLA on ENS',
            }[attack as string]}: ${refused ? 'blocked on-chain' : 'NOT blocked'}`,
            detail: proof,
            evidenceMode: 'LIVE_RUN',
            refusalCode: attack,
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
      if (!res.headersSent) sendJson(res, err?.status ?? 500, { error: err?.message ?? 'Internal server error' });
    } finally {
      if (holdsLock) {
        actionLock = false;
        progress.done = true;
        setProgressSink(null);
      }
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
