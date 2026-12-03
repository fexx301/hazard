import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MONITOR_DATA_DIR = process.env.HAZARD_MONITOR_DATA_DIR ?? path.resolve(__dirname, '../data');
export const ENDPOINTS_MANIFEST_PATH = path.join(MONITOR_DATA_DIR, 'endpoints-165.json');
export const TELEMETRY_LATEST_PATH = path.join(MONITOR_DATA_DIR, 'telemetry-latest.json');
export const TELEMETRY_HISTORY_PATH = path.join(MONITOR_DATA_DIR, 'telemetry-history.jsonl');

export interface EndpointSeed {
  id: string;
  method: string;
  host: string;
  path: string;
  url: string;
  scope: string;
  listedUsd: number;
  nov4Baseline: {
    at: string;
    http: number | null;
    amountUsd: number | null;
    network: string | null;
    payTo: string | null;
    reasons: string[];
  };
}

export type ProbeClassification =
  | 'MATCH'
  | 'PRICE_DRIFT_HIGHER'
  | 'PRICE_DRIFT_LOWER'
  | 'DEAD_OR_ERROR'
  | 'NON_402_OTHER';

export interface EndpointProbeRow {
  id: string;
  scope: string;
  url: string;
  method: string;
  listedUsd: number;
  liveHttp: number | null;
  liveAmountUsd: number | null;
  liveNetwork: string | null;
  livePayTo: string | null;
  driftRatio: number | null;
  latencyMs: number;
  classification: ProbeClassification;
  error?: string;
  nov4Http: number | null;
  nov4AmountUsd: number | null;
}

export interface SweepSnapshot {
  sweptAt: string;
  durationMs: number;
  evidenceMode: 'EMPIRICAL_SCAN';
  note: string;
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
  rows: EndpointProbeRow[];
}

function parseOfferFromX402(
  headers: Headers,
  bodyText: string,
): { amountUsd: number | null; network: string | null; payTo: string | null } {
  const candidates: any[] = [];

  // x402 v2 PAYMENT-REQUIRED header (base64 JSON)
  const reqHeader = headers.get('payment-required') || headers.get('x-payment-required');
  if (reqHeader) {
    try {
      const decoded = Buffer.from(reqHeader, 'base64').toString('utf8');
      const parsed = JSON.parse(decoded);
      if (Array.isArray(parsed?.accepts)) candidates.push(...parsed.accepts);
      else if (parsed?.amount || parsed?.maxAmountRequired) candidates.push(parsed);
    } catch {
      try {
        const parsed = JSON.parse(reqHeader);
        if (Array.isArray(parsed?.accepts)) candidates.push(...parsed.accepts);
      } catch {}
    }
  }

  // JSON body accepts[] (x402 v1 & v2)
  if (bodyText && bodyText.trim().startsWith('{')) {
    try {
      const body = JSON.parse(bodyText);
      if (Array.isArray(body?.accepts)) candidates.push(...body.accepts);
    } catch {}
  }

  if (candidates.length === 0) {
    return { amountUsd: null, network: null, payTo: null };
  }

  // Prefer Base USDC offer (eip155:8453 or base) to compare apples-to-apples against Nov 4 baseline
  const baseOffer =
    candidates.find((c) => {
      const net = String(c?.network || '').toLowerCase();
      return net === 'eip155:8453' || net === 'base';
    }) || candidates[0];

  const rawAmt = baseOffer?.amount ?? baseOffer?.maxAmountRequired;
  let amountUsd: number | null = null;
  if (rawAmt !== undefined && rawAmt !== null) {
    const n = Number(rawAmt);
    if (Number.isFinite(n)) {
      // USDC atomic (6 decimals) unless already fractional USD
      amountUsd = Number.isInteger(n) && n >= 10 ? n / 1_000_000 : n;
    }
  }
  return {
    amountUsd,
    network: baseOffer?.network ? String(baseOffer.network) : null,
    payTo: baseOffer?.payTo ? String(baseOffer.payTo) : null,
  };
}

async function probeSingle(seed: EndpointSeed, timeoutMs = 8000): Promise<EndpointProbeRow> {
  const t0 = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const method = seed.method === 'GET' ? 'GET' : 'POST';
    const init: RequestInit = {
      method,
      headers: {
        accept: 'application/json',
        'user-agent': 'hazard-empirical-monitor/0.1 (unpaid-402-probe)',
        ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
      },
      body: method === 'POST' ? '{}' : undefined,
      signal: controller.signal,
    };
    const res = await fetch(seed.url, init);
    const latencyMs = Date.now() - t0;
    const bodyText = await res.text().catch(() => '');

    if (res.status === 402) {
      const offer = parseOfferFromX402(res.headers, bodyText);
      let classification: ProbeClassification = 'MATCH';
      let driftRatio: number | null = null;
      if (offer.amountUsd !== null && seed.listedUsd > 0) {
        driftRatio = Number((offer.amountUsd / seed.listedUsd).toFixed(4));
        if (offer.amountUsd > seed.listedUsd * 1.0001) {
          classification = 'PRICE_DRIFT_HIGHER';
        } else if (offer.amountUsd < seed.listedUsd * 0.9999) {
          classification = 'PRICE_DRIFT_LOWER';
        }
      }
      return {
        id: seed.id,
        scope: seed.scope,
        url: seed.url,
        method: seed.method,
        listedUsd: seed.listedUsd,
        liveHttp: 402,
        liveAmountUsd: offer.amountUsd,
        liveNetwork: offer.network,
        livePayTo: offer.payTo,
        driftRatio,
        latencyMs,
        classification,
        nov4Http: seed.nov4Baseline.http,
        nov4AmountUsd: seed.nov4Baseline.amountUsd,
      };
    }

    const isDead = res.status === 404 || res.status === 410 || res.status >= 500;
    return {
      id: seed.id,
      scope: seed.scope,
      url: seed.url,
      method: seed.method,
      listedUsd: seed.listedUsd,
      liveHttp: res.status,
      liveAmountUsd: null,
      liveNetwork: null,
      livePayTo: null,
      driftRatio: null,
      latencyMs,
      classification: isDead ? 'DEAD_OR_ERROR' : 'NON_402_OTHER',
      nov4Http: seed.nov4Baseline.http,
      nov4AmountUsd: seed.nov4Baseline.amountUsd,
    };
  } catch (err: any) {
    return {
      id: seed.id,
      scope: seed.scope,
      url: seed.url,
      method: seed.method,
      listedUsd: seed.listedUsd,
      liveHttp: null,
      liveAmountUsd: null,
      liveNetwork: null,
      livePayTo: null,
      driftRatio: null,
      latencyMs: Date.now() - t0,
      classification: 'DEAD_OR_ERROR',
      error: err?.name === 'AbortError' ? 'timeout_8s' : String(err?.cause?.code || err?.message || err).slice(0, 80),
      nov4Http: seed.nov4Baseline.http,
      nov4AmountUsd: seed.nov4Baseline.amountUsd,
    };
  } finally {
    clearTimeout(timer);
  }
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

