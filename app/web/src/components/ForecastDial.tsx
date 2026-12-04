import React, { useEffect, useState } from 'react';
import { useTween } from '../motion';

/** Odds on a square-root scale from 0% to 25%: the decision band (2.5%-5%) gets real width on the arc
 *  while a 21% spike still lands on-scale. The forecast figure is the gauge's own readout. */
const MAX_PCT = 25;
const t = (pct: number) => Math.sqrt(Math.min(MAX_PCT, Math.max(0, pct)) / MAX_PCT);

const CX = 232;
const CY = 222;
const R = 168;
const BAND = 20;
const OUTER = R + BAND / 2;
const INNER = R - BAND / 2;
const point = (frac: number, r = R) => {
  const a = Math.PI * (1 - frac);
  return [CX + r * Math.cos(a), CY - r * Math.sin(a)] as const;
};
const arc = (from: number, to: number, r = R) => {
  const [x1, y1] = point(from, r);
  const [x2, y2] = point(to, r);
  return `M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r} ${r} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`;
};

/** The dial's own vivid ramp: each band runs light to deep, so the arc reads as rising risk. Text keeps the muted tokens. */
export const RAMP = {
  clear: ['#3fd394', '#10a56c'],
  watch: ['#ffd84a', '#f7a400'],
  warning: ['#ff6b3d', '#dc1f1a'],
} as const;

interface ForecastDialProps {
  oddsPct: number;
  fullBelowPct: number;
  stopAtPct: number;
  breached: boolean;
  readoutTone: string;
}

export const ForecastDial: React.FC<ForecastDialProps> = ({ oddsPct, fullBelowPct, stopAtPct, breached, readoutTone }) => {
  // entrance: the pointer starts at 0% and sweeps to the odds once the arc has drawn in; the readout counts up
  const [mounted, setMounted] = useState(false);
  useEffect(() => {
    const id = setTimeout(() => setMounted(true), 250);
    return () => clearTimeout(id);
  }, []);
  const shown = useTween(breached ? 100 : oddsPct, { from: 0, duration: 1100 });
  const readout = breached ? '100%' : `${shown.toFixed(oddsPct >= 10 ? 1 : 2)}%`;
  const deg = mounted ? (breached ? 1 : t(oddsPct)) * 180 : 0; // the pointer is drawn at 0% (pointing left) and rotated
  const ticks = [0, 1, fullBelowPct, stopAtPct, 10, 25]
    .filter((v, i, a) => a.indexOf(v) === i)
    .sort((x, y) => x - y)
    // keep the rule's own limits; drop a scale label that sits too close to one of them on the arc
    .filter((v, _i, all) => v === fullBelowPct || v === stopAtPct || all.every((w) => w === v || (w !== fullBelowPct && w !== stopAtPct) || Math.abs(t(w) - t(v)) > 0.07));
  const labelled = (v: number) => v !== stopAtPct || Math.abs(t(stopAtPct) - t(fullBelowPct)) > 0.07;

  const f = t(fullBelowPct);
  const st = t(stopAtPct);
  const bands = [
    { id: 'clear', from: 0, to: f, delay: 0 },
    { id: 'watch', from: f, to: st, delay: 120 },
    { id: 'warning', from: st, to: 1, delay: 240 },
  ] as const;
  const live = breached || oddsPct >= stopAtPct ? 'warning' : oddsPct >= fullBelowPct ? 'watch' : 'clear';

  return (
    <figure className="w-full max-w-[540px]">
      <svg viewBox="0 0 464 244" className="w-full" role="img"
        aria-label={`${readout} odds of failure this week. Full size below ${fullBelowPct}%, trading stops at ${stopAtPct}%.`}>
        <defs>
          {bands.map((b) => {
            const [x1, y1] = point(b.from);
            const [x2, y2] = point(b.to);
            return (
              <linearGradient key={b.id} id={`dial-${b.id}`} gradientUnits="userSpaceOnUse" x1={x1} y1={y1} x2={x2} y2={y2}>
                <stop offset="0" stopColor={RAMP[b.id][0]} />
                <stop offset="1" stopColor={RAMP[b.id][1]} />
              </linearGradient>
            );
          })}
          <filter id="dial-glow" x="-20%" y="-20%" width="140%" height="140%">
            <feGaussianBlur stdDeviation="7" />
          </filter>
        </defs>

        {/* soft glow under the band the odds are in right now */}
        {bands.filter((b) => b.id === live).map((b) => (
          <path key={`glow-${b.id}`} d={arc(b.from, b.to)} stroke={RAMP[b.id][1]} strokeWidth={BAND + 8} fill="none" opacity="0.45" filter="url(#dial-glow)" className="dial-glow" />
        ))}
        {bands.map((b) => (
          <path key={b.id} d={arc(b.from, b.to)} pathLength={1} className="arc-draw" style={{ animationDelay: `${b.delay}ms` }}
            stroke={`url(#dial-${b.id})`} strokeWidth={BAND} fill="none" />
        ))}

        {/* tick gaps on the band, labels outside it so the pointer can never sit on top of them */}
        {ticks.map((v) => {
          const [x1, y1] = point(t(v), INNER);
          const [x2, y2] = point(t(v), OUTER);
          const [lx, ly] = point(t(v), OUTER + 16);
          return (
            <g key={v}>
              <line x1={x1} y1={y1} x2={x2} y2={y2} stroke="var(--color-fog)" strokeWidth="2.5" />
              {labelled(v) && <text x={lx} y={ly} textAnchor={v === 0 ? 'end' : v === 25 ? 'start' : 'middle'} dominantBaseline="middle" fontSize="13" className="fill-stone">
                {v === 25 ? '25%+' : `${v}%`}
              </text>}
            </g>
          );
        })}

        {/* pointer: a slim bar across the band and a notch on the inside pointing at it */}
        <g className="needle" style={{ transform: `rotate(${deg}deg)`, transformOrigin: `${CX}px ${CY}px` }}>
          <line x1={CX - OUTER - 3} y1={CY} x2={CX - INNER + 3} y2={CY} stroke="var(--color-ink)" strokeWidth="4" strokeLinecap="round" />
          <path d={`M ${CX - INNER + 6} ${CY} l 13 -7 l 0 14 z`} fill="var(--color-ink)" />
        </g>

        <text x={CX} y={CY - 8} textAnchor="middle" className={`font-display ${readoutTone}`} fontSize="96" fontWeight="700" letterSpacing="-2">
          {readout}
        </text>
      </svg>
      <figcaption className="mt-2 flex flex-wrap justify-center gap-x-6 gap-y-1 text-sm">
        <span className="inline-flex items-center gap-2"><i className="h-2.5 w-5 rounded-sm" style={{ background: `linear-gradient(90deg, ${RAMP.clear[0]}, ${RAMP.clear[1]})` }} />Full size below {fullBelowPct}%</span>
        <span className="inline-flex items-center gap-2"><i className="h-2.5 w-5 rounded-sm" style={{ background: `linear-gradient(90deg, ${RAMP.watch[0]}, ${RAMP.watch[1]})` }} />Reduced</span>
        <span className="inline-flex items-center gap-2"><i className="h-2.5 w-5 rounded-sm" style={{ background: `linear-gradient(90deg, ${RAMP.warning[0]}, ${RAMP.warning[1]})` }} />Refused from {stopAtPct}%</span>
      </figcaption>
    </figure>
  );
};
