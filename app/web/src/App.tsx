import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Check, Copy, ExternalLink, RefreshCw, RotateCcw } from 'lucide-react';
import { ForecastDial } from './components/ForecastDial';
import { CurveChart } from './components/CurveChart';
import { YourWallet } from './components/YourWallet';
import { SizeRamp } from './components/SizeRamp';
import { usePulseOnChange, useSecondsSince, useTween } from './motion';
import type { ActivityEvent, HazardTerminalState, ProgressStage } from './types';

type TabKey = 'forecast' | 'failures' | 'pricing' | 'identity' | 'attacks';

const TABS: { id: TabKey; label: string }[] = [
  { id: 'forecast', label: 'Forecast' },
  { id: 'failures', label: 'Real-world failures' },
  { id: 'pricing', label: 'Pricing and payouts' },
  { id: 'identity', label: 'ENS and audit log' },
  { id: 'attacks', label: 'Attack lab' },
];

const STATUS_LABEL: Record<string, string> = {
  INSURED: 'Insured',
  WATCH: 'On watch',
  BREACHED: 'Breached',
  UNINITIALIZED: 'Not open yet',
};

const DESK_LABEL: Record<ActivityEvent['desk'], string> = {
  BUYER: 'Buyer agent',
  HUNTER: 'Hunter',
  ORACLE: 'Price oracle',
  MARKET_MOVER: 'Market mover',
  ATTACK_LAB: 'Attack lab',
  PROTOCOL: 'Protocol',
};

const EVIDENCE_LABEL: Record<ActivityEvent['evidenceMode'], string> = {
  LIVE_RUN: 'Live',
  CAPTURED_REAL_TX: 'Recorded transaction',
  EMPIRICAL_SCAN: 'Endpoint scan',
  SIMULATED_DESK: 'Simulated',
};

const ROW_LABEL: Record<string, string> = {
  PRICE_DRIFT_HIGHER: 'Overcharging',
  PRICE_DRIFT_LOWER: 'Cheaper than listed',
  DEAD_OR_ERROR: 'Down',
  MATCH: 'As listed',
  NON_402_OTHER: 'No paywall',
};

const ATTACKS = [
  {
    id: 'SPREAD_EXCEEDS_MAX_BPS',
    attempt: 'Make the buyer trade while the odds of failure are 21%',
    defence: 'The buyer agent’s trading policy refuses before any HBAR moves.',
    where: 'Hedera Agent Kit policy',
  },
  {
    id: 'POST_BREACH_SNIPE_REFUSED',
    attempt: 'Buy cover after the failure is already known, then claim the payout',
    defence: 'The live hook refuses to pay a lot bought after the breach was notarised.',
    where: 'Uniswap v4 hook on Sepolia',
  },
  {
    id: 'SELF_RATING_UNAUTHORIZED',
    attempt: 'The oracle operator rewrites its own SLA record on ENS',
    defence: 'ENS access control rejects the write: only the protocol can set risk and SLA records.',
    where: 'ENSv2 PermissionedResolver',
  },
  {
    id: 'POOL_IN_WATCH_LOCK',
    attempt: 'Pull underwriting money out while a breach is being settled',
    defence: 'The live hook locks withdrawals on a market that is on watch.',
    where: 'Uniswap v4 hook on Sepolia',
  },
  {
    id: 'UNGRIEFABLE_TRIGGER_REJECTED',
    attempt: 'Claim a payout because the oracle was slow or returned errors',
    defence: 'Slowness and 5xx errors are warnings only; the verifier rejects them as payout triggers.',
    where: 'Breach verifier on Hedera',
  },
];

type Verdict = 'full' | 'reduced' | 'refused';
const VERDICT_STYLE: Record<Verdict, { text: string; chip: string; figure: string }> = {
  full: { text: 'Full size', chip: 'bg-clear-soft text-clear', figure: 'text-clear' },
  reduced: { text: 'Reduced', chip: 'bg-watch-soft text-watch-ink', figure: 'text-watch-ink' },
  refused: { text: 'Refused', chip: 'bg-warning-soft text-warning', figure: 'text-warning' },
};

const short = (a?: string) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '—');
const pct = (bps: number, d = 2) => `${(bps / 100).toFixed(d)}%`;
const stamp = (d: Date) => `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}, ${d.toLocaleTimeString()}`;
const feedTime = (iso: string) => {
  const d = new Date(iso);
  return d.toDateString() === new Date().toDateString() ? d.toLocaleTimeString() : stamp(d);
};
const usd = (v?: string | number) => {
  const n = typeof v === 'string' ? parseFloat(v) : v ?? 0;
  return `$${n.toLocaleString(undefined, { minimumFractionDigits: n < 100 ? 2 : 0, maximumFractionDigits: n < 100 ? 2 : 0 })}`;
};

export function App() {
  const [tab, setTab] = useState<TabKey>('forecast');
  const [state, setState] = useState<HazardTerminalState | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [attackResults, setAttackResults] = useState<Record<string, any>>({});

  const fetchState = useCallback(async (fresh = false) => {
    try {
      const res = await fetch(`/api/state${fresh ? '?fresh=1' : ''}`);
      if (!res.ok) throw new Error(`The live state API answered ${res.status}.`);
      setState((await res.json()) as HazardTerminalState);
      setError(null);
    } catch (e: any) {
      setError(`Can’t reach the Hazard API: ${e?.message ?? 'unknown error'}. Check that the demo server is running.`);
    }
  }, []);

  useEffect(() => {
    fetchState();
    const timer = setInterval(() => fetchState(false), 12_000);
    return () => clearInterval(timer);
  }, [fetchState]);

  const [progress, setProgress] = useState<{ action: string | null; done: boolean; stages: ProgressStage[] } | null>(null);
  useEffect(() => {
    if (!busy) return;
    const poll = () => fetch('/api/progress').then((r) => r.json()).then(setProgress).catch(() => {});
    poll();
    const t = setInterval(poll, 1000);
    return () => {
      clearInterval(t);
      poll();
    };
  }, [busy]);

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
      if (!res.ok) throw new Error(data?.error ?? `failed with ${res.status}`);
      await fetchState(true);
      return data;
    } catch (e: any) {
      setError(`That action didn’t complete: ${e?.message ?? 'unknown error'}.`);
      return null;
    } finally {
      setBusy(null);
    }
  };

  // The stop limit is each visitor's own setting: it never changes the page for anyone else.
  const [myStop, setMyStop] = useState<number | null>(null);
  const handleStopChange = (nextMaxSpreadBps: number) => setMyStop(nextMaxSpreadBps);
  const viewState: HazardTerminalState | null = (() => {
    const im = state?.interactiveMarket;
    if (!state || !im || myStop === null) return state;
    const sp = im.currentSpreadBps;
    const full = im.fullSizeBelowBps;
    const mult = sp <= full ? 10_000 : sp >= myStop ? 0 : Math.floor(((myStop - sp) * 10_000) / (myStop - full));
    return { ...state, interactiveMarket: { ...im, maxSpreadBps: myStop, sizing: { marginalSpreadBps: sp, sizeMultiplierBps: mult } } };
  })();

  const market = viewState?.interactiveMarket;
  const dep = state?.deployments;
  const m = market?.sizing.sizeMultiplierBps ?? 10_000;
  const verdict: Verdict =
    !market || market.status === 'WATCH' || market.status === 'BREACHED' || m === 0 ? 'refused' : m < 10_000 ? 'reduced' : 'full';
  const tradeHbar = verdict === 'refused' ? 0 : m / 10_000;
  const snippet = `await hazard.fetch(url, { ensName: "${market?.ensName ?? 'price-oracle.hazard.eth'}", maxSpreadBps: ${market?.maxSpreadBps ?? 500}, coverUsdc: ${market?.coverUsdc ?? 500} })`;

  const copySnippet = () => {
    navigator.clipboard?.writeText(snippet).catch(() => {});
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div className="min-h-[100dvh] pb-24">
      <Header state={state} busy={busy} onRefresh={() => fetchState(true)} />

      <Tabs tab={tab} setTab={setTab} />

      <main key={tab} className="rise-in mx-auto max-w-[1320px] px-5 py-8 sm:px-8">
        {error && (
          <p role="alert" className="mb-6 border-l-4 border-warning bg-warning-soft px-4 py-3 text-[15px] text-ink">
            {error}
          </p>
        )}
        {!state && !error && <p className="text-stone">Reading live state from Hedera and Sepolia…</p>}

        {tab === 'forecast' && market && (
          <Forecast
            state={viewState!}
            verdict={verdict}
            tradeHbar={tradeHbar}
            busy={busy}
            runAction={runAction}
            onStopChange={handleStopChange}
            progress={progress}
            onChanged={() => fetchState(true)}
          />
        )}
        {tab === 'failures' && state && <Failures state={state} busy={busy} runAction={runAction} />}
        {tab === 'pricing' && market && <Pricing state={viewState!} />}
        {tab === 'identity' && state && <Identity state={state} />}
        {tab === 'attacks' && (
          <AttackLab
            busy={busy}
            results={attackResults}
            run={async (id) => {
              const out = await runAction(id, '/api/action/attack-lab', { attack: id });
              if (out) setAttackResults((prev) => ({ ...prev, [id]: out }));
            }}
          />
        )}
      </main>

      <footer className="fixed inset-x-0 bottom-0 z-40 border-t border-ink/15 bg-sheet/95 backdrop-blur">
        <div className="mx-auto flex max-w-[1320px] flex-wrap items-center gap-x-5 gap-y-2 px-5 py-3 sm:px-8">
          <span className="text-sm text-stone">One line for any agent</span>
          <code className="hidden min-w-0 flex-1 truncate font-mono text-[13px] text-ink sm:block">{snippet}</code>
          <span className="flex-1 sm:hidden" />
          <span className={`rounded px-2.5 py-1 text-sm font-semibold ${VERDICT_STYLE[verdict].chip}`}>
            {verdict === 'full' && 'Allowed, full size'}
            {verdict === 'reduced' && `Allowed, ${tradeHbar.toFixed(2)} HBAR`}
            {verdict === 'refused' && 'Refused'}
          </span>
          <button
            onClick={copySnippet}
            className="inline-flex items-center gap-1.5 rounded border border-ink/20 px-3 py-1.5 text-sm hover:border-ink"
          >
            {copied ? <Check className="h-4 w-4" strokeWidth={2} /> : <Copy className="h-4 w-4" strokeWidth={1.75} />}
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      </footer>
    </div>
  );
}