export async function runEmpiricalSweep(opts: { concurrency?: number; timeoutMs?: number } = {}): Promise<SweepSnapshot> {
  const concurrency = opts.concurrency ?? 10;
  const timeoutMs = opts.timeoutMs ?? 10000;
  const manifest = JSON.parse(fs.readFileSync(ENDPOINTS_MANIFEST_PATH, 'utf8'));
  const seeds: EndpointSeed[] = manifest.endpoints;

  const t0 = Date.now();
  const rows: EndpointProbeRow[] = new Array(seeds.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= seeds.length) break;
      let row = await probeSingle(seeds[idx], timeoutMs);
      // Retry once on transient local timeout/network error
      if (row.liveHttp === null) {
        row = await probeSingle(seeds[idx], timeoutMs);
      }
      rows[idx] = row;
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, seeds.length) }, () => worker()));
  const durationMs = Date.now() - t0;

  let match = 0;
  let priceDriftHigher = 0;
  let priceDriftLower = 0;
  let deadOrError = 0;
  let non402Other = 0;

  for (const r of rows) {
    if (r.classification === 'MATCH') match++;
    else if (r.classification === 'PRICE_DRIFT_HIGHER') priceDriftHigher++;
    else if (r.classification === 'PRICE_DRIFT_LOWER') priceDriftLower++;
    else if (r.classification === 'DEAD_OR_ERROR') deadOrError++;
    else non402Other++;
  }

  const latencies = rows.map((r) => r.latencyMs).sort((a, b) => a - b);
  const total = rows.length;
  const observedHigherOnlyBps = Math.round((priceDriftHigher / total) * 10_000);
  const observedHigherOrDeadBps = Math.round(((priceDriftHigher + deadOrError) / total) * 10_000);

  const nov4Higher = seeds.filter(
    (s) => s.nov4Baseline.amountUsd !== null && s.nov4Baseline.amountUsd > s.listedUsd * 1.0001,
  ).length;
  const nov4Dead = seeds.filter((s) => s.nov4Baseline.http !== 402).length;

  const snapshot: SweepSnapshot = {
    sweptAt: new Date().toISOString(),
    durationMs,
    evidenceMode: 'EMPIRICAL_SCAN',
    note: '165 real public x402 catalog endpoints settling on Base (unpaid HTTP 402 probes only; outside starting estimate for Hedera; zero LLM calls, zero zkFetch calls).',
    totalEndpoints: total,
    summary: {
      match,
      priceDriftHigher,
      priceDriftLower,
      deadOrError,
      non402Other,
      observedHigherOrDeadBps,
      observedHigherOnlyBps,
      p50LatencyMs: percentile(latencies, 50),
      p95LatencyMs: percentile(latencies, 95),
    },
    nov4BaselineSummary: {
      at: manifest.baselineAt,
      total: seeds.length,
      higher: nov4Higher,
      deadOrError: nov4Dead,
      observedHigherBps: Math.round((nov4Higher / seeds.length) * 10_000),
    },
    rows,
  };

  // Guard against transient local Wi-Fi/DNS dropouts poisoning the live Risk Terminal snapshot
  const isTransientDropout = deadOrError > Math.floor(seeds.length * 0.5) && fs.existsSync(TELEMETRY_LATEST_PATH);
  if (!isTransientDropout) {
    fs.writeFileSync(TELEMETRY_LATEST_PATH, JSON.stringify(snapshot, null, 2));
    const historyEntry = {
      sweptAt: snapshot.sweptAt,
      durationMs: snapshot.durationMs,
      totalEndpoints: snapshot.totalEndpoints,
      ...snapshot.summary,
      classes: Object.fromEntries(rows.map((r) => [r.id, r.classification])),
    };
    fs.appendFileSync(TELEMETRY_HISTORY_PATH, `${JSON.stringify(historyEntry)}\n`);
  }

  return snapshot;
}

export function loadLatestTelemetry(): SweepSnapshot | null {
  if (!fs.existsSync(TELEMETRY_LATEST_PATH)) return null;
  return JSON.parse(fs.readFileSync(TELEMETRY_LATEST_PATH, 'utf8'));
}
