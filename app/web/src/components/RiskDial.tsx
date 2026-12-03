import React from 'react';

interface RiskDialProps {
  ensName: string;
  status: 'UNINITIALIZED' | 'INSURED' | 'WATCH' | 'BREACHED';
  spreadBps: number;
  fullSizeBelowBps: number;
  maxSpreadBps: number;
  sizeMultiplierBps: number;
  coverUsdc: number;
  quotedCostUsdc?: string;
  effectiveRateBps?: number;
  cachedLotId?: string | null;
  onDialChange: (nextMaxSpreadBps: number) => void;
}

export const RiskDial: React.FC<RiskDialProps> = ({
  ensName,
  status,
  spreadBps,
  fullSizeBelowBps,
  maxSpreadBps,
  sizeMultiplierBps,
  coverUsdc,
  quotedCostUsdc,
  effectiveRateBps,
  cachedLotId,
  onDialChange,
}) => {
  const isLocked = status === 'WATCH' || status === 'BREACHED';
  const isRefused = isLocked || sizeMultiplierBps === 0 || spreadBps >= maxSpreadBps;
  const isReduced = !isRefused && sizeMultiplierBps < 10_000;

  const stateLabel = isRefused ? 'REFUSED' : isReduced ? 'REDUCED' : 'FULL SIZE';
  const allowedHbar = isRefused ? '0.00' : (sizeMultiplierBps / 10_000).toFixed(2);
  const failureOddsPct = (spreadBps / 100).toFixed(2);

  // Semi-circle gauge geometry: map spreadBps [0 .. 2500] onto angle [-180deg .. 0deg]
  const gaugeMaxBps = 2500;
  const clampedSpread = Math.min(gaugeMaxBps, Math.max(0, spreadBps));
  const spreadFrac = clampedSpread / gaugeMaxBps;
  const fullFrac = Math.min(1, fullSizeBelowBps / gaugeMaxBps);
  const maxFrac = Math.min(1, maxSpreadBps / gaugeMaxBps);

  const cx = 180;
  const cy = 162;
  const r = 128;

  const pt = (frac: number, radius = r) => {
    const theta = Math.PI * (1 - frac); // PI (left) -> 0 (right)
    return {
      x: cx + radius * Math.cos(theta),
      y: cy - radius * Math.sin(theta),
    };
  };

  const arcPath = (startFrac: number, endFrac: number) => {
    const s = pt(startFrac);
    const e = pt(endFrac);
    const largeArc = endFrac - startFrac > 0.5 ? 1 : 0;
    return `M ${s.x.toFixed(1)} ${s.y.toFixed(1)} A ${r} ${r} 0 ${largeArc} 1 ${e.x.toFixed(1)} ${e.y.toFixed(1)}`;
  };

  const needleTip = pt(spreadFrac, r - 14);
  const maxTickOuter = pt(maxFrac, r + 10);
  const maxTickInner = pt(maxFrac, r - 12);

  const accentColor = isRefused ? '#ef4444' : isReduced ? '#f59e0b' : '#10b981';
  const badgeClasses = isRefused
    ? 'bg-red-500/15 text-red-400 border-red-500/40'
    : isReduced
      ? 'bg-amber-500/15 text-amber-300 border-amber-500/40'
      : 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40';

  return (
    <div className="rounded-xl border border-slate-800/90 bg-[#0D1117] p-6 shadow-2xl">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800/80 pb-4">
        <div>
          <div className="flex items-center gap-2 text-xs uppercase tracking-[0.18em] text-slate-400">
            <span>Supplier Risk Dial</span>
            <span className="text-slate-600">·</span>
            <span className="font-mono-num text-slate-300">ERC-8004 #211 (Hedera 296)</span>
          </div>
          <h2 className="mt-1 font-mono-num text-xl font-semibold text-white">{ensName}</h2>
        </div>

        <div className="flex items-center gap-2.5">
          <span className="rounded-md border border-slate-700/80 bg-slate-900 px-2.5 py-1 font-mono-num text-xs text-slate-300">
            POOL: {status}
          </span>
          <span
            className={`rounded-md border px-3 py-1 font-mono-num text-xs font-bold tracking-wider ${badgeClasses}`}
          >
            {stateLabel}
          </span>
        </div>
      </div>

      <div className="mt-5 grid grid-cols-1 items-center gap-6 lg:grid-cols-12">
        {/* Left: SVG Risk Gauge */}
        <div className="flex flex-col items-center lg:col-span-7">
          <svg viewBox="0 0 360 198" className="w-full max-w-[380px] overflow-visible">
            {/* Base track */}
            <path
              d={arcPath(0, 1)}
              fill="none"
              stroke="#1e293b"
              strokeWidth="18"
              strokeLinecap="round"
            />
            {/* FULL SIZE zone */}
            <path
              d={arcPath(0, fullFrac)}
              fill="none"
              stroke="#10b981"
              strokeWidth="18"
              strokeOpacity="0.85"
            />
            {/* REDUCED zone */}
            <path
              d={arcPath(fullFrac, maxFrac)}
              fill="none"
              stroke="#f59e0b"
              strokeWidth="18"
              strokeOpacity="0.85"
            />
            {/* REFUSED zone */}
            <path
              d={arcPath(maxFrac, 1)}
              fill="none"
              stroke="#ef4444"
              strokeWidth="18"
              strokeOpacity="0.85"
            />

            {/* Cutoff tick for maxSpreadBps */}
            <line
              x1={maxTickInner.x}
              y1={maxTickInner.y}
              x2={maxTickOuter.x}
              y2={maxTickOuter.y}
              stroke="#f8fafc"
              strokeWidth="2.5"
            />

            {/* Needle */}
            <line
              x1={cx}
              y1={cy}
              x2={needleTip.x}
              y2={needleTip.y}
              stroke={accentColor}
              strokeWidth="3.5"
              strokeLinecap="round"
            />
            <circle cx={cx} cy={cy} r="7" fill={accentColor} stroke="#090b0e" strokeWidth="2.5" />

            {/* Scale labels */}
            <text x="34" y="184" className="fill-slate-500 font-mono-num text-[10px]">
              0%
            </text>
            <text x="158" y="22" className="fill-slate-400 font-mono-num text-[10px]">
              CUTOFF {(maxSpreadBps / 100).toFixed(1)}%
            </text>
            <text x="302" y="184" className="fill-slate-500 font-mono-num text-[10px]">
              25%+
            </text>

            {/* Center readout */}
            <text
              x={cx}
              y={cy - 44}
              textAnchor="middle"
              className="fill-slate-400 text-[10px] uppercase tracking-[0.2em]"
            >
              Market Failure Odds
            </text>
            <text
              x={cx}
              y={cy - 16}
              textAnchor="middle"
              className="fill-white font-mono-num text-[32px] font-bold"
            >
              {failureOddsPct}%
            </text>
          </svg>

          <div className="mt-1 flex items-center gap-4 text-xs text-slate-400">
            <span className="font-mono-num">
              Marginal spread: <strong className="text-slate-100">{spreadBps} bps</strong>
            </span>
            <span className="text-slate-700">|</span>
            <span className="font-mono-num">
              Effective (${coverUsdc}):{' '}
              <strong className="text-slate-100">{effectiveRateBps ?? spreadBps} bps</strong>
            </span>
          </div>
        </div>

        {/* Right: Allowed Trade Size + One-Dial Slider */}
        <div className="space-y-4 lg:col-span-5">
          <div className="rounded-lg border border-slate-800 bg-[#090B0E] p-4">
            <div className="text-[11px] uppercase tracking-[0.16em] text-slate-400">
              Buyer Allowed SaucerSwap Trade
            </div>
            <div className="mt-1.5 flex items-baseline justify-between">
              <div className="font-mono-num text-3xl font-bold text-white">
                {allowedHbar}{' '}
                <span className="text-base font-normal text-slate-400">HBAR</span>
              </div>
              <div
                className="font-mono-num text-sm font-semibold"
                style={{ color: accentColor }}
              >
                m(s) = {(sizeMultiplierBps / 100).toFixed(0)}%
              </div>
            </div>
            <p className="mt-2 text-xs leading-relaxed text-slate-400">
              {isRefused
                ? 'Trade blocked by SpreadGuardrailPolicy & hazard.fetch() — zero capital placed on SaucerSwap.'
                : isReduced
                  ? `Spread widened past ${fullSizeBelowBps} bps. Buyer LLM may trade less, never more than ${allowedHbar} HBAR.`
                  : `Spread calm (≤ ${fullSizeBelowBps} bps). Buyer takes full 1.0 HBAR advised trade under active $${coverUsdc} epoch cover.`}
            </p>
          </div>

          <div className="rounded-lg border border-slate-800 bg-[#090B0E] p-4">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium uppercase tracking-wider text-slate-300">
                Max Spread Cutoff Dial
              </span>
              <span className="font-mono-num font-bold text-white">
                {maxSpreadBps} bps ({(maxSpreadBps / 100).toFixed(1)}%)
              </span>
            </div>
            <input
              type="range"
              min={260}
              max={1500}
              step={25}
              value={maxSpreadBps}
              onChange={(e) => onDialChange(Number(e.target.value))}
              className="hazard-dial mt-3 w-full"
              aria-label="Max spread cutoff in basis points"
            />
            <div className="mt-2 flex justify-between font-mono-num text-[11px] text-slate-500">
              <span>Full ≤ {fullSizeBelowBps} bps</span>
              <span>Linear taper</span>
              <span>Refuse ≥ {maxSpreadBps} bps</span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2.5 text-xs">
            <div className="rounded-lg border border-slate-800/80 bg-[#090B0E] p-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">
                ${coverUsdc} Epoch Cover
              </div>
              <div className="mt-1 font-mono-num text-sm font-semibold text-white">
                ${quotedCostUsdc ?? '9.97'} hzUSD
              </div>
              <div className="text-[11px] text-slate-500">≈ $0.010 / call (1k calls)</div>
            </div>
            <div className="rounded-lg border border-slate-800/80 bg-[#090B0E] p-3">
              <div className="text-[10px] uppercase tracking-wider text-slate-500">
                Active Policy Lot
              </div>
              <div className="mt-1 font-mono-num text-sm font-semibold text-emerald-300">
                {cachedLotId ? `Lot #${cachedLotId} (Cached)` : 'Auto-Buy on Call 1'}
              </div>
              <div className="text-[11px] text-slate-500">Fixed $500 breach payout</div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