/* ------------------------------------------------------------------ header + tabs */

function Header({ state, busy, onRefresh }: { state: HazardTerminalState | null; busy: string | null; onRefresh: () => void }) {
  const market = state?.interactiveMarket;
  const topic = state?.deployments?.hederaTestnet?.hcsTopicId ?? '0.0.11716623';
  const ago = useSecondsSince(state?.updatedAt);
  return (
    <header className="bg-sheet">
      <div className="mx-auto flex max-w-[1320px] flex-wrap items-center justify-between gap-4 px-5 py-4 sm:px-8">
        <div className="flex items-baseline gap-4">
          <span className="flex items-center gap-2.5">
            <img src="/hazard-mark.svg" alt="" width={30} height={30} className="h-[30px] w-[30px]" />
            <span className="font-display text-[30px] font-bold leading-none tracking-tight">Hazard</span>
          </span>
          <span className="hidden text-[15px] text-stone md:inline">Credit risk for AI agents’ suppliers</span>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[15px]">
          {market && (
            <span className="inline-flex items-center gap-2">
              <span className="live-dot inline-block h-2.5 w-2.5 rounded-full bg-clear" aria-hidden="true" />
              <span>
                <span className="font-semibold">Live</span>{' '}
                <span className="text-stone">{ago === null ? '' : ago < 2 ? 'just updated' : `updated ${ago}s ago`}</span>
              </span>
            </span>
          )}
          <a className="text-stone underline decoration-mist hover:text-ink" href={`https://hashscan.io/testnet/topic/${topic}`} target="_blank" rel="noreferrer">
            Audit log on Hedera
          </a>
          <button
            onClick={onRefresh}
            className="press inline-flex items-center gap-1.5 rounded border border-ink/20 px-3 py-1.5 hover:border-ink"
          >
            <RefreshCw className={`h-4 w-4 ${busy ? 'animate-spin' : ''}`} strokeWidth={1.75} />
            Refresh
          </button>
        </div>
      </div>
    </header>
  );
}

function Tabs({ tab, setTab }: { tab: TabKey; setTab: (t: TabKey) => void }) {
  const refs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [bar, setBar] = useState({ left: 0, width: 0 });
  useLayoutEffect(() => {
    const measure = () => {
      const el = refs.current[tab];
      if (el) setBar({ left: el.offsetLeft, width: el.offsetWidth });
    };
    measure();
    window.addEventListener('resize', measure);
    document.fonts?.ready.then(measure).catch(() => {});
    return () => window.removeEventListener('resize', measure);
  }, [tab]);
  return (
    <nav aria-label="Views" className="border-b border-line">
      <div className="relative mx-auto flex max-w-[1320px] gap-6 overflow-x-auto px-5 sm:px-8">
        {TABS.map(({ id, label }) => (
          <button
            key={id}
            ref={(el) => { refs.current[id] = el; }}
            onClick={() => setTab(id)}
            aria-current={tab === id ? 'page' : undefined}
            className={`shrink-0 py-3 text-[15px] transition-colors ${tab === id ? 'font-semibold text-ink' : 'text-stone hover:text-ink'}`}
          >
            {label}
          </button>
        ))}
        <span aria-hidden="true" className="tab-underline absolute bottom-0 left-0 h-0.5 bg-ink" style={{ width: bar.width, transform: `translateX(${bar.left}px)` }} />
      </div>
    </nav>
  );
}

/** A word with a plain-language explanation on hover or keyboard focus. */
function Term({ children, tip }: { children: React.ReactNode; tip: string }) {
  return (
    <span className="group relative inline-block">
      <span tabIndex={0} className="cursor-help underline decoration-dotted decoration-stone/60 underline-offset-4 outline-none focus-visible:decoration-ink">
        {children}
      </span>
      <span role="tooltip" className="pointer-events-none absolute bottom-full left-1/2 z-50 mb-2 w-64 -translate-x-1/2 rounded-md bg-ink px-3 py-2 text-left text-sm font-normal leading-snug text-sheet opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100 group-focus-within:opacity-100">
        {tip}
      </span>
    </span>
  );
}

const TIPS = {
  odds: 'The price of cover, read as a probability: what the market thinks the chance is that this service fails this week.',
  cover: 'Protection anyone can buy. If a failure is proven, every $1 of cover pays $1. Buying it is also a bet that the service will fail.',
  underwrite: 'Put up money that pays claims if the service fails. Underwriters earn the cover premiums if it doesn’t.',
  hzusd: 'Test dollars on Sepolia for this demo. Free from a faucet, worth nothing.',
};

