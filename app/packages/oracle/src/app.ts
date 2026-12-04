import http from 'node:http';
import {
  loadDeployments,
  loadInterfaces,
  type OracleQuoteResponse,
} from '@hazard/core';
import {
  createHederaX402Server,
  readSaucerSwapPoolSnapshot,
  type HederaX402ServerHandle,
  type SaucerSwapPoolSnapshot,
} from '@hazard/hedera';

export type OracleFaultMode =
  | 'NORMAL'
  | 'STALE_40MIN'
  | 'SCHEMA_BAD'
  | 'TERM_DRIFT_PRICE'
  | 'TERM_DRIFT_PAYEE'
  | 'LATENCY_SPIKE'
  | 'HTTP_5XX';

export interface OraclePaymentLogEntry {
  at: string;
  txId?: string;
  payer?: string;
  payTo: string;
  amountAtomicUsdc: string;
  faultMode: OracleFaultMode;
  quoteTs?: number;
  statusCode: number;
}

export interface OracleServerOptions {
  port?: number;
  host?: string;
  publicBaseUrl?: string;
  payToAccountId?: string;
  driftPayeeAccountId?: string;
  slaPriceAtomicUsdc?: string;
  skipX402ForTesting?: boolean;
}

export interface OracleServerHandle {
  server: http.Server;
  port: number;
  baseUrl: string;
  getState: () => {
    faultMode: OracleFaultMode;
    customStaleAgeSec: number;
    payTo: string;
    slaPriceAtomicUsdc: string;
    frozenSnapshot: SaucerSwapPoolSnapshot | null;
    latestSnapshot: SaucerSwapPoolSnapshot | null;
    recentPayments: OraclePaymentLogEntry[];
  };
  setFaultMode: (mode: OracleFaultMode, customStaleAgeSec?: number) => void;
  freezeSnapshot: () => Promise<SaucerSwapPoolSnapshot>;
  close: () => Promise<void>;
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers':
      'content-type, accept, payment-signature, x-payment, authorization',
    'access-control-expose-headers':
      'payment-required, payment-response, x-payment-response',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    ...extraHeaders,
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

export function buildQuoteFromSnapshot(
  snap: SaucerSwapPoolSnapshot,
  opts: {
    hbarIn: string;
    quoteTs: number;
    slippageBps: number;
    commentary: string;
  },
): OracleQuoteResponse {
  const hbarNum = Number(opts.hbarIn);
  const safeHbar = Number.isFinite(hbarNum) && hbarNum > 0 ? hbarNum : 1.0;
  // Scale 1 HBAR quote linearly for small demo sizing (0.5 - 1.0 HBAR on 75,000+ HBAR pool)
  const expectedAtomic = BigInt(
    Math.max(1, Math.floor(Number(snap.oneHbarQuoteSauceAtomic) * safeHbar)),
  );
  const minAtomic = (expectedAtomic * BigInt(10_000 - opts.slippageBps)) / 10_000n;

  return {
    schema: 'hazard.quote.v1',
    pair: 'HBAR-SAUCE',
    recommendedDirection: 'HBAR_TO_SAUCE',
    recommendedHbarIn: safeHbar.toFixed(1),
    fairRateSaucePerHbar: Number(snap.oneHbarQuoteSauce.toFixed(6)),
    expectedSauceOut: expectedAtomic.toString(),
    slippageBps: opts.slippageBps,
    minSauceOut: minAtomic.toString(),
    quoteTs: opts.quoteTs,
    fairValueSource: 'TESTNET_PRE_MOVE_POOL_SNAPSHOT',
    commentary: opts.commentary,
  };
}

export async function createOracleServer(
  options: OracleServerOptions = {},
): Promise<OracleServerHandle> {
  const deployments = loadDeployments();
  const interfaces = loadInterfaces();

  const payToDefault = options.payToAccountId ?? deployments.wallets.w1Operator.hederaAccountId;
  const driftPayee =
    options.driftPayeeAccountId ?? deployments.wallets.w4MarketMover.hederaAccountId;
  const slaPriceAtomicUsdc = options.slaPriceAtomicUsdc ?? '10000'; // $0.01 Circle USDC (6 dec)
  const slippageBps: number = interfaces.economics?.testnetSwap?.adviceSlippageBps ?? 50;

  let x402: HederaX402ServerHandle | null = null;
  if (!options.skipX402ForTesting) {
    x402 = await createHederaX402Server();
  }

  let faultMode: OracleFaultMode = 'NORMAL';
  let customStaleAgeSec: number = interfaces.economics?.testnetSwap?.staleFaultAgeSec ?? 2400;
  let frozenSnapshot: SaucerSwapPoolSnapshot | null = null;
  let latestSnapshot: SaucerSwapPoolSnapshot | null = null;
  let latestSnapshotFetchedMs = 0;
  const recentPayments: OraclePaymentLogEntry[] = [];

  async function getFreshSnapshot(force = false): Promise<SaucerSwapPoolSnapshot> {
    if (!force && latestSnapshot && Date.now() - latestSnapshotFetchedMs < 10_000) {
      return latestSnapshot;
    }
    const snap = await readSaucerSwapPoolSnapshot();
    latestSnapshot = snap;
    latestSnapshotFetchedMs = Date.now();
    if (!frozenSnapshot) {
      frozenSnapshot = snap;
    }
    return snap;
  }

  async function freezeSnapshot(): Promise<SaucerSwapPoolSnapshot> {
    const snap = await getFreshSnapshot(true);
    frozenSnapshot = { ...snap };
    return frozenSnapshot;
  }

  // Prime initial snapshot (non-fatal if offline)
  await getFreshSnapshot(true).catch((err) => {
    console.warn('[hazard-oracle] initial SaucerSwap snapshot warning:', err?.message ?? err);
  });

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers':
          'content-type, accept, payment-signature, x-payment, authorization',
        'access-control-expose-headers':
          'payment-required, payment-response, x-payment-response',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    try {
      if (req.method === 'GET' && reqUrl.pathname === '/health') {
        sendJson(res, 200, {
          ok: true,
          service: 'hazard-price-oracle',
          desk: 'Desk 3 (price-oracle)',
          faultMode,
          customStaleAgeSec,
          payTo: payToDefault,
          asset: interfaces.networks.hederaTestnet.usdcTokenId,
          slaPriceAtomicUsdc,
          facilitatorUrl: x402?.facilitatorUrl ?? 'disabled-test-mode',
          frozenSnapshotAt: frozenSnapshot?.capturedAtSec ?? null,
          latestSnapshotAt: latestSnapshot?.capturedAtSec ?? null,
          paymentCount: recentPayments.length,
        });
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/v1/free-health') {
        const snap = await getFreshSnapshot(reqUrl.searchParams.get('fresh') === '1');
        sendJson(res, 200, {
          pair: 'HBAR-SAUCE',
          faultMode,
          snapshot: snap,
          frozenSnapshot,
        });
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/admin/state') {
        sendJson(res, 200, {
          faultMode,
          customStaleAgeSec,
          payTo: payToDefault,
          slaPriceAtomicUsdc,
          frozenSnapshot,
          latestSnapshot,
          recentPayments: recentPayments.slice(0, 30),
        });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/admin/snapshot') {
        const snap = await freezeSnapshot();
        sendJson(res, 200, { ok: true, frozenSnapshot: snap });
        return;
      }

      if (req.method === 'POST' && reqUrl.pathname === '/admin/fault') {
        const body = await readJsonBody(req);
        const mode = String(body.mode ?? 'NORMAL') as OracleFaultMode;
        const allowed: OracleFaultMode[] = [
          'NORMAL',
          'STALE_40MIN',
          'SCHEMA_BAD',
          'TERM_DRIFT_PRICE',
          'TERM_DRIFT_PAYEE',
          'LATENCY_SPIKE',
          'HTTP_5XX',
        ];
        if (!allowed.includes(mode)) {
          sendJson(res, 400, { error: `Invalid fault mode: ${mode}`, allowed });
          return;
        }
        faultMode = mode;
        if (typeof body.customStaleAgeSec === 'number' && body.customStaleAgeSec > 0) {
          customStaleAgeSec = Math.floor(body.customStaleAgeSec);
        }
        if (mode === 'STALE_40MIN' && !frozenSnapshot) {
          await freezeSnapshot().catch(() => {});
        }
        sendJson(res, 200, { ok: true, faultMode, customStaleAgeSec });
        return;
      }

      if (req.method === 'GET' && reqUrl.pathname === '/v1/quote') {
        if (faultMode === 'HTTP_5XX') {
          sendJson(res, 503, {
            error: 'ORACLE_UPSTREAM_503',
            warningSignal: 'HTTP_5XX',
            message: 'Simulated upstream 503 outage (canary warning only, NOT a breach trigger)',
          });
          return;
        }

        if (faultMode === 'LATENCY_SPIKE') {
          await new Promise((r) => setTimeout(r, 2500));
        }

        const activePayTo = faultMode === 'TERM_DRIFT_PAYEE' ? driftPayee : payToDefault;
        const activeAmount = faultMode === 'TERM_DRIFT_PRICE' ? '50000' : slaPriceAtomicUsdc;
        const publicBase =
          options.publicBaseUrl ?? `http://${req.headers.host ?? `localhost:${options.port ?? 4102}`}`;
        const resourceUrl = `${publicBase}${reqUrl.pathname}${reqUrl.search}`;
        const description = 'Hazard Desk 3 HBAR-SAUCE SaucerSwap V1 Fair-Value Advice ($0.01 USDC)';

        let settledTxId: string | undefined;
        let settledPayer: string | undefined;
        let responseHeader: string | undefined;

        if (x402) {
          const requirements = await x402.buildRequirements({
            payTo: activePayTo,
            amountAtomicUsdc: activeAmount,
            resourceUrl,
            description,
          });

          const rawSig = req.headers['payment-signature'] ?? req.headers['x-payment'];
          const paymentSig = Array.isArray(rawSig) ? rawSig[0] : rawSig;

          if (!paymentSig) {
            const challengeHeader = x402.encodeChallengeHeader(
              requirements,
              resourceUrl,
              description,
            );
            const challengeBody = x402.buildChallengeBody(requirements, resourceUrl, description);
            sendJson(res, 402, challengeBody, {
              'payment-required': challengeHeader,
            });
            return;
          }

          const verified = await x402.verifyAndSettle(paymentSig, requirements);
          if (!verified.ok) {
            const challengeHeader = x402.encodeChallengeHeader(
              requirements,
              resourceUrl,
              description,
            );
            sendJson(
              res,
              402,
              {
                ...x402.buildChallengeBody(requirements, resourceUrl, description),
                error: verified.errorReason ?? 'Payment verification failed',
              },
              { 'payment-required': challengeHeader },
            );
            return;
          }
          settledTxId = verified.txId;
          settledPayer = verified.payer;
          responseHeader = verified.responseHeader;
        }

        const extraHeaders: Record<string, string> = {};
        if (responseHeader) {
          extraHeaders['payment-response'] = responseHeader;
          extraHeaders['x-payment-response'] = responseHeader;
        }

        if (faultMode === 'SCHEMA_BAD') {
          const brokenPayload = {
            schema: 'hazard.quote.broken',
            ok: true,
            pair: 'HBAR-SAUCE',
            brokenSchema: true,
            note: 'Missing quoteTs, expectedSauceOut, and minSauceOut after paid 200 OK',
          };
          recentPayments.unshift({
            at: new Date().toISOString(),
            txId: settledTxId,
            payer: settledPayer,
            payTo: activePayTo,
            amountAtomicUsdc: activeAmount,
            faultMode,
            statusCode: 200,
          });
          sendJson(res, 200, brokenPayload, extraHeaders);
          return;
        }

        const hbarIn = reqUrl.searchParams.get('hbarIn') ?? '1.0';
        const nowSec = Math.floor(Date.now() / 1000);

        let snap: SaucerSwapPoolSnapshot;
        let quoteTs = nowSec;
        let commentary = 'Fresh SaucerSwap V1 WHBAR/SAUCE fair-value snapshot within 60s SLA.';

        if (faultMode === 'STALE_40MIN') {
          snap = frozenSnapshot ?? (await getFreshSnapshot(false));
          quoteTs = nowSec - customStaleAgeSec;
          commentary = `STALE CACHE FAULT: serving pre-move snapshot aged ${customStaleAgeSec}s (>60s SLA).`;
        } else {
          snap = await getFreshSnapshot(true);
        }

        const quote = buildQuoteFromSnapshot(snap, {
          hbarIn,
          quoteTs,
          slippageBps,
          commentary,
        });

        recentPayments.unshift({
          at: new Date().toISOString(),
          txId: settledTxId,
          payer: settledPayer,
          payTo: activePayTo,
          amountAtomicUsdc: activeAmount,
          faultMode,
          quoteTs: quote.quoteTs,
          statusCode: 200,
        });
        if (recentPayments.length > 100) recentPayments.pop();

        sendJson(res, 200, quote, extraHeaders);
        return;
      }

      sendJson(res, 404, { error: 'Not found', path: reqUrl.pathname });
    } catch (err: any) {
      console.error('[hazard-oracle] request error:', err);
      sendJson(res, 500, { error: err?.message ?? 'Internal server error' });
    }
  });

  const host = options.host ?? '0.0.0.0';
  const requestedPort = options.port ?? Number(process.env.ORACLE_PORT ?? process.env.PORT ?? 4102);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;
  const baseUrl = options.publicBaseUrl ?? `http://127.0.0.1:${actualPort}`;

  return {
    server,
    port: actualPort,
    baseUrl,
    getState: () => ({
      faultMode,
      customStaleAgeSec,
      payTo: payToDefault,
      slaPriceAtomicUsdc,
      frozenSnapshot,
      latestSnapshot,
      recentPayments: [...recentPayments],
    }),
    setFaultMode: (mode, ageSec) => {
      faultMode = mode;
      if (typeof ageSec === 'number' && ageSec > 0) customStaleAgeSec = Math.floor(ageSec);
    },
    freezeSnapshot,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
