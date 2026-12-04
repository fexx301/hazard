import React from 'react';
import { RAMP } from './ForecastDial';

interface SizeRampProps {
  oddsPct: number;
  fullBelowPct: number;
  stopAtPct: number;
  dotClass: keyof typeof RAMP;
}

/** The trading rule drawn as a line: full size, then a straight ramp down to nothing. The dot is now. */
export const SizeRamp: React.FC<SizeRampProps> = ({ oddsPct, fullBelowPct, stopAtPct, dotClass }) => {
  const W = 760;
  const H = 170;
  const pad = { l: 44, r: 16, t: 14, b: 30 };
  const xMax = Math.max(stopAtPct * 1.6, 8);
  const x = (p: number) => pad.l + (Math.min(p, xMax) / xMax) * (W - pad.l - pad.r);
  const y = (size: number) => pad.t + (1 - size) * (H - pad.t - pad.b);
  const sizeAt = (p: number) => (p <= fullBelowPct ? 1 : p >= stopAtPct ? 0 : (stopAtPct - p) / (stopAtPct - fullBelowPct));
  const offScale = oddsPct > xMax;
  const dotX = offScale ? x(xMax) : x(oddsPct);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="w-full" role="img"
      aria-label={`Trade size against odds: full size up to ${fullBelowPct}%, none from ${stopAtPct}%. Now ${oddsPct.toFixed(2)}%, trading ${Math.round(sizeAt(oddsPct) * 100)}%.`}>
      <line x1={pad.l} x2={W - pad.r} y1={y(0)} y2={y(0)} stroke="var(--color-line)" />
      <line x1={pad.l} x2={W - pad.r} y1={y(1)} y2={y(1)} stroke="var(--color-line)" strokeDasharray="2 4" />
      <text x={pad.l - 8} y={y(1)} textAnchor="end" dominantBaseline="middle" fontSize="12" className="fill-stone">100%</text>
      <text x={pad.l - 8} y={y(0)} textAnchor="end" dominantBaseline="middle" fontSize="12" className="fill-stone">0</text>
      {[fullBelowPct, stopAtPct].map((p) => (
        <text key={p} x={x(p)} y={H - 8} textAnchor="middle" fontSize="12" className="fill-stone">{p}%</text>
      ))}
      <text x={W - pad.r} y={H - 8} textAnchor="end" fontSize="12" className="fill-stone">odds →</text>

      <polyline
        points={`${x(0)},${y(1)} ${x(fullBelowPct)},${y(1)} ${x(stopAtPct)},${y(0)} ${x(xMax)},${y(0)}`}
        fill="none" stroke="var(--color-ink)" strokeWidth="2.5" strokeLinejoin="round"
      />
      <circle className="glide" cx={0} cy={0} r="8" fill="currentColor" stroke="var(--color-sheet)" strokeWidth="3"
        style={{ color: RAMP[dotClass][1], transition: 'color 400ms ease, transform 700ms cubic-bezier(0.22, 1, 0.36, 1)', transform: `translate(${dotX}px, ${y(sizeAt(oddsPct))}px)` }} />
      {offScale && <text x={dotX - 12} y={y(0) - 14} textAnchor="end" fontSize="12" className="fill-warning">{oddsPct.toFixed(1)}% →</text>}
    </svg>
  );
};
