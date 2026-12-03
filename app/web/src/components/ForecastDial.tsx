import React from 'react';

/** Odds on a square-root scale from 0% to 25%: the decision band (2.5%-5%) gets real width on the arc
 *  while a 21% spike still lands on-scale. The forecast figure is the gauge's own readout. */
const MAX_PCT = 25;
const t = (pct: number) => Math.sqrt(Math.min(MAX_PCT, Math.max(0, pct)) / MAX_PCT);

const CX = 200;
const CY = 196;
const R = 168;
const BAND = 20;
const point = (frac: number, r = R) => {
  const a = Math.PI * (1 - frac);
  return [CX + r * Math.cos(a), CY - r * Math.sin(a)] as const;
};
const arc = (from: number, to: number, r = R) => {
  const [x1, y1] = point(from, r);
  const [x2, y2] = point(to, r);
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
};

interface ForecastDialProps {
  oddsPct: number;
  fullBelowPct: number;
  stopAtPct: number;
  breached: boolean;
  readout: string;
  readoutTone: string;
}

export const ForecastDial: React.FC<ForecastDialProps> = ({ oddsPct, fullBelowPct, stopAtPct, breached, readout, readoutTone }) => {
  const at = breached ? 1 : t(oddsPct);
  const deg = at * 180; // rotation of the pointer group, which is drawn at 0% (pointing left)
  const ticks = [0, 1, fullBelowPct, stopAtPct, 10, 25].filter((v, i, a) => a.indexOf(v) === i);

  return (
    <figure className="w-full max-w-[560px]">
      <svg viewBox="0 0 400 214" className="w-full" role="img"
        aria-label={`${readout} odds of failure this week. Full size below ${fullBelowPct}%, trading stops at ${stopAtPct}%.`}>
        <path d={arc(0, t(fullBelowPct))} stroke="var(--color-clear)" strokeWidth={BAND} fill="none" />
        <path d={arc(t(fullBelowPct), t(stopAtPct))} stroke="var(--color-watch)" strokeWidth={BAND} fill="none" />
        <path d={arc(t(stopAtPct), 1)} stroke="var(--color-warning)" strokeWidth={BAND} fill="none" />

        {ticks.map((v) => {
          const [x1, y1] = point(t(v), R - BAND / 2);
          const [x2, y2] = point(t(v), R + BAND / 2);
          const [lx, ly] = point(t(v), R - BAND / 2 - 14);
          return (
            <g key={v}>
              <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--color-fog)" strokeWidth="2.5" />
              <text x={lx} y={ly} textAnchor={v === 0 ? 'start' : v === 25 ? 'end' : 'middle'} dominantBaseline="middle" fontSize="12" className="fill-stone">
                {v === 25 ? '25%+' : `${v}%`}
              </text>
            </g>
          );
        })}

        {/* pointer: a bar across the band plus an outside notch, rotated about the centre */}
        <g className="needle" style={{ transform: `rotate(${deg}deg)`, transformOrigin: `${CX}px ${CY}px` }}>
          <line x1={CX - R - BAND / 2 - 4} y1={CY} x2={CX - R + BAND / 2 + 4} y2={CY} stroke="var(--color-ink)" strokeWidth="5" strokeLinecap="round" />
          <path d={`M ${CX - R - BAND / 2 - 6} ${CY} l -12 -8 l 0 16 z`} fill="var(--color-ink)" />
        </g>

        <text x={CX} y={CY - 6} textAnchor="middle" className={`font-display ${readoutTone}`} fontSize="96" fontWeight="700" letterSpacing="-2">
          {readout}
        </text>
      </svg>
      <figcaption className="mt-3 flex flex-wrap justify-center gap-x-6 gap-y-1 text-sm">
        <span className="inline-flex items-center gap-2"><i className="h-2.5 w-5 rounded-sm bg-clear" />Full size below {fullBelowPct}%</span>
        <span className="inline-flex items-center gap-2"><i className="h-2.5 w-5 rounded-sm bg-watch" />Reduced</span>
        <span className="inline-flex items-center gap-2"><i className="h-2.5 w-5 rounded-sm bg-warning" />Refused from {stopAtPct}%</span>
      </figcaption>
    </figure>
  );
};