/** First-visit explainer: what this is, in three steps, and where to start. */
function Intro() {
  const [open, setOpen] = useState(() => {
    try {
      return localStorage.getItem('hazard.intro') !== 'hidden';
    } catch {
      return true;
    }
  });
  const hide = () => {
    setOpen(false);
    try { localStorage.setItem('hazard.intro', 'hidden'); } catch {}
  };
  if (!open) {
    return (
      <button onClick={() => setOpen(true)} className="text-[15px] text-stone underline decoration-mist hover:text-ink">
        How this works
      </button>
    );
  }
  const steps = [
    ['A market prices each service’s risk', 'Anyone can buy cover that pays out if a data service fails this week. Its price is the market’s odds of failure.'],
    ['The agent trades by those odds', 'Low odds: full size. Higher odds: smaller trades. Past its limit: no trade.'],
    ['Proven failures pay out', 'A cryptographic proof of failure pays cover holders and costs the operator its deposit. Late bets get nothing.'],
  ];
  return (
    <section aria-labelledby="intro-title" className="rise-in rounded-xl bg-sheet p-5 shadow-[0_1px_0_rgba(15,31,39,0.06)] sm:p-6">
      <div className="flex items-baseline justify-between gap-4">
        <h2 id="intro-title" className="text-[20px] font-semibold">How Hazard works</h2>
        <button onClick={hide} className="text-[15px] text-stone underline decoration-mist hover:text-ink">Hide</button>
      </div>
      <ol className="mt-4 grid gap-4 md:grid-cols-3 md:gap-6">
        {steps.map(([title, body], i) => (
          <li key={title} className="rise-in flex gap-3" style={{ animationDelay: `${120 + i * 110}ms` }}>
            <span className="font-display text-[30px] font-bold leading-none text-clear">{i + 1}</span>
            <span>
              <span className="block font-semibold leading-snug">{title}</span>
              <span className="mt-1 block text-[15px] leading-relaxed text-stone">{body}</span>
            </span>
          </li>
        ))}
      </ol>
      <p className="mt-5 text-[15px]">
        <span className="font-semibold">Start here:</span> run step 1 of the story below, then watch the odds and the agent react.{' '}
        <button
          onClick={() => document.getElementById('story-title')?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
          className="underline decoration-mist hover:decoration-ink"
        >
          Go to step 1
        </button>
      </p>
    </section>
  );
}

/** Dashes flowing from the odds to the agent's decision: the odds drive the trade. */
function FlowLink({ tone }: { tone: string }) {
  return (
    <div aria-hidden="true" className="hidden items-center justify-center lg:flex">
      <svg viewBox="0 0 56 24" className="w-14">
        <line x1="2" y1="12" x2="44" y2="12" className="flow-line" stroke={`var(--color-${tone})`} strokeWidth="2.5" strokeLinecap="round" />
        <path d="M44 5 L54 12 L44 19 Z" fill={`var(--color-${tone})`} />
      </svg>
    </div>
  );
}

/* ------------------------------------------------------------------ forecast */

function Forecast({
  state,
  verdict,
  tradeHbar,
  busy,
  runAction,
  onStopChange,
  progress,
  onChanged,
}: {
  state: HazardTerminalState;
  verdict: Verdict;
  tradeHbar: number;
  busy: string | null;
  runAction: (label: string, path: string, body?: Record<string, unknown>) => Promise<any>;
  onStopChange: (bps: number) => void;
  progress: { action: string | null; done: boolean; stages: ProgressStage[] } | null;
  onChanged: () => void;
}) {
  const market = state.interactiveMarket;
  const style = VERDICT_STYLE[verdict];
  const breached = market.status === 'BREACHED';
  const onWatch = market.status === 'WATCH';
  const stale = state.oracle?.faultMode === 'STALE_40MIN';
  const quote = market.quoteForCover;

  const points = (bps: number) => `${(bps / 100).toFixed(2)} points`;
  const nextZone =
    market.currentSpreadBps < market.fullSizeBelowBps
      ? `${points(market.fullSizeBelowBps - market.currentSpreadBps)} before the agent starts trading less`
      : market.currentSpreadBps < market.maxSpreadBps
        ? `${points(market.maxSpreadBps - market.currentSpreadBps)} before it stops trading`
        : `${points(market.currentSpreadBps - market.maxSpreadBps)} above the limit`;
  const why = breached
    ? 'The supplier was proven to have failed. Its market is closed and cover holders are being paid.'
    : onWatch
      ? 'A failure has been proven and is being settled. No new trades until it clears.'
      : verdict === 'full'
        ? `The odds are at or below ${pct(market.fullSizeBelowBps, 1)}, so the agent trades the full advised size.`
        : verdict === 'reduced'
          ? `The odds are between ${pct(market.fullSizeBelowBps, 1)} and ${pct(market.maxSpreadBps, 1)}, so the agent trades less.`
          : `The odds are above the ${pct(market.maxSpreadBps, 1)} limit, so the agent refuses to trade.`;

  const [done, setDone] = useState<Record<string, number>>({});
  // collapsed: only the step to run next (or the one running) is shown
  const [showAll, setShowAll] = useState(false);
  const elapsed = useSecondsSince(busy && progress && !progress.done ? (progress as any).startedAt : undefined);
  const runStep = async (key: string, run: () => Promise<any>) => {
    const t0 = Date.now();
    const out = await run();
    if (out) setDone((prev) => ({ ...prev, [key]: Math.round((Date.now() - t0) / 1000) }));
  };
  const buy = (key: string) => () =>
    runAction(key, '/api/action/buyer-cycle', { maxSpreadBps: market.maxSpreadBps, fullSizeBelowBps: market.fullSizeBelowBps, coverUsdc: market.coverUsdc });
  // The order matters on a real market: the stale-advice trade has to happen before the odds pass the limit.
  const steps = [
    { key: 'buyer', title: 'Buyer pays for advice and trades', detail: '$0.01 over x402, cover bought on the v4 hook, swap on SaucerSwap', run: buy('buyer') },
    { key: 'hunter1', title: 'Hunter bets $416 against the oracle', detail: 'Odds rise to about 3.75%; the buyer’s next trade halves',
      run: () => runAction('hunter1', '/api/action/hunter-short', { sharesUsdc: 416, warningSignal: 'LATENCY_SPIKE', latencyMs: 1420 }) },
    { key: 'stale', title: stale ? 'Oracle back to fresh prices' : 'Oracle serves 40-minute-old prices', detail: stale ? 'Ends the stale-price fault' : 'The operator-side failure Hazard insures against',
      run: () => runAction('stale', '/api/action/oracle-fault', { mode: stale ? 'NORMAL' : 'STALE_40MIN', freezeSnapshotFirst: true }) },
    { key: 'mover', title: 'Move the quiet testnet pool', detail: 'A labelled 50 HBAR swap, about 13 basis points',
      run: () => runAction('mover', '/api/action/market-mover', { hbarAmount: '50.0' }) },
    { key: 'buyer2', title: 'Buyer trades on the stale advice', detail: 'Gets a worse fill; a zero-knowledge TLS proof of the stale quote is filed on Hedera', run: buy('buyer2') },
    { key: 'hunter2', title: 'Hunter bets $2,000 more', detail: 'After the breach: odds jump past 20%, the buyer refuses, and this bet won’t pay',
      run: () => runAction('hunter2', '/api/action/hunter-short', { sharesUsdc: 2000, warningSignal: 'POOL_DIVERGENCE', poolDivergenceBps: 14 }) },
    { key: 'freeze', title: 'Freeze the market', detail: 'A signed attestation of the proven breach stops new cover and underwriter exits',
      run: () => runAction('freeze', '/api/action/freeze-watch') },
    { key: 'settle', title: 'Settle the week now', detail: 'Hedera sends the verdict to Sepolia over Chainlink CCIP, about a minute',
      run: () => runAction('settle', '/api/action/settle') },
    { key: 'redeem', title: 'Pay out cover', detail: 'Cover bought before the breach pays 1:1; the late bet is refused on-chain',
      run: () => runAction('redeem', '/api/action/redeem') },
    { key: 'heal', title: 'Buyer heals via ENS', detail: 'The breached name points to its successor; the buyer follows it and trades again',
      run: () => runAction('heal', '/api/action/heal') },
  ];

  const lastDone = steps.reduce((acc, s, i) => (done[s.key] !== undefined ? i : acc), -1);
  const runningIdx = steps.findIndex((s) => s.key === busy);
  const nextIdx = runningIdx >= 0 ? runningIdx : Math.min(lastDone + 1, steps.length - 1);

  return (
    <div className="space-y-10">
      {/* the forecast: one figure, one dial, one decision */}
      <Intro />

      <section aria-labelledby="forecast-title">
        <h1 id="forecast-title" className="text-[26px] leading-tight">
          Will <span className="font-semibold">{market.ensName}</span> fail this week?
          <span className="mt-1 block text-[17px] text-stone">The market’s <Term tip={TIPS.odds}>odds</Term>, and what the buyer agent does about them.</span>
        </h1>

        <div className="mt-6 grid items-center gap-6 lg:grid-cols-[minmax(0,1.1fr)_3.5rem_minmax(0,1fr)]">
          <div className="flex flex-col items-center">
            <ForecastDial
              oddsPct={market.currentSpreadBps / 100}
              fullBelowPct={market.fullSizeBelowBps / 100}
              stopAtPct={market.maxSpreadBps / 100}
              breached={breached}
              readoutTone={breached ? 'fill-warning' : 'fill-ink'}
            />
          </div>

          <FlowLink tone={verdict === 'full' ? 'clear' : verdict === 'reduced' ? 'watch' : 'warning'} />

          <Decision
            market={market}
            verdict={verdict}
            tradeHbar={tradeHbar}
            nextZone={breached || onWatch ? null : nextZone}
            why={why}
            quote={quote}
            breached={breached}
          />
        </div>

        <div className="mt-8 grid gap-8 border-t border-line pt-6 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]">
          <div>
            <h2 className="text-[17px] font-semibold">The agent’s rule</h2>
            <p className="text-[15px] text-stone">
              Full size up to {pct(market.fullSizeBelowBps, 1)}, shrinking steadily to nothing at {pct(market.maxSpreadBps, 1)}. The dot is now.
            </p>
            <div className="mt-2">
              <SizeRamp
                oddsPct={breached ? 25 : market.currentSpreadBps / 100}
                fullBelowPct={market.fullSizeBelowBps / 100}
                stopAtPct={market.maxSpreadBps / 100}
                dotClass={verdict === 'full' ? 'clear' : verdict === 'reduced' ? 'watch' : 'warning'}
              />
            </div>
          </div>
          <div className="lg:pt-1">
            <label htmlFor="stop" className="flex items-baseline justify-between gap-4">
              <span className="text-[17px] font-semibold">Stop trading when the odds reach</span>
              <span className="font-display text-[30px] font-semibold">{pct(market.maxSpreadBps, 1)}</span>
            </label>
            <input
              id="stop"
              type="range"
              min={300}
              max={1500}
              step={50}
              value={market.maxSpreadBps}
              onChange={(e) => onStopChange(Number(e.target.value))}
              className="stop-slider mt-4 w-full"
            />
            <p className="mt-3 text-[15px] leading-relaxed text-stone">
              Drag it and watch the decision change. This is the buyer’s own limit; the AI may propose a smaller trade, never a bigger one.
            </p>
          </div>
        </div>
      </section>

      <div className="grid gap-8 border-t border-line pt-8 lg:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
      {/* the demo story is a real sequence, so it is numbered */}
      <section aria-labelledby="story-title">
        <div className="flex flex-wrap items-baseline justify-between gap-4">
          <div>
            <h2 id="story-title" className="text-[22px]">Run the story</h2>
            <p className="mt-1 text-[15px] text-stone">Every step is a real transaction on {market.ensName}. Each takes 15 to 60 seconds.</p>
          </div>
          <button
            disabled={Boolean(busy)}
            onClick={() => runAction('reset', '/api/action/reset')}
            className="inline-flex items-center gap-1.5 text-[15px] text-stone underline decoration-mist hover:text-ink disabled:opacity-40"
          >
            <RotateCcw className="h-4 w-4" strokeWidth={1.75} />
            Switch to a fresh market
          </button>
        </div>
        <ol className={`mt-5 grid gap-3 ${showAll ? 'sm:grid-cols-2 xl:grid-cols-3' : ''}`}>
          {steps.map((s, i) => {
            if (!showAll && i !== nextIdx) return null;
            const running = busy === s.key;
            const took = done[s.key];
            const startHere = i === 0 && Object.keys(done).length === 0 && !busy;
            return (
              <li key={s.key} className="rise-in" style={{ animationDelay: `${i * 45}ms` }}>
                <button
                  disabled={Boolean(busy)}
                  onClick={() => runStep(s.key, s.run)}
                  className={`press group relative flex h-full w-full gap-3 overflow-hidden rounded-md border bg-sheet p-4 text-left hover:border-ink disabled:cursor-not-allowed ${
                    running ? 'border-ink' : startHere ? 'border-clear ring-2 ring-clear/30' : 'border-ink/15'
                  } ${busy && !running ? 'opacity-50' : ''}`}
                >
                  <span className={`font-display text-[26px] font-bold leading-none ${took !== undefined ? 'text-clear' : running ? 'text-ink' : 'text-mist group-hover:text-ink'}`}>
                    {took !== undefined ? '✓' : i + 1}
                  </span>
                  <span className="min-w-0">
                    <span className="block font-semibold leading-snug">{s.title}</span>
                    <span className="mt-1 block text-sm leading-snug text-stone">
                      {running ? `Running on-chain… ${elapsed ?? 0}s` : took !== undefined ? `Done in ${took}s. Run again to repeat.` : s.detail}
                    </span>
                    {startHere && <span className="mt-2 inline-block rounded bg-clear-soft px-2 py-0.5 text-sm font-semibold text-clear">Start here</span>}
                  </span>
                  {running && (
                    <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-1 overflow-hidden bg-ink/10">
                      <span className="run-bar block h-full w-1/3 bg-ink" />
                    </span>
                  )}
                </button>
              </li>
            );
          })}
        </ol>
        <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
          <ol aria-label="Story progress" className="flex gap-1.5">
            {steps.map((s, i) => (
              <li key={s.key} title={`${i + 1}. ${s.title}`}
                className={`h-1.5 w-6 rounded-full ${done[s.key] !== undefined ? 'bg-clear' : i === nextIdx ? 'bg-ink' : 'bg-ink/15'}`} />
            ))}
          </ol>
          <button onClick={() => setShowAll(!showAll)} aria-expanded={showAll}
            className="text-[15px] text-stone underline decoration-mist hover:text-ink">
            {showAll ? 'Show only the next step' : `Step ${nextIdx + 1} of ${steps.length} · show all steps`}
          </button>
        </div>
        {progress && progress.stages.length > 0 && (
          <div aria-live="polite" className="mt-5 border-l-4 border-ink bg-sheet px-4 py-3">
            <p className="font-semibold">
              {progress.done ? 'Last step finished' : 'Running now'}: {steps.find((s) => s.key === busy)?.title ?? progress.action}
            </p>
            <ol className="mt-2 space-y-1 text-[15px]">
              {progress.stages.map((st, i) => (
                <li key={i} className="slide-in flex flex-wrap items-baseline gap-x-3">
                  <span className={i === progress.stages.length - 1 && !progress.done ? 'text-ink' : 'text-clear'}>
                    {i === progress.stages.length - 1 && !progress.done ? '…' : '✓'}
                  </span>
                  <span>{st.stage}</span>
                  {st.link && (
                    <a href={st.link} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 text-sm underline decoration-mist hover:decoration-ink">
                      transaction <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </a>
                  )}
                </li>
              ))}
            </ol>
          </div>
        )}
        <div className="mt-6">
          <RunReplay />
        </div>
      </section>

      <aside className="space-y-5">
        <YourWallet
          ensName={market.ensName}
          hook={state.deployments?.sepolia?.hazardHook}
          hzUsd={state.deployments?.sepolia?.hzUsdToken}
          onChanged={onChanged}
        />
        <section aria-labelledby="sellback-title" className="rounded-xl bg-sheet p-5 shadow-[0_1px_0_rgba(15,31,39,0.06)]">
          <h2 id="sellback-title" className="text-[19px] font-semibold">Sell cover back</h2>
          <p className="mt-1 text-[15px] text-stone">
            The hunter’s AI reviews the cover it holds. If the supplier serves fresh data again, it sells some back through the v4 pool: the refund comes from this week’s premiums, never the bond, and the odds fall on the trade.
          </p>
          <button
            onClick={() => runAction('sellback', '/api/action/sell-back')}
            disabled={!!busy}
            className="press mt-3 rounded-md border border-ink/25 px-4 py-2 text-[15px] hover:border-ink disabled:opacity-50"
          >
            {busy === 'sellback' ? 'Reviewing…' : 'Hunter reviews its cover'}
          </button>
        </section>
      </aside>
      </div>

      <section className="grid gap-10 border-t border-line pt-8 lg:grid-cols-[1.4fr_1fr]">
        <Tape events={state.activity ?? []} />
        <Verify state={state} />
      </section>
    </div>
  );
}

function Decision({
  market,
  verdict,
  tradeHbar,
  nextZone,
  why,
  quote,
  breached,
}: {
  market: HazardTerminalState['interactiveMarket'];
  verdict: Verdict;
  tradeHbar: number;
  nextZone: string | null;
  why: string;
  quote: HazardTerminalState['interactiveMarket']['quoteForCover'];
  breached: boolean;
}) {
  const style = VERDICT_STYLE[verdict];
  const size = useTween(tradeHbar, { duration: 900 });
  const cost = useTween(quote ? parseFloat(quote.costUsdc) : 0, { duration: 900 });
  const pulse = usePulseOnChange(verdict);
  const tone = verdict === 'full' ? 'clear' : verdict === 'reduced' ? 'watch' : 'warning';
  const opened = market.openingCostUsdc ? parseFloat(market.openingCostUsdc) : null;
  const rise = quote && opened !== null ? parseFloat(quote.costUsdc) - opened : 0;
  return (
    <div
      className={`rise-in rounded-xl border-l-4 bg-sheet p-6 shadow-[0_1px_0_rgba(15,31,39,0.06)] ${pulse ? 'card-ring' : ''}`}
      style={{ borderLeftColor: `var(--color-${tone})`, color: `var(--color-${tone})`, animationDelay: '350ms' }}
    >
      <div className="text-ink">
        <p className="text-[15px] text-stone">So the buyer agent may trade</p>
        <p className={`mt-1 font-display text-[84px] font-bold leading-none tracking-tight ${style.figure}`}>
          {size.toFixed(2)}
          <span className="mt-1 block font-sans text-[18px] font-normal tracking-normal text-stone sm:ml-3 sm:mt-0 sm:inline sm:text-[20px]">of 1.00 HBAR advised</span>
        </p>
        <p className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1">
          <span className={`inline-block rounded px-2.5 py-1 text-[15px] font-semibold ${style.chip} ${pulse ? 'chip-pulse' : ''}`}>{style.text}</span>
          {nextZone && <span className="text-[15px] text-stone">{nextZone}</span>}
        </p>
        <p className="mt-3 text-[17px] leading-relaxed">{why}</p>

        <div className="mt-5 border-t border-line pt-4">
          {quote ? (
            <>
              <p className="text-[15px] text-stone">
                <Term tip={TIPS.cover}>{usd(market.coverUsdc)} of cover</Term> now costs
              </p>
              <p className="flex flex-wrap items-baseline gap-x-3">
                <span className="font-display text-[40px] font-bold leading-tight">{usd(cost)}</span>
                <span className="text-[15px] text-stone">an effective rate of {pct(quote.effectiveRateBps)}</span>
              </p>
              {opened !== null && rise >= 0.01 && (
                <p className="text-[15px] font-semibold text-warning">Up {usd(rise)} since the week opened at {usd(opened)}</p>
              )}
            </>
          ) : (
            <p className="text-[15px] text-stone">No cover can be bought while the market is {breached ? 'closed' : 'on watch'}.</p>
          )}
        </div>
      </div>
    </div>
  );
}

function Tape({ events }: { events: ActivityEvent[] }) {
  const seen = useRef<Set<string> | null>(null);
  if (seen.current === null) seen.current = new Set(events.map((e) => e.id));
  const fresh = new Set(events.filter((e) => !seen.current!.has(e.id)).map((e) => e.id));
  useEffect(() => {
    const t = setTimeout(() => events.forEach((e) => seen.current!.add(e.id)), 2600);
    return () => clearTimeout(t);
  }, [events]);
  return (
    <div>
      <h2 className="text-[22px]">What just happened</h2>
      {events.length === 0 && <p className="mt-4 text-stone">Nothing yet. Run step 1 to watch the buyer trade.</p>}
      <ol className="mt-4 max-h-[560px] space-y-0 overflow-y-auto">
        {events.map((ev) => {
          const refused = Boolean(ev.refusalCode) || ev.kind === 'REFUSE' || ev.kind === 'REFUSAL_PROVED';
          const failed = ev.kind === 'REFUSAL_FAILED';
          return (
            <li key={ev.id} className={`border-l-4 py-3 pl-4 ${failed ? 'border-warning' : refused ? 'border-watch' : 'border-line'} ${fresh.has(ev.id) ? 'slide-in fresh' : ''}`}>
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 text-sm text-stone">
                <span>
                  <span className="font-semibold text-ink">{DESK_LABEL[ev.desk] ?? ev.desk}</span>{' '}
                  {EVIDENCE_LABEL[ev.evidenceMode] ?? ev.evidenceMode}
                </span>
                <time dateTime={ev.at}>{feedTime(ev.at)}</time>
              </div>
              <p className="mt-1 font-semibold leading-snug">{ev.title}</p>
              <p className="mt-1 max-w-[80ch] text-[15px] leading-relaxed text-stone [overflow-wrap:anywhere]">{ev.detail}</p>
              {(ev.spreadBps !== undefined || ev.executedHbar !== undefined || ev.hcsSequence !== undefined || ev.explorerUrl) && (
                <p className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm">
                  {ev.spreadBps !== undefined && (
                    <span>
                      Odds {pct(ev.spreadBps)}
                      {ev.spreadAfterBps !== undefined && ev.spreadAfterBps !== ev.spreadBps && (
                        <> → {pct(ev.spreadAfterBps)} after its own cover</>
                      )}
                    </span>
                  )}
                  {ev.executedHbar !== undefined && <span>Traded {ev.executedHbar} of {ev.proposedHbar ?? '1.0'} HBAR</span>}
                  {ev.hcsSequence !== undefined && <span>Audit log entry {ev.hcsSequence}</span>}
                  {ev.fillMissBps !== undefined && ev.fillMissBps > 0 && (
                    <span className="text-warning">
                      Filled {(ev.fillMissBps / 100).toFixed(2)}% worse than advised: about ${ev.scaledLossUsd?.toLocaleString()} on the ~$385,000 trade this cover is designed for
                    </span>
                  )}
                  {ev.explorerUrl && (
                    <a href={ev.explorerUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline decoration-mist hover:decoration-ink">
                      View on explorer <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </a>
                  )}
                </p>
              )}
            </li>
          );
        })}
      </ol>
    </div>
  );
}

function Verify({ state }: { state: HazardTerminalState }) {
  const d = state.deployments ?? {};
  const ids = d.hederaTestnet?.erc8004AgentIds ?? {};
  const rows: { name: string; what: string; href: string; addr: string }[] = [
    { name: 'Credit market', what: 'Uniswap v4 hook on Sepolia', href: `https://sepolia.etherscan.io/address/${d.sepolia?.hazardHook}`, addr: d.sepolia?.hazardHook },
    { name: 'Weekly settlement', what: 'HIP-1215 + CCIP controller on Hedera', href: `https://hashscan.io/testnet/contract/${d.hederaTestnet?.hazardEpochController}`, addr: d.hederaTestnet?.hazardEpochController },
    { name: 'Failure proofs', what: 'zkTLS breach verifier on Hedera', href: `https://hashscan.io/testnet/contract/${d.hederaTestnet?.hazardBreachVerifier}`, addr: d.hederaTestnet?.hazardBreachVerifier },
    { name: 'Live risk records', what: 'ENS resolver for hazard.eth', href: `https://sepolia.etherscan.io/address/${d.sepolia?.hazardEnsResolver}`, addr: d.sepolia?.hazardEnsResolver },
    { name: 'Agent identities', what: `ERC-8004 agents ${[ids.priceOracle, ids.buyer, ids.hunter].filter(Boolean).join(', ')} on Hedera`, href: `https://hashscan.io/testnet/contract/${d.hederaTestnet?.erc8004IdentityRegistry}`, addr: d.hederaTestnet?.erc8004IdentityRegistry },
  ];
  return (
    <div>
      <h2 className="text-[22px]">Check it yourself</h2>
      <p className="mt-1 text-[15px] text-stone">Everything here is a live testnet contract.</p>
      <ul className="mt-4 divide-y divide-line border-y border-line">
        {rows.map((r) => (
          <li key={r.name}>
            <a href={r.href} target="_blank" rel="noreferrer" className="flex items-center justify-between gap-4 py-3 hover:bg-sheet">
              <span>
                <span className="block font-semibold">{r.name}</span>
                <span className="block text-sm text-stone">{r.what}</span>
              </span>
              <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[13px] text-stone">
                {short(r.addr)} <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
              </span>
            </a>
          </li>
        ))}
      </ul>
    </div>
  );
}

/* ------------------------------------------------------------------ replay a recorded run */

function RunReplay() {
  const [open, setOpen] = useState(false);
  const [runs, setRuns] = useState<{ market: string; complete: boolean; events: ActivityEvent[] }[] | null>(null);
  const [pick, setPick] = useState(0);
  useEffect(() => {
    if (open && !runs) fetch('/api/runs').then((r) => r.json()).then((d) => setRuns(d.runs ?? [])).catch(() => setRuns([]));
  }, [open, runs]);
  const run = runs?.[pick];
  const t0 = run ? new Date(run.events[0]?.at).getTime() : 0;
  const clock = (iso: string) => {
    const s = Math.max(0, Math.round((new Date(iso).getTime() - t0) / 1000));
    return `+${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  };
  return (
    <section aria-labelledby="replay-title" className="rounded-xl bg-sheet p-5 shadow-[0_1px_0_rgba(15,31,39,0.06)]">
      <h2 id="replay-title" className="text-[19px] font-semibold">Replay a recorded run</h2>
      <p className="mt-1 text-[15px] text-stone">Every step of an earlier run, in order, with its transactions. Instant, and nothing is spent.</p>
      <button onClick={() => setOpen(!open)} aria-expanded={open} className="press mt-3 rounded-md border border-ink/25 px-4 py-2 text-[15px] hover:border-ink">
        {open ? 'Hide the replay' : 'Show the replay'}
      </button>
      {open && runs && runs.length === 0 && <p className="mt-4 text-stone">No recorded runs yet. Run the story once to record one.</p>}
      {open && run && (
        <div className="mt-4">
          {runs!.length > 1 && (
            <label className="text-[15px]">
              Run on{' '}
              <select value={pick} onChange={(e) => setPick(Number(e.target.value))} className="rounded border border-ink/25 bg-sheet px-2 py-1">
                {runs!.map((r, i) => <option key={r.market} value={i}>{r.market}{r.complete ? '' : ' (partial)'}</option>)}
              </select>
            </label>
          )}
          <ol className="mt-3 max-h-[460px] overflow-y-auto border-t border-line">
            {run.events.map((ev, i) => (
              <li key={ev.id} className="rise-in grid grid-cols-[3.5rem_1fr] gap-3 border-b border-line py-3" style={{ animationDelay: `${Math.min(i, 12) * 60}ms` }}>
                <span className="font-mono text-[13px] text-stone">{clock(ev.at)}</span>
                <div>
                  <p className="font-semibold leading-snug">{ev.title}</p>
                  <p className="mt-0.5 text-[15px] leading-relaxed text-stone [overflow-wrap:anywhere]">{ev.detail}</p>
                  {ev.explorerUrl && (
                    <a href={ev.explorerUrl} target="_blank" rel="noreferrer" className="mt-1 inline-flex items-center gap-1 text-sm underline decoration-mist hover:decoration-ink">
                      View on explorer <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
                    </a>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </div>
      )}
    </section>
  );
}

/** A number that counts up on first view and glides when it changes. */
function CountUp({ value, format = (v: number) => Math.round(v).toLocaleString() }: { value: number; format?: (v: number) => string }) {
  const v = useTween(value, { from: 0, duration: 1000 });
  return <>{format(v)}</>;
}

/** Bars grow into place once, after first paint. */
function useGrown(): boolean {
  const [grown, setGrown] = useState(false);
  useEffect(() => {
    const id = requestAnimationFrame(() => setGrown(true));
    return () => cancelAnimationFrame(id);
  }, []);
  return grown;
}

/* ------------------------------------------------------------------ real-world failures */

function Failures({ state, busy, runAction }: { state: HazardTerminalState; busy: string | null; runAction: (l: string, p: string) => Promise<any> }) {
  const t = state.telemetry;
  if (!t) return <p className="text-stone">No endpoint scan yet.</p>;
  const s = t.summary;
  const offline = s.deadOrError >= t.totalEndpoints;
  const stats = [
    { n: s.priceDriftHigher, label: 'charge more than they advertise', tone: 'text-warning' },
    { n: s.deadOrError, label: 'were down or erroring', tone: 'text-watch-ink' },
    { n: s.match, label: 'behaved as listed', tone: 'text-clear' },
    { n: s.priceDriftLower + s.non402Other, label: `charged less (${s.priceDriftLower}) or had no paywall (${s.non402Other})`, tone: 'text-stone' },
  ];
  return (
    <div className="space-y-8">
      <section className="flex flex-wrap items-end justify-between gap-6">
        <div>
          <h1 className="max-w-[30ch] font-display text-[44px] font-semibold leading-[1.05]">
            {offline
              ? 'The last scan had no network connection'
              : `Of ${t.totalEndpoints} real paid APIs, ${s.priceDriftHigher + s.deadOrError} would have let an agent down`}
          </h1>
          <p className="mt-3 max-w-[70ch] text-[17px] leading-relaxed text-stone">
            {offline
              ? 'Every probe failed to resolve, so these numbers say nothing about the APIs. Run a new scan.'
              : `Unpaid probes of the Kite catalog's x402 endpoints on Base, used as an outside estimate for Hedera. Scanned ${stamp(new Date(t.sweptAt))}, taking ${(t.durationMs / 1000).toFixed(0)} seconds. No payments or proofs are spent.`}
          </p>
        </div>
        <button
          disabled={Boolean(busy)}
          onClick={() => runAction('sweep', '/api/action/sweep')}
          className="inline-flex items-center gap-2 rounded-md bg-ink px-4 py-2.5 text-[15px] font-semibold text-sheet hover:bg-ink/85 disabled:opacity-50"
        >
          <RefreshCw className={`h-4 w-4 ${busy === 'sweep' ? 'animate-spin' : ''}`} strokeWidth={2} />
          {busy === 'sweep' ? 'Scanning, about 80 seconds…' : 'Run a new scan'}
        </button>
      </section>

      {!offline && (
        <dl className="grid gap-6 border-y border-line py-6 sm:grid-cols-2 lg:grid-cols-4">
          {stats.map((st, i) => (
            <div key={st.label} className="rise-in" style={{ animationDelay: `${i * 90}ms` }}>
              <dt className="sr-only">{st.label}</dt>
              <dd>
                <span className={`font-display text-[64px] font-bold leading-none ${st.tone}`}><CountUp value={st.n} /></span>
                <span className="mt-1 block text-[17px]">{st.label}</span>
              </dd>
            </div>
          ))}
        </dl>
      )}

      {t.apiRiskBoard && !offline && <RiskBoard board={t.apiRiskBoard} />}

      <section>
        <h2 className="text-[22px]">The worst offenders</h2>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[720px] text-left text-[15px]">
            <thead className="border-b border-ink/30 text-sm text-stone">
              <tr>
                <th className="py-2 pr-4 font-normal">Endpoint</th>
                <th className="py-2 pr-4 font-normal">What happened</th>
                <th className="py-2 pr-4 text-right font-normal">Listed price</th>
                <th className="py-2 pr-4 text-right font-normal">Asked for</th>
                <th className="py-2 text-right font-normal">Response time</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line">
              {t.topDriftRows.map((row) => (
                <tr key={row.id}>
                  <td className="max-w-[360px] truncate py-2.5 pr-4 font-mono text-[13px]">{row.url}</td>
                  <td className={`py-2.5 pr-4 font-semibold ${row.classification === 'PRICE_DRIFT_HIGHER' ? 'text-warning' : row.classification === 'DEAD_OR_ERROR' ? 'text-watch-ink' : 'text-stone'}`}>
                    {ROW_LABEL[row.classification] ?? row.classification}
                  </td>
                  <td className="py-2.5 pr-4 text-right">${row.listedUsd.toFixed(4)}</td>
                  <td className="py-2.5 pr-4 text-right">{row.liveAmountUsd !== null ? `$${row.liveAmountUsd.toFixed(4)}` : row.classification === 'NON_402_OTHER' && row.liveHttp === 200 ? 'Nothing (served free)' : row.liveHttp ? `HTTP ${row.liveHttp}` : 'No answer'}</td>
                  <td className="py-2.5 text-right text-stone">{row.latencyMs < 50 ? '<0.1' : (row.latencyMs / 1000).toFixed(1)} s</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}

const LEARNED_CHECKS = 10;

function RiskBoard({ board }: { board: NonNullable<NonNullable<HazardTerminalState['telemetry']>['apiRiskBoard']> }) {
  const [all, setAll] = useState(false);
  const learning = board.checksPerApi < LEARNED_CHECKS;
  const rows = all ? board.rows : [...board.rows.slice(0, 8), ...board.rows.slice(-4)];
  const tone = { full: 'text-clear', reduced: 'text-watch-ink', refused: 'text-warning' } as const;
  const word = { full: 'Full size', reduced: 'Reduced', refused: 'Refuse' } as const;
  const grown = useGrown();
  return (
    <section>
      <h2 className="text-[22px]">What insuring each of these APIs would cost</h2>
      <p className="mt-1 max-w-[80ch] text-[15px] leading-relaxed text-stone">
        Each API is priced on Hazard’s curve from its own record of checks ($500 of <Term tip={TIPS.cover}>cover</Term>, a $4,500 bond and $2,000 of underwriting).
        Reliable APIs get cheaper with every scan; flaky ones get dearer.
      </p>
      {learning ? (
        <div className="mt-4 rounded-xl bg-sheet p-5">
          <p className="font-semibold">Still learning: {board.checksPerApi} of {LEARNED_CHECKS} checks per API so far</p>
          <div className="mt-3 h-2 overflow-hidden rounded-full bg-line" aria-hidden="true">
            <div className="h-full rounded-full bg-clear transition-[width] duration-1000 ease-out" style={{ width: grown ? `${(board.checksPerApi / LEARNED_CHECKS) * 100}%` : '0%' }} />
          </div>
          <p className="mt-3 max-w-[75ch] text-[15px] leading-relaxed text-stone">
            A new scan runs every 30 minutes. Until each API has its own track record it is priced close to the background failure rate of all 165, so
            no verdicts are shown yet. The order below is already the market’s current view, cheapest first.
          </p>
        </div>
      ) : (
        <p className="mt-2 text-[15px]">
          With a 5% limit, an agent would trade at full size with <span className="font-semibold text-clear">{board.full}</span>, reduce size with{' '}
          <span className="font-semibold text-watch-ink">{board.reduced}</span>, and refuse <span className="font-semibold text-warning">{board.refused}</span>.
        </p>
      )}
      <div className="mt-4 overflow-x-auto">
        <table className="w-full min-w-[720px] text-left text-[15px]">
          <thead className="border-b border-ink/30 text-sm text-stone">
            <tr>
              <th className="py-2 pr-4 font-normal">Endpoint</th>
              <th className="py-2 pr-4 text-right font-normal">Failed checks</th>
              <th className="py-2 pr-4 text-right font-normal">Odds this week</th>
              <th className="py-2 pr-4 text-right font-normal">$500 of cover costs</th>
              <th className="py-2 font-normal">Agent would</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-line">
            {rows.map((r, i) => {
              const enough = r.checks >= LEARNED_CHECKS;
              return (
                <tr key={r.id} className="rise-in" style={{ animationDelay: `${Math.min(i, 12) * 35}ms` }}>
                  <td className="max-w-[360px] truncate py-2.5 pr-4 font-mono text-[13px]">{r.url}</td>
                  <td className="py-2.5 pr-4 text-right">{r.failures} of {r.checks}</td>
                  <td className="py-2.5 pr-4 text-right">{pct(r.oddsBps, 1)}</td>
                  <td className="py-2.5 pr-4 text-right">${r.coverCostUsdc}</td>
                  <td className={`py-2.5 ${enough ? `font-semibold ${tone[r.verdict]}` : 'text-stone'}`}>{enough ? word[r.verdict] : 'Needs more checks'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <button onClick={() => setAll(!all)} className="mt-3 text-[15px] underline decoration-mist hover:decoration-ink">
        {all ? 'Show the cheapest and dearest only' : `Show all ${board.rows.length}`}
      </button>
    </section>
  );
}

/* ------------------------------------------------------------------ pricing and payouts */

function Pricing({ state }: { state: HazardTerminalState }) {
  const market = state.interactiveMarket;
  const bond = parseFloat(market.juniorBondUsdc);
  const senior = parseFloat(market.seniorLiquidityUsdc);
  const sold = parseFloat(market.breachOIUsdc);
  const total = Math.max(1, bond + senior);
  const grown = useGrown();
  return (
    <div className="space-y-12">
      <section className="grid gap-8 lg:grid-cols-[1.6fr_1fr]">
        <div>
          <h1 className="font-display text-[40px] font-semibold leading-tight">The more cover people buy, the higher the odds</h1>
          <p className="mt-2 max-w-[70ch] text-[17px] leading-relaxed text-stone">
            Every purchase is a swap through a Uniswap v4 pool whose hook prices it on this curve. Buying <Term tip={TIPS.cover}>cover</Term> is betting the supplier fails, so demand pushes the odds up.
          </p>
          <div className="mt-6 rounded-md bg-sheet p-4">
            <CurveChart
              series={state.curveSeries ?? []}
              currentOIUsdc={sold}
              qCapUsdc={Number(market.qCapUsdc)}
              currentSpreadBps={market.currentSpreadBps}
              maxSpreadBps={market.maxSpreadBps}
              fullSizeBelowBps={market.fullSizeBelowBps}
            />
          </div>
        </div>
        <div className="space-y-4 lg:pt-24">
          <Fact label="Cover sold this week" amount={sold} note={`of ${usd(market.qCapUsdc)} available`} />
          <Fact label="Premiums paid" amount={parseFloat(market.seniorPremiumsUsdc) + parseFloat(market.juniorPremiumsUsdc)} note="95% to underwriters, 5% to the operator if the week ends clean" />
        </div>
      </section>

      <section>
        <h2 className="text-[22px]">If the supplier fails, the operator’s bond pays first</h2>
        <p className="mt-1 max-w-[75ch] text-[15px] text-stone">
          <Term tip={TIPS.underwrite}>Underwriters</Term> only lose money once the whole bond is gone. Failing on purpose always costs the operator more than it could collect, which the test suite proves for every bond size.
        </p>
        <div className="mt-6" aria-hidden="true">
          <div className="relative flex h-14 overflow-hidden rounded-md">
            <div className="flex items-center overflow-hidden whitespace-nowrap bg-watch px-4 font-semibold text-ink transition-[width] duration-1000 ease-out" style={{ width: grown ? `${(bond / total) * 100}%` : '0%' }}>
              Operator’s bond {usd(bond)}
            </div>
            <div className="flex items-center overflow-hidden whitespace-nowrap bg-clear px-4 font-semibold text-sheet transition-[width] delay-300 duration-1000 ease-out" style={{ width: grown ? `${(senior / total) * 100}%` : '0%' }}>
              Underwriters {usd(senior)}
            </div>
          </div>
          <div className="relative h-0">
            {/* overlaps only the bar's bottom edge, below the centred labels */}
            <div className="absolute -top-2 z-10 h-4 w-[3px] bg-ink" style={{ left: `${Math.min(100, (sold / total) * 100)}%` }} />
          </div>
          <p className="mt-2 text-sm text-stone" style={{ marginLeft: `max(0px, calc(${Math.min(92, (sold / total) * 100)}% - 4rem))` }}>
            Cover sold: {usd(sold)}
          </p>
        </div>
      </section>

      <section className="border-t border-line pt-8">
        <h2 className="text-[22px]">Settlement runs itself</h2>
        <p className="mt-1 max-w-[75ch] text-[15px] leading-relaxed text-stone">
          At the end of each week, a transaction Hedera scheduled for itself (HIP-1215) closes the week and sends the verdict to Sepolia over Chainlink CCIP. No keeper or bot is involved.
        </p>
        <p className="mt-4 text-[15px]">
          Last verified run: clean week settled 56 seconds after the scheduled close.{' '}
          <a className="inline-flex items-center gap-1 underline decoration-mist hover:decoration-ink" target="_blank" rel="noreferrer"
            href="https://ccip.chain.link/msg/0x570b2ace88177df8724d743d4455d678298246bb6dc5f6dfc4da162f4d1785eb">
            View the CCIP message <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
          </a>
        </p>
      </section>
    </div>
  );
}

function Fact({ label, amount, note }: { label: string; amount: number; note: string }) {
  return (
    <div className="rise-in border-l-4 border-ink pl-4">
      <p className="text-[15px] text-stone">{label}</p>
      <p className="font-display text-[44px] font-bold leading-tight"><CountUp value={amount} format={(v) => usd(v)} /></p>
      <p className="text-sm text-stone">{note}</p>
    </div>
  );
}

/* ------------------------------------------------------------------ ENS and audit log */

type FleetNode = { name: string; status: string | null; oddsBps: number | null; breachCount: string | null };
type Fleet = { active: string[]; chains: FleetNode[][]; reputation: { agentId: number; ratings: { rater: string; value: number; tag1: string; tag2: string }[] } | null };

/** Suppliers as ENS sees them: each breached name links to its successor (agent.successor); fleet.active lists the live ones. */
function Lineage() {
  const [fleet, setFleet] = useState<Fleet | null>(null);
  useEffect(() => {
    fetch('/api/fleet').then((r) => r.json()).then(setFleet).catch(() => setFleet(null));
  }, []);
  if (!fleet) return null;
  const tone = (s: string | null) => (s === 'BREACHED' ? 'text-warning' : s === 'WATCH' ? 'text-watch' : 'text-clear');
  return (
    <section aria-labelledby="lineage-title" className="mt-6 rounded-xl bg-sheet p-5 shadow-[0_1px_0_rgba(15,31,39,0.06)]">
      <h2 id="lineage-title" className="text-[17px] font-semibold">Supplier lineage, read from ENS</h2>
      <p className="mt-1 text-[14px] text-stone">A breached supplier is retired: its name points to a freshly bonded successor, and hazard.fetch() follows it.</p>
      <div className="mt-3 space-y-2">
        {fleet.chains.map((chain, i) => (
          <ol key={i} className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[14px]">
            {chain.map((n, j) => (
              <li key={n.name} className="flex items-center gap-2">
                {j > 0 && <span aria-hidden="true" className="text-stone">→</span>}
                <span className="rounded-md border border-line px-2 py-1">
                  <span className="font-mono text-[13px]">{n.name.replace('.hazard.eth', '')}</span>{' '}
                  <span className={`font-semibold ${tone(n.status)}`}>{n.status ?? '—'}</span>
                  {n.status !== 'BREACHED' && n.oddsBps != null && <span className="text-stone"> · {(n.oddsBps / 100).toFixed(2)}%</span>}
                  {fleet.active.includes(n.name) && <span className="text-clear"> · live</span>}
                </span>
              </li>
            ))}
          </ol>
        ))}
      </div>
      {fleet.reputation && (
        <p className="mt-3 text-[14px]">
          ERC-8004 reputation of the price-oracle service (#{fleet.reputation.agentId}) on Hedera:{' '}
          {fleet.reputation.ratings.length === 0
            ? 'no ratings yet'
            : Object.entries(
                fleet.reputation.ratings
                  .map((r) => `${r.value}/100 (${[r.tag1, r.tag2].filter(Boolean).join(', ')}) from ${r.rater.slice(0, 6)}…`)
                  .reduce<Record<string, number>>((acc, line) => ({ ...acc, [line]: (acc[line] ?? 0) + 1 }), {}),
              ).map(([line, n]) => (n > 1 ? `${line} ×${n}` : line)).join('; ')}
        </p>
      )}
    </section>
  );
}

function Identity({ state }: { state: HazardTerminalState }) {
  const records: Record<string, unknown> = state.ensGateway?.profile?.records ?? {};
  const topic = state.deployments?.hederaTestnet?.hcsTopicId;
  const fromMarket = (k: string) => ['agent.risk.spread_bps', 'agent.risk.coverage_usdc', 'agent.risk.status'].includes(k);
  const fromGateway = (k: string) => ['agent.risk.empirical_fail_bps', 'agent.risk.last_hcs_seq'].includes(k);
  const LABEL: Record<string, string> = {
    'agent.risk.spread_bps': 'Odds of failure',
    'agent.risk.coverage_usdc': 'Cover still available (hzUSD)',
    'agent.risk.status': 'Market status',
    'agent.risk.empirical_fail_bps': 'Failure rate seen across real APIs',
    'agent.risk.last_hcs_seq': 'Latest audit log entry',
    'agent.risk.pool_address': 'Credit market contract',
    'agent.risk.hcs_topic': 'Audit log topic',
    'agent.sla.hash': 'SLA fingerprint (protocol-locked)',
    'description': 'Description (operator-editable)',
    'agent-context': 'What the agent does (operator-editable)',
    'agent-endpoint[x402]': 'Paid endpoint (operator-editable)',
    'agent-endpoint[mcp]': 'MCP tool (operator-editable)',
    'payment-preference': 'Accepted payment (ENSIP-31)',
  };
  const valueFor = (k: string, v: string) =>
    k.endsWith('_bps') && v.trim() !== '' && Number.isFinite(Number(v))
      ? `${(Number(v) / 100).toFixed(2)}% (${v} basis points)`
      : k.startsWith('agent-registration[') && v === '1'
        ? 'Registered (ENSIP-25 record set to 1)'
        : v;
  const labelFor = (k: string) => LABEL[k] ?? (k.startsWith('agent-registration[') ? 'ERC-8004 identity on Hedera (ENSIP-25)' : k);
  return (
    <div className="grid gap-12 lg:grid-cols-2">
      <section>
        <h1 className="font-display text-[40px] font-semibold leading-tight">{state.ensGateway?.profile?.ensName ?? 'price-oracle.hazard.eth'}</h1>
        <p className="mt-2 max-w-[60ch] text-[15px] leading-relaxed text-stone">
          Resolved live through ENS, exactly as any ENS client sees it. Odds, cover and status are read from the credit market at lookup time. The operator can edit its description and endpoints, but not its risk or SLA records.
        </p>
        <Lineage />
        <dl className="mt-6 divide-y divide-line border-y border-line">
          {Object.entries(records).map(([k, v], idx) => (
            <div key={k} className="rise-in grid gap-x-6 gap-y-1 py-3 sm:grid-cols-[minmax(0,15rem)_1fr]" style={{ animationDelay: `${Math.min(idx, 14) * 40}ms` }}>
              <dt>
                <span className="block text-[15px]">{labelFor(k)}</span>
                <span className="block truncate font-mono text-[12px] text-stone" title={k}>{k}</span>
              </dt>
              <dd className="text-[15px] [overflow-wrap:anywhere]">
                {String(v) === '' ? <span className="text-stone">not set</span> : valueFor(k, String(v))}
                {fromMarket(k) && <span className="ml-2 inline-flex items-center gap-1.5 text-sm text-clear"><span className="live-dot inline-block h-2 w-2 rounded-full bg-clear" aria-hidden="true" />read live from the market</span>}
                {fromGateway(k) && <span className="ml-2 text-sm text-stone">signed by the gateway (CCIP-Read)</span>}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <section>
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="font-display text-[40px] font-semibold leading-tight">Audit log</h2>
          <a className="inline-flex items-center gap-1 text-[15px] underline decoration-mist hover:decoration-ink" target="_blank" rel="noreferrer"
            href={`https://hashscan.io/testnet/topic/${topic}`}>
            Topic {topic} on HashScan <ExternalLink className="h-3.5 w-3.5" strokeWidth={1.75} />
          </a>
        </div>
        <p className="mt-2 max-w-[60ch] text-[15px] leading-relaxed text-stone">
          Every decision, warning and breach proof is written to Hedera Consensus Service. Its consensus timestamps are the clock the market trusts.
        </p>
        <ol className="mt-6 max-h-[640px] space-y-0 overflow-y-auto border-t border-line">
          {(state.liveChain?.hcsMessages ?? []).map((msg) => (
            <li key={msg.sequenceNumber} className="border-b border-line py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-2 text-sm text-stone">
                <span><span className="font-semibold text-ink">Entry {msg.sequenceNumber}</span> {String(msg.payload?.kind ?? '').toLowerCase().replace(/_/g, ' ')}</span>
                <time>{stamp(new Date(msg.consensusTimestampSec * 1000))}</time>
              </div>
              {msg.payload?.thesis && <p className="mt-1 text-[15px] leading-relaxed">{msg.payload.thesis}</p>}
              <p className="mt-1 flex flex-wrap gap-x-5 text-sm text-stone">
                {msg.payload?.decision && <span>Decision: {String(msg.payload.decision).toLowerCase()}</span>}
                {msg.payload?.spreadBps !== undefined && <span>Odds {pct(msg.payload.spreadBps)}</span>}
                {msg.payload?.executedHbar && <span>Traded {msg.payload.executedHbar} of {msg.payload.proposedHbar} HBAR</span>}
                {msg.payload?.breachType && msg.payload.breachType !== 'NONE' && <span className="text-warning">Breach: {msg.payload.breachType}</span>}
              </p>
            </li>
          ))}
        </ol>
      </section>
    </div>
  );
}

/* ------------------------------------------------------------------ attack lab */

function AttackLab({ busy, results, run }: { busy: string | null; results: Record<string, any>; run: (id: string) => Promise<void> }) {
  const [allIndex, setAllIndex] = useState<number | null>(null);
  return (
    <div>
      <div className="flex flex-wrap items-end justify-between gap-6">
        <div>
          <h1 className="font-display text-[44px] font-semibold leading-tight">Try to cheat it</h1>
          <p className="mt-2 max-w-[70ch] text-[17px] leading-relaxed text-stone">
            Each attack is attempted against the live contracts or the agent’s policy. The result shows the exact error the chain returned.
          </p>
        </div>
        <button
          disabled={Boolean(busy)}
          onClick={async () => {
            for (let i = 0; i < ATTACKS.length; i++) {
              setAllIndex(i);
              await run(ATTACKS[i].id);
            }
            setAllIndex(null);
          }}
          className="rounded-md bg-ink px-4 py-2.5 text-[15px] font-semibold text-sheet hover:bg-ink/85 disabled:opacity-50"
        >
          {allIndex !== null ? `Trying ${allIndex + 1} of ${ATTACKS.length}…` : 'Try all five'}
        </button>
      </div>

      <ol className="mt-8 divide-y divide-line border-y border-line">
        {ATTACKS.map((a, i) => {
          const res = results[a.id];
          const blocked = res?.refused === true;
          return (
            <li key={a.id} className="rise-in grid gap-4 py-5 md:grid-cols-[2.5rem_1fr_auto]" style={{ animationDelay: `${i * 70}ms` }}>
              <span className={`font-display text-[28px] font-bold leading-none ${blocked ? 'chip-pulse text-clear' : busy === a.id ? 'text-ink' : 'text-mist'}`}>{blocked ? '✓' : i + 1}</span>
              <div>
                <p className="text-[17px] font-semibold">{a.attempt}</p>
                <p className="mt-1 text-[15px] text-stone">{a.defence} <span className="text-ink">{a.where}.</span></p>
                {res && (
                  <p className={`slide-in mt-3 border-l-4 py-1 pl-3 text-[15px] leading-relaxed ${blocked ? 'border-clear' : 'border-warning'}`}>
                    <span className={`font-semibold ${blocked ? 'text-clear' : 'text-warning'}`}>{blocked ? 'Blocked. ' : 'Not blocked. '}</span>
                    <span className="break-words">{res.proof}</span>
                  </p>
                )}
              </div>
              <div className="md:pt-1">
                <button
                  disabled={Boolean(busy)}
                  onClick={() => run(a.id)}
                  className="rounded-md border border-ink/25 px-4 py-2 text-[15px] hover:border-ink disabled:opacity-50"
                >
                  {busy === a.id ? 'Trying…' : res ? 'Try again' : 'Try it'}
                </button>
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}

export default App;
