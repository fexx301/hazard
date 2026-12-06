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

/** Odds of failure (the market price of cover) against how much cover has been sold. */
export const CurveChart: React.FC<CurveChartProps> = ({
  series,
  currentOIUsdc,
  qCapUsdc,
  currentSpreadBps,
  maxSpreadBps,
  fullSizeBelowBps,
}) => {
  const width = 720;
  const height = 300;
  const pad = { top: 16, right: 20, bottom: 44, left: 52 };
  const plotW = width - pad.left - pad.right;
  const plotH = height - pad.top - pad.bottom;
  const yMax = 3000; // 30% keeps the demo range (1.8% -> 3.75% -> 21%) readable

  const xOf = (q: number) => pad.left + (Math.min(qCapUsdc, Math.max(0, q)) / Math.max(1, qCapUsdc)) * plotW;
  const yRaw = (bps: number) => pad.top + plotH - Math.sqrt(Math.max(0, bps) / yMax) * plotH;
  const yOf = (bps: number) => yRaw(Math.min(yMax, bps));

  const band = (fromBps: number, toBps: number, fill: string) => (
    <rect x={pad.left} width={plotW} y={yOf(toBps)} height={yOf(fromBps) - yOf(toBps)} fill={fill} />
  );

  const yTicks = [...new Set([0, fullSizeBelowBps, maxSpreadBps, 1000, 2000, 3000])].sort((a, b) => a - b);
  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * qCapUsdc);
  const curX = xOf(currentOIUsdc);
  const curY = yOf(currentSpreadBps);

  return (
    <svg viewBox={`0 0 ${width} ${height}`} className="w-full" role="img"
      aria-label={`Pricing curve. Current odds ${(currentSpreadBps / 100).toFixed(2)}% with $${Math.round(currentOIUsdc)} of cover sold out of $${Math.round(qCapUsdc)}.`}>
      {band(0, fullSizeBelowBps, 'var(--color-clear-soft)')}
      {band(fullSizeBelowBps, maxSpreadBps, 'var(--color-watch-soft)')}
      {band(maxSpreadBps, yMax, 'var(--color-warning-soft)')}

      {yTicks.map((b) => (
        <g key={b}>
          <line x1={pad.left} x2={pad.left + plotW} y1={yOf(b)} y2={yOf(b)} stroke="var(--color-line)" strokeWidth="1" />
          <text x={pad.left - 10} y={yOf(b)} textAnchor="end" dominantBaseline="middle" fontSize="12" className="fill-stone">
            {b / 100}%
          </text>
        </g>
      ))}
      {xTicks.map((q) => (
        <text key={q} x={xOf(q)} y={height - pad.bottom + 20} textAnchor="middle" fontSize="12" className="fill-stone">
          ${Math.round(q).toLocaleString()}
        </text>
      ))}
      <text x={pad.left + plotW / 2} y={height - 6} textAnchor="middle" fontSize="12" className="fill-stone">
        Cover sold this week
      </text>

      <clipPath id="plot-area">
        <rect x={pad.left} y={pad.top} width={plotW} height={plotH} />
      </clipPath>
      {/* unclamped line, clipped: past 30% it leaves the top of the chart instead of looking flat */}
      <path d={series.map((p, i) => `${i === 0 ? 'M' : 'L'} ${xOf(p.openInterestUsdc).toFixed(1)} ${yRaw(p.marginalSpreadBps).toFixed(1)}`).join(' ')}
        fill="none" stroke="var(--color-ink)" strokeWidth="2.5" clipPath="url(#plot-area)" pathLength={1} className="arc-draw" style={{ animationDuration: '1400ms' }} />

      <line x1={curX} x2={curX} y1={curY} y2={pad.top + plotH} stroke="var(--color-ink)" strokeDasharray="3 4" />
      <circle cx={curX} cy={curY} r="7" fill="var(--color-sheet)" stroke="var(--color-ink)" strokeWidth="3" />
      <text x={Math.min(curX + 12, width - 150)} y={Math.min(curY + 22, pad.top + plotH - 6)} fontSize="13" fontWeight="600" className="fill-ink">
        Now: {(currentSpreadBps / 100).toFixed(2)}%
      </text>
    </svg>
  );
};
