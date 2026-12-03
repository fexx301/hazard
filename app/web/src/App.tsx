import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Copy,
  ExternalLink,
  Flame,
  Gauge,
  Globe,
  Layers,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Terminal,
  TrendingDown,
  Zap,
} from 'lucide-react';
import { RiskDial } from './components/RiskDial';
import { CurveChart } from './components/CurveChart';
import type { HazardTerminalState } from './types';

type TabKey = 'dial' | 'monitor' | 'curve' | 'ledger' | 'attacks';

const ATTACK_CASES = [
  {
    id: 'SPREAD_EXCEEDS_MAX_BPS',
    title: '1. Overspread Trade Attempt (2,100 bps > 500 bps)',
    target: 'Hedera Agent Kit v4 SpreadGuardrailPolicy (AbstractPolicy)',
    description:
      'Forces Desk 1 Buyer to attempt a 1.0 HBAR SaucerSwap swap while CDS spread is 2,100 bps. Proves deterministic policy abort with 0 HBAR spent.',
  },
  {
    id: 'POST_BREACH_SNIPE_REFUSED',
    title: '2. Post-Breach Sniper Redemption',
    target: 'Sepolia HazardHook.redeemBreachLot (0x13b7…8888)',
    description:
      'Verifies anti-snipe watermark enforcement: any BREACH lot with acquiredTs >= watchBreachHcsTs reverts POST_BREACH_SNIPE_REFUSED().',
  },
  {
    id: 'SELF_RATING_UNAUTHORIZED',
    title: '3. Operator Self-Rating Tamper Attempt',
    target: 'ENSv2 PermissionedResolver + Hedera HazardBreachVerifier.pinSla',
    description:
      'Executes a LIVE on-chain staticCall from Operator W1 attempting to alter its own SLA/rating. Reverts OwnableUnauthorizedAccount / unauthorized.',
  },
  {
    id: 'POOL_IN_WATCH_LOCK',
    title: '4. Mid-Dispute LP Exit / New Cover During WATCH',
    target: 'Sepolia HazardHook WATCH Lock + hazard.fetch()',
    description:
      'Freezes the pool into WATCH status and proves new cover purchases, senior LP withdrawals, and junior claims are blocked.',
  },
  {
    id: 'UNGRIEFABLE_TRIGGER_REJECTED',
    title: '5. Latency / 5xx Griefing Claim Attempt',
    target: 'LIVE Hedera EVM HazardBreachVerifier (0x52D4…070A)',
    description:
      'Executes a LIVE read-only eth_call against deployed Hedera HazardBreachVerifier with non-breach trigger (BreachType.NONE). Proves revert UNGRIEFABLE_TRIGGER_REJECTED().',
  },
];

