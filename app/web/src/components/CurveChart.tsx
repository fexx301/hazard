import React from 'react';
import type { CurvePoint } from '../types';

interface CurveChartProps {
  series: CurvePoint[];
  currentOIUsdc: number;
  qCapUsdc: number;
  currentSpreadBps: number;
  maxSpreadBps: number;
  fullSizeBelowBps: number;
}

export const CurveChart: React.FC<CurveChartProps> = ({
  series,
  currentOIUsdc,
  qCapUsdc,
  currentSpreadBps,
  maxSpreadBps,
  fullSizeBelowBps,
}) => {
  const width = 680;
  const height = 270;
  const pad = { top: 20, right: 24, bottom: 38, left: 56 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;

  const xOf = (q: number) => pad.left + (Math.min(qCapUsdc, Math.max(0, q)) / Math.max(1, qCapUsdc)) * plotW;
  // Cap Y-axis at 3,000 bps (30%) for crisp visibility of 180 -> 375 -> 2,100 bps demo range
  const yMax = 3000;
  const yOf = (bps: number) =>
    pad.top + plotH - (Math.min(yMax, Math.max(0, bps)) / yMax) * plotH;

  const pathD = series
    .map((p, idx) => `${idx === 0 ? 'M' : 'L'} ${xOf(p.openInterestUsdc).toFixed(1)} ${yOf(p.marginalSpreadBps).toFixed(1)}`)
    .join(' ');

  const areaD = `${pathD} L ${xOf(qCapUsdc).toFixed(1)} ${yOf(0).toFixed(1)} L ${xOf(0).toFixed(1)} ${yOf(0).toFixed(1)} Z`;

  const curX = xOf(currentOIUsdc);
  const curY = yOf(currentSpreadBps);

  return (
    <div className="rounded-xl border border-slate-800/90 bg-[#0D1117] p-5">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-semibold uppercase tracking-wider text-slate-200">
            Uniswap v4 Bounded Cubic CDS Pricing Curve
          </h3>
          <p className="mt-0.5 font-mono-num text-xs text-slate-400">
            p(q) = p₀ + (1 − p₀)(q / Q_cap)² · Cost(q₀→q₁) integrated exactly in HazardHook.beforeSwap
          </p>
        </div>
        <div className="flex items-center gap-3 font-mono-num text-xs">
          <span className="text-emerald-400">● Full ≤ {fullSizeBelowBps} bps</span>
          <span className="text-red-400">--- Cutoff {maxSpreadBps} bps</span>
        </div>
      </div>

      <svg viewBox={`0 0 ${width} ${height}`} className="w-full overflow-visible">
        <defs>
          <linearGradient id="curveFill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#10b981" stopOpacity="0.24" />
            <stop offset="100%" stopColor="#10b981" stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {/* Horizontal grid lines */}
        {[0, 500, 1000, 1500, 2000, 2500, 3000].map((bps) => (
          <g key={bps}>
            <line
              x1={pad.left}
              y1={yOf(bps)}
              x2={width - pad.right}
              y2={yOf(bps)}
              stroke="#1e293b"
              strokeWidth="1"
            />
            <text
              x={pad.left - 8}
              y={yOf(bps) + 4}
              textAnchor="end"
              className="fill-slate-500 font-mono-num text-[10px]"
            >
              {bps}
            </text>
          </g>
        ))}

        {/* Full-size threshold line */}
        <line
          x1={pad.left}
          y1={yOf(fullSizeBelowBps)}
          x2={width - pad.right}
          y2={yOf(fullSizeBelowBps)}
          stroke="#10b981"
          strokeWidth="1.25"
          strokeDasharray="4 4"
          strokeOpacity="0.7"
        />

        {/* Max-spread refusal threshold line */}
        <line
          x1={pad.left}
          y1={yOf(maxSpreadBps)}
          x2={width - pad.right}
          y2={yOf(maxSpreadBps)}
          stroke="#ef4444"
          strokeWidth="1.5"
          strokeDasharray="6 4"
        />

        {/* Area & Curve */}
        <path d={areaD} fill="url(#curveFill)" />
        <path d={pathD} fill="none" stroke="#34d399" strokeWidth="2.5" />

        {/* Live Open Interest marker */}
        <line
          x1={curX}
          y1={pad.top}
          x2={curX}
          y2={pad.top + plotH}
          stroke="#f8fafc"
          strokeWidth="1"
          strokeDasharray="3 3"
          strokeOpacity="0.5"
        />
        <circle
          cx={curX}
          cy={curY}
          r="6"
          fill={currentSpreadBps >= maxSpreadBps ? '#ef4444' : currentSpreadBps > fullSizeBelowBps ? '#f59e0b' : '#10b981'}
          stroke="#090b0e"
          strokeWidth="2.5"
        />
        <text
          x={Math.min(width - 140, Math.max(pad.left + 8, curX + 10))}
          y={Math.max(pad.top + 14, curY - 10)}
          className="fill-white font-mono-num text-[11px] font-semibold"
        >
          OI ${currentOIUsdc.toLocaleString()} · {currentSpreadBps} bps
        </text>

        {/* X axis ticks */}
        {[0, 1500, 3000, 4500, 6500].map((q) => (
          <text
            key={q}
            x={xOf(q)}
            y={height - 10}
            textAnchor="middle"
            className="fill-slate-500 font-mono-num text-[10px]"
          >
            ${q.toLocaleString()}
          </text>
        ))}

        {/* Axis labels */}
        <text
          x={pad.left + plotW / 2}
          y={height - 0}
          textAnchor="middle"
          className="fill-slate-400 text-[10px] uppercase tracking-wider"
        >
          Open Interest q (BREACH Cover, hzUSD) · Q_cap = ${qCapUsdc.toLocaleString()}
        </text>
      </svg>
    </div>
  );
};
