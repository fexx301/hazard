/**
 * Exact closed-form bounded binary CDS curve (§1.2) and v2.4 spread-sized trade math.
 * All USD / share quantities are 6-decimal atomic BigInts (1 hzUSD = 1_000_000n).
 */

export const BPS_DENOM = 10_000n;
export const USD_SCALE = 1_000_000n;

export interface CurvePoolState {
  juniorBond: bigint;      // B (6-dec hzUSD)
  seniorLiquidity: bigint; // L (6-dec hzUSD)
  breachOI: bigint;        // current q0 (6-dec BREACH shares)
  baselineSpreadBps: number; // p0 in bps [10..9000]
}

export interface CurveQuote {
  cost: bigint;                // exact Cost(q0 -> q1) in 6-dec hzUSD
  marginalSpreadBps: number;   // spread_bps(q0)
  effectiveRateBps: number;    // floor((cost / shares) * 10_000)
  postTradeSpreadBps: number;  // spread_bps(q1)
  seniorPremium: bigint;       // 95% of cost
  juniorPremium: bigint;       // 5% of cost
  qCap: bigint;
}

export function computeQCap(juniorBond: bigint, seniorLiquidity: bigint): bigint {
  const totalCap = juniorBond + seniorLiquidity;
  const bondCap = (juniorBond * 145n) / 100n;
  return totalCap < bondCap ? totalCap : bondCap;
}

export function marginalSpreadBpsAt(
  breachOI: bigint,
  qCap: bigint,
  baselineSpreadBps: number,
): number {
  if (qCap <= 0n) return 10_000;
  const p0 = BigInt(baselineSpreadBps);
  const q = breachOI > qCap ? qCap : breachOI;
  const quad = ((BPS_DENOM - p0) * q * q) / (qCap * qCap);
  const spread = p0 + quad;
  return Number(spread > BPS_DENOM ? BPS_DENOM : spread);
}

/**
 * Exact integral of p(q) = p0 + (1 - p0) * (q / Q_cap)^2 from q0 to q1:
 *   Cost(q0 -> q1) = p0 * (q1 - q0) + ((1 - p0) / (3 * Q_cap^2)) * (q1^3 - q0^3)
 */
export function quoteBreachBuyLocal(pool: CurvePoolState, shares: bigint): CurveQuote {
  if (shares <= 0n) {
    throw new Error('shares must be > 0');
  }
  const qCap = computeQCap(pool.juniorBond, pool.seniorLiquidity);
  const q0 = pool.breachOI;
  const q1 = q0 + shares;
  if (q1 > qCap) {
    throw new Error(`COVER_CAP_EXCEEDED: q1=${q1} > qCap=${qCap}`);
  }

  const p0 = BigInt(pool.baselineSpreadBps);
  // Match HazardCurve.sol exact ceiling rounding so local quotes never diverge from on-chain cost
  const linearTerm = (p0 * shares + BPS_DENOM - 1n) / BPS_DENOM;
  const cubeDiff = q1 * q1 * q1 - q0 * q0 * q0;
  const denom = 3n * qCap * qCap * BPS_DENOM;
  const quadNum = (BPS_DENOM - p0) * cubeDiff;
  const quadTerm = (quadNum + denom - 1n) / denom;
  const cost = linearTerm + quadTerm;

  const marginalSpreadBps = marginalSpreadBpsAt(q0, qCap, pool.baselineSpreadBps);
  const postTradeSpreadBps = marginalSpreadBpsAt(q1, qCap, pool.baselineSpreadBps);
  const effectiveRateBps = Number((cost * BPS_DENOM) / shares);

  const seniorPremium = (cost * 9_500n) / BPS_DENOM;
  const juniorPremium = cost - seniorPremium;

  return {
    cost,
    marginalSpreadBps,
    effectiveRateBps,
    postTradeSpreadBps,
    seniorPremium,
    juniorPremium,
    qCap,
  };
}

/**
 * v2.4 Spread-sized trade multiplier:
 *   m(s) = clamp((maxSpreadBps - s) / (maxSpreadBps - fullSizeBelowBps), 0, 1)
 * Returned in bps [0..10_000].
 */
export function computeSpreadSizing(
  marginalSpreadBps: number,
  fullSizeBelowBps = 250,
  maxSpreadBps = 500,
): { marginalSpreadBps: number; sizeMultiplierBps: number } {
  if (maxSpreadBps <= fullSizeBelowBps) {
    return {
      marginalSpreadBps,
      sizeMultiplierBps: marginalSpreadBps <= maxSpreadBps ? 10_000 : 0,
    };
  }
  if (marginalSpreadBps <= fullSizeBelowBps) {
    return { marginalSpreadBps, sizeMultiplierBps: 10_000 };
  }
  if (marginalSpreadBps >= maxSpreadBps) {
    return { marginalSpreadBps, sizeMultiplierBps: 0 };
  }
  const num = maxSpreadBps - marginalSpreadBps;
  const den = maxSpreadBps - fullSizeBelowBps;
  const sizeMultiplierBps = Math.floor((num * 10_000) / den);
  return { marginalSpreadBps, sizeMultiplierBps };
}

/**
 * Deterministic code cap enforcing min(proposedHbar, advisedHbar * sizeMultiplierBps / 10_000).
 * Formats to up to 4 decimals cleanly (e.g. "0.5", "1.0", "0.0").
 */
export function capSwapSizeHbar(
  proposedHbar: string,
  advisedHbar: string,
  sizeMultiplierBps: number,
): string {
  const proposed = Number(proposedHbar);
  const advised = Number(advisedHbar);
  if (!Number.isFinite(proposed) || !Number.isFinite(advised) || sizeMultiplierBps <= 0) {
    return '0.0';
  }
  const maxAllowed = (advised * sizeMultiplierBps) / 10_000;
  const capped = Math.max(0, Math.min(proposed, maxAllowed));
  if (capped === 0) return '0.0';
  return Number(capped.toFixed(4)).toString().includes('.')
    ? Number(capped.toFixed(4)).toString()
    : `${capped.toFixed(1)}`;
}

export function formatUsdc6(atomic: bigint): string {
  const whole = atomic / USD_SCALE;
  const frac = (atomic % USD_SCALE).toString().padStart(6, '0').slice(0, 2);
  return `${whole}.${frac}`;
}