export function App() {
  const [tab, setTab] = useState<TabKey>('dial');
  const [state, setState] = useState<HazardTerminalState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [attackResults, setAttackResults] = useState<Record<string, any>>({});

  const fetchState = useCallback(async (fresh = false) => {
    try {
      const res = await fetch(`/api/state${fresh ? '?fresh=1' : ''}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as HazardTerminalState;
      setState(data);
      setError(null);
    } catch (e: any) {
      setError(e?.message ?? 'Failed to load Risk Terminal API');
    }
  }, []);

  useEffect(() => {
    fetchState();
    const timer = setInterval(() => fetchState(false), 12_000);
    return () => clearInterval(timer);
  }, [fetchState]);

  const runAction = async (label: string, path: string, body: Record<string, unknown> = {}) => {
    setBusy(label);
    setError(null);
    try {
      const res = await fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data?.error ?? `Action failed (${res.status})`);
      await fetchState(true);
      return data;
    } catch (e: any) {
      setError(e?.message ?? 'Action failed');
      return null;
    } finally {
      setBusy(null);
    }
  };

  const handleDialChange = async (nextMaxSpreadBps: number) => {
    if (!state) return;
    // Optimistic UI update for crisp responsiveness
    setState((prev) => {
      if (!prev) return prev;
      const s = prev.interactiveMarket.currentSpreadBps;
      const full = prev.interactiveMarket.fullSizeBelowBps;
      const m =
        s <= full
          ? 10_000
          : s >= nextMaxSpreadBps
            ? 0
            : Math.floor(((nextMaxSpreadBps - s) * 10_000) / (nextMaxSpreadBps - full));
      return {
        ...prev,
        interactiveMarket: {
          ...prev.interactiveMarket,
          maxSpreadBps: nextMaxSpreadBps,
          sizing: { marginalSpreadBps: s, sizeMultiplierBps: m },
        },
      };
    });
    await fetch('/api/config/dial', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ maxSpreadBps: nextMaxSpreadBps }),
    }).catch(() => {});
  };

  const market = state?.interactiveMarket;
  const snippet = `const res = await hazard.fetch(url, { ensName: "${market?.ensName ?? 'price-oracle.hazard.eth'}", maxSpreadBps: ${market?.maxSpreadBps ?? 500}, coverUsdc: ${market?.coverUsdc ?? 500} });`;

  const copySnippet = () => {
    navigator.clipboard?.writeText(snippet).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  const isRefused =
    !market ||
    market.status === 'WATCH' ||
    market.status === 'BREACHED' ||
    market.sizing.sizeMultiplierBps === 0;
  const isReduced =
    Boolean(market) && !isRefused && (market?.sizing.sizeMultiplierBps ?? 10_000) < 10_000;

  return (
    <div className="terminal-grid min-h-[100dvh] bg-[#090B0E] pb-20 text-[#E6EBF2]">
      {/* Top Institutional Ticker Header */}
      <header className="sticky top-0 z-30 border-b border-slate-800/90 bg-[#090B0E]/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-4 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-md border border-emerald-500/40 bg-emerald-500/10 font-mono-num text-sm font-bold text-emerald-400">
              HZ
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="font-mono-num text-base font-bold tracking-wider text-white">
                  HAZARD
                </h1>
                <span className="rounded border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-mono-num text-[10px] text-slate-300">
                  AGENT CDS TERMINAL
                </span>
              </div>
              <p className="text-[11px] text-slate-400">
                Hedera Execution &amp; HCS · Sepolia Uniswap v4 Curve · ENSv2 + Chainlink CCIP
              </p>
            </div>
          </div>

          {/* Live Dual-Chain Telemetry Strip */}
          <div className="flex flex-wrap items-center gap-3 font-mono-num text-xs">
            <div className="rounded-md border border-slate-800 bg-[#0D1117] px-2.5 py-1.5">
              <span className="text-slate-500">SAUCERSWAP V1: </span>
              <span className="text-slate-100">
                {state?.liveChain?.saucerswapPool
                  ? `1 HBAR = ${state.liveChain.saucerswapPool.oneHbarQuoteSauce.toFixed(2)} SAUCE`
                  : 'loading…'}
              </span>
            </div>
            <div className="rounded-md border border-slate-800 bg-[#0D1117] px-2.5 py-1.5">
              <span className="text-slate-500">165-API DRIFT: </span>
              <span className="text-amber-300">
                {state?.telemetry
                  ? `${state.telemetry.summary.priceDriftHigher} higher · ${state.telemetry.summary.deadOrError} dead (${state.telemetry.summary.observedHigherOrDeadBps} bps)`
                  : 'loading…'}
              </span>
            </div>
            <div className="rounded-md border border-slate-800 bg-[#0D1117] px-2.5 py-1.5">
              <span className="text-slate-500">HCS TOPIC: </span>
              <a
                href={`https://hashscan.io/testnet/topic/${state?.deployments?.hederaTestnet?.hcsTopicId ?? '0.0.11716623'}`}
                target="_blank"
                rel="noreferrer"
                className="text-emerald-400 hover:underline"
              >
                {state?.deployments?.hederaTestnet?.hcsTopicId ?? '0.0.11716623'}
              </a>
            </div>
            <button
              onClick={() => fetchState(true)}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-200 hover:border-slate-500"
              title="Refresh live chain state"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${busy ? 'animate-spin' : ''}`} strokeWidth={1.75} />
              Sync
            </button>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="mx-auto flex max-w-[1440px] gap-1 overflow-x-auto border-t border-slate-800/70 px-4 py-1.5 sm:px-6">
          {[
            { id: 'dial', label: 'Risk Dial & Desks', icon: Gauge },
            { id: 'monitor', label: '165-Endpoint Scan', icon: Activity },
            { id: 'curve', label: 'v4 Curve & Waterfall', icon: Layers },
            { id: 'ledger', label: 'ENSv2 + HCS Ledger', icon: Globe },
            { id: 'attacks', label: 'Attack Lab (5 Refusals)', icon: ShieldAlert },
          ].map(({ id, label, icon: Icon }) => {
            const active = tab === id;
            return (
              <button
                key={id}
                onClick={() => setTab(id as TabKey)}
                className={`inline-flex items-center gap-2 rounded-md px-3 py-1.5 text-xs font-medium whitespace-nowrap transition ${
                  active
                    ? 'bg-slate-800 text-white shadow-sm'
                    : 'text-slate-400 hover:bg-slate-900 hover:text-slate-200'
                }`}
              >
                <Icon className="h-3.5 w-3.5" strokeWidth={1.75} />
                {label}
              </button>
            );
          })}
        </div>
      </header>

      <main className="mx-auto max-w-[1440px] px-4 py-6 sm:px-6">
        {error && (
          <div className="mb-4 flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-950/40 px-4 py-3 text-xs text-red-200">
            <AlertTriangle className="h-4 w-4 shrink-0 text-red-400" strokeWidth={1.75} />
            <span>{error}</span>
          </div>
        )}

        {/* TAB 1: ONE-DIAL SUPPLIER RISK TERMINAL (Spec v2.5 Default Front Screen) */}
        {tab === 'dial' && market && (
          <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
            {/* Left 7 columns: Dial + Action Deck + Live Proof Banner */}
            <div className="space-y-5 xl:col-span-7">
              <RiskDial
                ensName={market.ensName}
                status={market.status}
                spreadBps={market.currentSpreadBps}
                fullSizeBelowBps={market.fullSizeBelowBps}
                maxSpreadBps={market.maxSpreadBps}
                sizeMultiplierBps={market.sizing.sizeMultiplierBps}
                coverUsdc={market.coverUsdc}
                quotedCostUsdc={market.quoteForCover?.costUsdc}
                effectiveRateBps={market.quoteForCover?.effectiveRateBps}
                cachedLotId={market.cachedBuyerLotId}
                onDialChange={handleDialChange}
              />

              {/* Interactive Autonomous Desk Controls */}
              <div className="rounded-xl border border-slate-800/90 bg-[#0D1117] p-5">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/70 pb-3">
                  <div>
                    <h3 className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-300">
                      Live Three-Desk Execution Controls
                    </h3>
                    <p className="mt-0.5 text-xs text-slate-500">
                      Real Blocky402 Circle USDC ($0.01) x402 · Real SaucerSwap V1 Swaps · Real Hedera HCS Audit
                    </p>
                  </div>
                  <span className="font-mono-num text-[11px] text-slate-400">
                    ORACLE MODE:{' '}
                    <strong className="text-amber-300">{state?.oracle?.faultMode ?? 'NORMAL'}</strong>
                  </span>
                </div>

                <div className="mt-4 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <button
                    disabled={Boolean(busy)}
                    onClick={() =>
                      runAction('buyer', '/api/action/buyer-cycle', {
                        maxSpreadBps: market.maxSpreadBps,
                        fullSizeBelowBps: market.fullSizeBelowBps,
                        coverUsdc: market.coverUsdc,
                      })
                    }
                    className="flex items-center justify-between rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-3 text-left transition hover:bg-emerald-500/20 disabled:opacity-50"
                  >
                    <div>
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
                        <Play className="h-3.5 w-3.5" strokeWidth={1.75} />
                        Desk 1: Run Buyer Agent
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-400">
                        {isRefused
                          ? 'Will REFUSE SPREAD_EXCEEDS_MAX_BPS (0 HBAR)'
                          : `x402 ($0.01 USDC) → Swap ${(market.sizing.sizeMultiplierBps / 10_000).toFixed(2)} HBAR on SaucerSwap`}
                      </div>
                    </div>
                  </button>

                  <button
                    disabled={Boolean(busy)}
                    onClick={() =>
                      runAction('hunter1', '/api/action/hunter-short', {
                        sharesUsdc: 416,
                        warningSignal: 'LATENCY_SPIKE',
                        latencyMs: 1420,
                      })
                    }
                    className="flex items-center justify-between rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-left transition hover:bg-amber-500/20 disabled:opacity-50"
                  >
                    <div>
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-amber-300">
                        <TrendingDown className="h-3.5 w-3.5" strokeWidth={1.75} />
                        Desk 2: Canary Short #1 (+$416)
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-400">
                        Beat 3 · Pushes spread to ~375 bps → Buyer halves trade to 0.5 HBAR
                      </div>
                    </div>
                  </button>

                  <button
                    disabled={Boolean(busy)}
                    onClick={() =>
                      runAction('hunter2', '/api/action/hunter-short', {
                        sharesUsdc: 2000,
                        warningSignal: 'POOL_DIVERGENCE',
                        poolDivergenceBps: 14,
                      })
                    }
                    className="flex items-center justify-between rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-left transition hover:bg-red-500/20 disabled:opacity-50"
                  >
                    <div>
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-red-300">
                        <Flame className="h-3.5 w-3.5" strokeWidth={1.75} />
                        Desk 2: Canary Short #2 (+$2,000)
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-400">
                        Beat 4 · Spikes spread past 2,000 bps → Buyer aborts trade outright
                      </div>
                    </div>
                  </button>

                  <button
                    disabled={Boolean(busy)}
                    onClick={() =>
                      runAction('stale', '/api/action/oracle-fault', {
                        mode: state?.oracle?.faultMode === 'STALE_40MIN' ? 'NORMAL' : 'STALE_40MIN',
                        freezeSnapshotFirst: true,
                      })
                    }
                    className="flex items-center justify-between rounded-lg border border-slate-700 bg-slate-900 px-4 py-3 text-left transition hover:border-slate-500 disabled:opacity-50"
                  >
                    <div>
                      <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                        <Zap className="h-3.5 w-3.5 text-amber-400" strokeWidth={1.75} />
                        Desk 3: Toggle 40-Min Stale Quote Fault
                      </div>
                      <div className="mt-0.5 text-[11px] text-slate-400">
                        Act 4 · Freezes pre-move snapshot &amp; serves STALE_DATA_200
                      </div>
                    </div>
                  </button>
                </div>

                <div className="mt-3 flex flex-wrap items-center justify-between gap-2 pt-2">
                  <button
                    disabled={Boolean(busy)}
                    onClick={() =>
                      runAction('mover', '/api/action/market-mover', { hbarAmount: '50.0' })
                    }
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-[#090B0E] px-3 py-1.5 text-[11px] font-medium text-slate-300 hover:border-amber-500/50 hover:text-amber-200 disabled:opacity-50"
                  >
                    W4 Labeled Testnet Pool Move (50 HBAR · ~13 bps)
                  </button>

                  <button
                    disabled={Boolean(busy)}
                    onClick={() => runAction('reset', '/api/action/reset')}
                    className="inline-flex items-center gap-1.5 rounded-md border border-slate-800 px-3 py-1.5 text-[11px] text-slate-400 hover:border-slate-600 hover:text-white disabled:opacity-50"
                  >
                    <RotateCcw className="h-3 w-3" strokeWidth={1.75} />
                    Reset to 180 bps Baseline
                  </button>
                </div>
              </div>

              {/* Live On-Chain Verified Contracts Banner */}
              <div className="rounded-xl border border-slate-800/90 bg-[#0D1117] p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-semibold uppercase tracking-wider text-slate-300">
                    Live Deployed Testnet Contracts (Sepolia + Hedera 296)
                  </span>
                  <span className="rounded bg-emerald-500/10 px-2 py-0.5 font-mono-num text-[10px] text-emerald-300">
                    LIVE ON-CHAIN
                  </span>
                </div>
                <div className="mt-3 grid grid-cols-1 gap-2 font-mono-num text-[11px] sm:grid-cols-2">
                  <a
                    href={`https://sepolia.etherscan.io/address/${state?.deployments?.sepolia?.hazardHook}`}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center justify-between rounded border border-slate-800 bg-[#090B0E] px-3 py-2 hover:border-slate-600"
                  >
                    <span className="text-slate-400">Sepolia HazardHook (v4)</span>
                    <span className="flex items-center gap-1 text-emerald-300">
                      0x13b7…8888 <ExternalLink className="h-3 w-3" />
                    </span>
                  </a>
                  <a
                    href={`https://hashscan.io/testnet/contract/${state?.deployments?.hederaTestnet?.hazardEpochController}`}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center justify-between rounded border border-slate-800 bg-[#090B0E] px-3 py-2 hover:border-slate-600"
                  >
                    <span className="text-slate-400">Hedera EpochController</span>
                    <span className="flex items-center gap-1 text-emerald-300">
                      0xeF64…EcFC <ExternalLink className="h-3 w-3" />
                    </span>
                  </a>
                  <a
                    href={`https://hashscan.io/testnet/contract/${state?.deployments?.hederaTestnet?.hazardBreachVerifier}`}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center justify-between rounded border border-slate-800 bg-[#090B0E] px-3 py-2 hover:border-slate-600"
                  >
                    <span className="text-slate-400">Hedera BreachVerifier</span>
                    <span className="flex items-center gap-1 text-emerald-300">
                      0x52D4…070A <ExternalLink className="h-3 w-3" />
                    </span>
                  </a>
                  <a
                    href={`https://sepolia.etherscan.io/address/${state?.deployments?.sepolia?.hazardEnsResolver}`}
                    target="_blank"
                    rel="noreferrer"
                    className="flex items-center justify-between rounded border border-slate-800 bg-[#090B0E] px-3 py-2 hover:border-slate-600"
                  >
                    <span className="text-slate-400">Sepolia HazardEnsResolver</span>
                    <span className="flex items-center gap-1 text-emerald-300">
                      0x30A3…8f06 <ExternalLink className="h-3 w-3" />
                    </span>
                  </a>
                </div>
              </div>
            </div>

            {/* Right 5 columns: Live Execution Tape */}
            <div className="rounded-xl border border-slate-800/90 bg-[#0D1117] p-5 xl:col-span-5">
              <div className="flex items-center justify-between border-b border-slate-800/80 pb-3">
                <div className="flex items-center gap-2">
                  <Terminal className="h-4 w-4 text-emerald-400" strokeWidth={1.75} />
                  <h3 className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-200">
                    Live Execution &amp; Guardrail Tape
                  </h3>
                </div>
                <span className="font-mono-num text-[11px] text-slate-500">
                  {state?.activity?.length ?? 0} events
                </span>
              </div>

              <div className="mt-4 max-h-[620px] space-y-3 overflow-y-auto pr-1">
                {(state?.activity ?? []).map((ev) => {
                  const isRef = Boolean(ev.refusalCode) || ev.kind === 'REFUSE';
                  return (
                    <div
                      key={ev.id}
                      className={`rounded-lg border p-3.5 ${
                        isRef
                          ? 'border-red-500/40 bg-red-950/20'
                          : 'border-slate-800 bg-[#090B0E]'
                      }`}
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="rounded bg-slate-800 px-1.5 py-0.5 font-mono-num text-[10px] font-semibold text-slate-300">
                            {ev.desk}
                          </span>
                          <span className="font-mono-num text-[10px] text-slate-500">
                            {ev.evidenceMode}
                          </span>
                        </div>
                        <span className="font-mono-num text-[10px] text-slate-500">
                          {new Date(ev.at).toLocaleTimeString()}
                        </span>
                      </div>
                      <div
                        className={`mt-1.5 text-xs font-semibold ${
                          isRef ? 'text-red-300' : 'text-slate-100'
                        }`}
                      >
                        {ev.title}
                      </div>
                      <p className="mt-1 text-xs leading-relaxed text-slate-400">{ev.detail}</p>
                      <div className="mt-2 flex flex-wrap items-center gap-3 font-mono-num text-[10px] text-slate-400">
                        {ev.spreadBps !== undefined && <span>spread: {ev.spreadBps} bps</span>}
                        {ev.executedHbar !== undefined && (
                          <span>
                            size: {ev.executedHbar}/{ev.proposedHbar ?? '1.0'} HBAR
                          </span>
                        )}
                        {ev.hcsSequence !== undefined && <span>HCS seq #{ev.hcsSequence}</span>}
                        {ev.explorerUrl && (
                          <a
                            href={ev.explorerUrl}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-emerald-400 hover:underline"
                          >
                            Explorer <ExternalLink className="h-2.5 w-2.5" />
                          </a>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: 165-ENDPOINT EMPIRICAL X402 SCAN */}
        {tab === 'monitor' && state?.telemetry && (
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-800 bg-[#0D1117] p-5">
              <div>
                <div className="text-[11px] uppercase tracking-[0.16em] text-amber-300">
                  Empirical Evidence · 165 Real Kite Catalog x402 Endpoints on Base (Outside Estimate for Hedera)
                </div>
                <h2 className="mt-1 text-lg font-semibold text-white">
                  Live Longitudinal Price-Drift &amp; Outage Monitor
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Last live unpaid 402 sweep: {new Date(state.telemetry.sweptAt).toLocaleString()} (
                  {(state.telemetry.durationMs / 1000).toFixed(1)}s) · Zero LLM or Reclaim quota spent
                </p>
              </div>
              <button
                disabled={Boolean(busy)}
                onClick={() => runAction('sweep', '/api/action/sweep')}
                className="inline-flex items-center gap-2 rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2 text-xs font-semibold text-emerald-300 hover:bg-emerald-500/20 disabled:opacity-50"
              >
                <RefreshCw className={`h-3.5 w-3.5 ${busy === 'sweep' ? 'animate-spin' : ''}`} />
                Run Live 165-Endpoint Sweep Now
              </button>
            </div>

            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <div className="rounded-xl border border-slate-800 bg-[#0D1117] p-4">
                <div className="text-[11px] uppercase tracking-wider text-slate-400">
                  Overcharging (&gt; Listed)
                </div>
                <div className="mt-1 font-mono-num text-2xl font-bold text-red-400">
                  {state.telemetry.summary.priceDriftHigher} / {state.telemetry.totalEndpoints}
                </div>
                <div className="mt-1 font-mono-num text-xs text-slate-500">
                  {state.telemetry.summary.observedHigherOnlyBps} bps · Nov 4 baseline:{' '}
                  {state.telemetry.nov4BaselineSummary.higher}
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-[#0D1117] p-4">
                <div className="text-[11px] uppercase tracking-wider text-slate-400">
                  Dead / 5xx / Timeout
                </div>
                <div className="mt-1 font-mono-num text-2xl font-bold text-amber-300">
                  {state.telemetry.summary.deadOrError} / {state.telemetry.totalEndpoints}
                </div>
                <div className="mt-1 font-mono-num text-xs text-slate-500">
                  Nov 4 baseline: {state.telemetry.nov4BaselineSummary.deadOrError} (worsened!)
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-[#0D1117] p-4">
                <div className="text-[11px] uppercase tracking-wider text-slate-400">
                  Combined Higher + Dead
                </div>
                <div className="mt-1 font-mono-num text-2xl font-bold text-white">
                  {(state.telemetry.summary.observedHigherOrDeadBps / 100).toFixed(1)}%
                </div>
                <div className="mt-1 font-mono-num text-xs text-slate-500">
                  {state.telemetry.summary.observedHigherOrDeadBps} bps → served via ENS CCIP-Read
                </div>
              </div>

              <div className="rounded-xl border border-slate-800 bg-[#0D1117] p-4">
                <div className="text-[11px] uppercase tracking-wider text-slate-400">
                  Live Latency (p50 / p95)
                </div>
                <div className="mt-1 font-mono-num text-2xl font-bold text-slate-100">
                  {state.telemetry.summary.p50LatencyMs}ms
                </div>
                <div className="mt-1 font-mono-num text-xs text-slate-500">
                  p95: {state.telemetry.summary.p95LatencyMs}ms · {state.telemetry.history.length}{' '}
                  sweeps logged
                </div>
              </div>
            </div>

            <div className="overflow-hidden rounded-xl border border-slate-800 bg-[#0D1117]">
              <div className="border-b border-slate-800 px-5 py-3 text-xs font-semibold uppercase tracking-wider text-slate-300">
                Live Drifting &amp; Failing Endpoints (Top 20 Sample)
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="border-b border-slate-800 bg-[#090B0E] font-mono-num text-[11px] uppercase text-slate-400">
                    <tr>
                      <th className="px-4 py-2.5">Endpoint</th>
                      <th className="px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5">Listed USD</th>
                      <th className="px-4 py-2.5">Live 402 USD</th>
                      <th className="px-4 py-2.5">HTTP</th>
                      <th className="px-4 py-2.5">Latency</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/70 font-mono-num">
                    {state.telemetry.topDriftRows.map((row) => (
                      <tr key={row.id} className="hover:bg-slate-900/60">
                        <td className="max-w-[340px] truncate px-4 py-2.5 text-slate-200">
                          {row.url}
                        </td>
                        <td className="px-4 py-2.5">
                          <span
                            className={`rounded px-2 py-0.5 text-[10px] font-semibold ${
                              row.classification === 'PRICE_DRIFT_HIGHER'
                                ? 'bg-red-500/15 text-red-300'
                                : row.classification === 'DEAD_OR_ERROR'
                                  ? 'bg-amber-500/15 text-amber-300'
                                  : 'bg-slate-800 text-slate-300'
                            }`}
                          >
                            {row.classification}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 text-slate-400">
                          ${row.listedUsd.toFixed(4)}
                        </td>
                        <td className="px-4 py-2.5 text-white">
                          {row.liveAmountUsd !== null ? `$${row.liveAmountUsd.toFixed(4)}` : '—'}
                        </td>
                        <td className="px-4 py-2.5 text-slate-400">{row.liveHttp ?? 'ERR'}</td>
                        <td className="px-4 py-2.5 text-slate-400">{row.latencyMs}ms</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}

        {/* TAB 3: UNISWAP V4 CURVE, WATERFALL & CCIP SETTLEMENT */}
        {tab === 'curve' && market && (
          <div className="space-y-5">
            <CurveChart
              series={state?.curveSeries ?? []}
              currentOIUsdc={Number(market.breachOIUsdc)}
              qCapUsdc={Number(market.qCapUsdc)}
              currentSpreadBps={market.currentSpreadBps}
              maxSpreadBps={market.maxSpreadBps}
              fullSizeBelowBps={market.fullSizeBelowBps}
            />

            <div className="grid grid-cols-1 gap-5 lg:grid-cols-2">
              {/* Bond & Senior Waterfall */}
              <div className="rounded-xl border border-slate-800 bg-[#0D1117] p-5">
                <h3 className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-300">
                  Loss-Absorption Waterfall (Theorem 2: Negative-EV Self-Sabotage)
                </h3>
                <p className="mt-1 text-xs text-slate-400">
                  Operator&apos;s first-loss bond absorbs 100% of initial breach payouts before senior LP capital is touched. Buying all Q_cap and failing on purpose is strictly negative EV.
                </p>

                <div className="mt-4 space-y-3 font-mono-num text-xs">
                  <div className="rounded-lg border border-amber-500/30 bg-amber-950/15 p-3.5">
                    <div className="flex justify-between">
                      <span className="font-semibold text-amber-300">
                        Tier 1 — Operator First-Loss Bond (B)
                      </span>
                      <span className="font-bold text-white">${market.juniorBondUsdc} hzUSD</span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-400">
                      Slashed 100% on SETTLED_BREACHED · Earns 5% clean-epoch yield (forfeited on breach)
                    </div>
                  </div>

                  <div className="rounded-lg border border-emerald-500/30 bg-emerald-950/15 p-3.5">
                    <div className="flex justify-between">
                      <span className="font-semibold text-emerald-300">
                        Tier 2 — Senior LP Pool (L) + CCIP-BnM Rebate
                      </span>
                      <span className="font-bold text-white">
                        ${market.seniorLiquidityUsdc} hzUSD
                      </span>
                    </div>
                    <div className="mt-1 text-[11px] text-slate-400">
                      Covers OI above B (capped at Q_cap = min(B+L, 1.45·B) = ${market.qCapUsdc}) · Earns 95% premiums + CCIP-BnM rebates
                    </div>
                  </div>
                </div>
              </div>

              {/* Live Verified Autonomous HIP-1215 -> CCIP -> Sepolia Proof */}
              <div className="rounded-xl border border-slate-800 bg-[#0D1117] p-5">
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-300">
                    Verified Autonomous Cross-Chain Settlement
                  </h3>
                  <span className="rounded bg-emerald-500/15 px-2 py-0.5 font-mono-num text-[10px] font-semibold text-emerald-300">
                    SETTLED_CLEAN (56s)
                  </span>
                </div>
                <p className="mt-1 text-xs text-slate-400">
                  Hedera HIP-1215 (0x16b) fired autonomously with zero keeper, dispatched Chainlink CCIP 2.0 to Sepolia HazardHook 0x13b7…8888, and crystallised senior/junior premiums.
                </p>

                <div className="mt-4 space-y-2 font-mono-num text-xs">
                  <div className="flex justify-between border-b border-slate-800/70 pb-2">
                    <span className="text-slate-500">Live Sepolia smoke.hazard</span>
                    <span className="text-slate-200">
                      {state?.liveChain?.sepoliaSmokeMarket
                        ? `Epoch #${state.liveChain.sepoliaSmokeMarket.epochId} · ${state.liveChain.sepoliaSmokeMarket.status} · ${state.liveChain.sepoliaSmokeMarket.currentSpreadBps} bps`
                        : '500 BREACH → 9.968442 hzUSD (180→238 bps)'}
                    </span>
                  </div>
                  <div className="flex justify-between border-b border-slate-800/70 pb-2">
                    <span className="text-slate-500">Live price-oracle.hazard.eth</span>
                    <span className="text-emerald-300">
                      {state?.liveChain?.sepoliaPrimaryMarket
                        ? `B=$${state.liveChain.sepoliaPrimaryMarket.juniorBondHzUsd} · L=$${state.liveChain.sepoliaPrimaryMarket.seniorLiquidityHzUsd} · ${state.liveChain.sepoliaPrimaryMarket.currentSpreadBps} bps`
                        : 'Pending registration'}
                    </span>
                  </div>
                  <div className="flex justify-between pt-1">
                    <span className="text-slate-500">CCIP Message Proof</span>
                    <a
                      href="https://ccip.chain.link/msg/0x570b2ace88177df8724d743d4455d678298246bb6dc5f6dfc4da162f4d1785eb"
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1 text-emerald-400 hover:underline"
                    >
                      0x570b…85eb <ExternalLink className="h-3 w-3" />
                    </a>
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* TAB 4: ENSv2 + HEDERA HCS LIVE LEDGER */}
        {tab === 'ledger' && (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left: ENSv2 Fleet & CCIP-Read Inspector */}
            <div className="rounded-xl border border-slate-800 bg-[#0D1117] p-5 lg:col-span-6">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-200">
                    ENSv2 Fleet &amp; ERC-3668 CCIP-Read Inspector
                  </h3>
                  <p className="mt-0.5 font-mono-num text-[11px] text-slate-400">
                    UniversalResolver V2: 0x85ed…92cf · Gateway Signer:{' '}
                    {state?.ensGateway?.signerAddress?.slice(0, 10)}…
                  </p>
                </div>
                <span className="rounded bg-emerald-500/10 px-2 py-0.5 font-mono-num text-[10px] text-emerald-300">
                  ENSIP-25/26/28/31
                </span>
              </div>

              <div className="mt-4 space-y-2 font-mono-num text-xs">
                {Object.entries(state?.ensGateway?.profile?.records ?? {}).map(([k, v]) => (
                  <div
                    key={k}
                    className="flex flex-col gap-0.5 rounded border border-slate-800/80 bg-[#090B0E] px-3 py-2"
                  >
                    <span className="text-[10px] text-slate-500">{k}</span>
                    <span className="break-all text-slate-200">{String(v)}</span>
                  </div>
                ))}
              </div>
            </div>

            {/* Right: Live Hedera HCS Topic Stream */}
            <div className="rounded-xl border border-slate-800 bg-[#0D1117] p-5 lg:col-span-6">
              <div className="flex items-center justify-between border-b border-slate-800 pb-3">
                <div>
                  <h3 className="text-xs font-semibold uppercase tracking-[0.16em] text-slate-200">
                    Live Hedera HCS Audit Topic ({state?.deployments?.hederaTestnet?.hcsTopicId})
                  </h3>
                  <p className="mt-0.5 font-mono-num text-[11px] text-slate-400">
                    Authoritative Mirror Node consensus_timestamp anti-snipe watermarks
                  </p>
                </div>
                <a
                  href={`https://hashscan.io/testnet/topic/${state?.deployments?.hederaTestnet?.hcsTopicId}`}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-mono-num text-xs text-emerald-400 hover:underline"
                >
                  HashScan <ExternalLink className="h-3 w-3" />
                </a>
              </div>

              <div className="mt-4 max-h-[540px] space-y-2.5 overflow-y-auto pr-1 font-mono-num text-xs">
                {(state?.liveChain?.hcsMessages ?? []).map((m) => (
                  <div
                    key={m.sequenceNumber}
                    className="rounded-lg border border-slate-800 bg-[#090B0E] p-3"
                  >
                    <div className="flex items-center justify-between text-[11px]">
                      <span className="font-semibold text-emerald-300">
                        SEQ #{m.sequenceNumber} · {m.payload?.kind}
                      </span>
                      <span className="text-slate-500">ts: {m.consensusTimestamp}</span>
                    </div>
                    <div className="mt-1 text-slate-200">{m.payload?.thesis}</div>
                    <div className="mt-1.5 flex flex-wrap gap-3 text-[10px] text-slate-400">
                      <span>decision: {m.payload?.decision ?? 'n/a'}</span>
                      {m.payload?.spreadBps !== undefined && (
                        <span>spread: {m.payload.spreadBps} bps</span>
                      )}
                      {m.payload?.executedHbar && (
                        <span>
                          swap: {m.payload.executedHbar}/{m.payload.proposedHbar} HBAR
                        </span>
                      )}
                      {m.payload?.breachType && m.payload.breachType !== 'NONE' && (
                        <span className="text-red-400">breach: {m.payload.breachType}</span>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* TAB 5: ATTACK LAB (ALL 5 ADVERSARIAL REFUSALS) */}
        {tab === 'attacks' && (
          <div className="space-y-4">
            <div className="rounded-xl border border-slate-800 bg-[#0D1117] p-5">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-base font-semibold text-white">
                    Live Adversarial Attack Lab — 5 Deterministic Protocol Refusals
                  </h2>
                  <p className="mt-1 text-xs text-slate-400">
                    Click any attack vector to execute the refusal live against our Hedera Agent Kit policy, Sepolia HazardHook invariants, and deployed Hedera HazardBreachVerifier (0x52D4…070A).
                  </p>
                </div>
                <button
                  disabled={Boolean(busy)}
                  onClick={async () => {
                    for (const a of ATTACK_CASES) {
                      const out = await runAction(a.id, '/api/action/attack-lab', { attack: a.id });
                      if (out) {
                        setAttackResults((prev) => ({ ...prev, [a.id]: out }));
                      }
                    }
                  }}
                  className="inline-flex items-center gap-2 rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-2 text-xs font-semibold text-red-300 hover:bg-red-500/20 disabled:opacity-50"
                >
                  <ShieldCheck className="h-4 w-4" strokeWidth={1.75} />
                  Run All 5 Refusal Proofs
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {ATTACK_CASES.map((c) => {
                const res = attackResults[c.id];
                return (
                  <div
                    key={c.id}
                    className={`rounded-xl border p-5 ${
                      res?.refused
                        ? 'border-emerald-500/40 bg-emerald-950/10'
                        : 'border-slate-800 bg-[#0D1117]'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div>
                        <h3 className="text-sm font-semibold text-white">{c.title}</h3>
                        <div className="mt-0.5 font-mono-num text-[11px] text-slate-400">
                          {c.target}
                        </div>
                      </div>
                      {res?.refused && (
                        <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-2 py-0.5 font-mono-num text-[10px] font-bold text-emerald-300">
                          <CheckCircle2 className="h-3 w-3" /> BLOCKED
                        </span>
                      )}
                    </div>
                    <p className="mt-2 text-xs leading-relaxed text-slate-400">{c.description}</p>

                    {res && (
                      <div className="mt-3 rounded-lg border border-slate-800 bg-[#090B0E] p-3 font-mono-num text-[11px] text-emerald-200">
                        {res.proof}
                      </div>
                    )}

                    <button
                      disabled={Boolean(busy)}
                      onClick={async () => {
                        const out = await runAction(c.id, '/api/action/attack-lab', {
                          attack: c.id,
                        });
                        if (out) setAttackResults((prev) => ({ ...prev, [c.id]: out }));
                      }}
                      className="mt-3 inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs font-medium text-slate-200 hover:border-slate-500 disabled:opacity-50"
                    >
                      Fire Attack &amp; Verify Refusal
                    </button>
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </main>

      {/* Spec v2.5 Pinned Lower-Third hazard.fetch() Developer One-Liner */}
      <footer className="fixed inset-x-0 bottom-0 z-40 border-t border-slate-800 bg-[#090B0E]/95 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-3 px-4 py-2.5 sm:px-6">
          <div className="flex min-w-0 flex-1 items-center gap-2.5">
            <span className="shrink-0 rounded border border-emerald-500/30 bg-emerald-500/10 px-2 py-0.5 font-mono-num text-[10px] font-semibold text-emerald-300">
              SDK / MCP
            </span>
            <code className="truncate font-mono-num text-xs text-slate-200">{snippet}</code>
          </div>
          <div className="flex items-center gap-2.5">
            <span
              className={`rounded px-2 py-0.5 font-mono-num text-[10px] font-bold ${
                isRefused
                  ? 'bg-red-500/15 text-red-400'
                  : isReduced
                    ? 'bg-amber-500/15 text-amber-300'
                    : 'bg-emerald-500/15 text-emerald-300'
              }`}
            >
              {isRefused
                ? 'REFUSE · SPREAD_EXCEEDS_MAX_BPS'
                : isReduced
                  ? `REDUCED · m=${((market?.sizing.sizeMultiplierBps ?? 0) / 100).toFixed(0)}%`
                  : 'ALLOW · FULL SIZE (1.0 HBAR)'}
            </span>
            <button
              onClick={copySnippet}
              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2.5 py-1 font-mono-num text-[11px] text-slate-300 hover:border-slate-500"
            >
              <Copy className="h-3 w-3" strokeWidth={1.75} />
              {copied ? 'Copied' : 'Copy'}
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
export default App;
