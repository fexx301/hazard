import {
  AbstractPolicy,
  type PostParamsNormalizationParams,
  type PreToolExecutionParams,
} from '@hashgraph/hedera-agent-kit';

export interface SpreadGuardrailConfig {
  maxSpreadBps: number;
  maxSwapHbar: number;
}

/**
 * Hedera Agent Kit v4 blocking policy enforcing Hazard Protocol's deterministic guardrails:
 *  1. Refuses swaps if marginal spread >= maxSpreadBps or sizeMultiplierBps === 0 (SPREAD_EXCEEDS_MAX_BPS)
 *  2. Refuses swaps if pool status is WATCH or BREACHED (POOL_IN_WATCH_LOCK)
 *  3. Enforces v2.4 spread-sized trade cap: executedHbar <= advisedHbar * sizeMultiplierBps / 10_000
 *  4. Enforces hard per-trade HBAR ceiling (maxSwapHbar)
 *
 * Even if an LLM proposes an oversized or unguarded trade, this AbstractPolicy blocks it before signing.
 */
export class SpreadGuardrailPolicy extends AbstractPolicy {
  readonly name = 'Hazard Spread & Sizing Guardrail Policy';
  readonly description =
    'Blocks SaucerSwap execution when CDS spread breaches maxSpreadBps, pool is in WATCH/BREACHED lock, or executedHbar exceeds v2.4 linear spread cap.';
  readonly relevantTools = ['saucerswap_swap_tool'];

  private readonly config: SpreadGuardrailConfig;

  constructor(config: SpreadGuardrailConfig = { maxSpreadBps: 500, maxSwapHbar: 2.0 }) {
    super();
    this.config = config;
  }

  protected shouldBlockPreToolExecution(params: PreToolExecutionParams, method: string): boolean {
    if (method !== 'saucerswap_swap_tool') return false;
    const raw = (params.rawParams ?? {}) as Record<string, any>;

    const poolStatus = String(raw.poolStatus ?? 'INSURED');
    if (poolStatus === 'WATCH' || poolStatus === 'BREACHED') {
      throw new Error(`POOL_IN_WATCH_LOCK: swap blocked because pool status is ${poolStatus}`);
    }

    const spreadBps = Number(raw.marginalSpreadBps ?? 0);
    const maxAllowedSpread = Number(raw.maxSpreadBps ?? this.config.maxSpreadBps);
    const multiplierBps = Number(raw.sizeMultiplierBps ?? 10_000);

    if (spreadBps >= maxAllowedSpread || multiplierBps <= 0) {
      throw new Error(
        `SPREAD_EXCEEDS_MAX_BPS: marginalSpreadBps=${spreadBps} >= maxSpreadBps=${maxAllowedSpread} (m=${multiplierBps})`,
      );
    }

    return false;
  }

  protected shouldBlockPostParamsNormalization(
    params: PostParamsNormalizationParams,
    method: string,
  ): boolean {
    if (method !== 'saucerswap_swap_tool') return false;
    const norm = (params.normalisedParams ?? {}) as Record<string, any>;

    const executed = Number(norm.executedHbar ?? 0);
    const advised = Number(norm.advisedHbar ?? 1.0);
    const multiplierBps = Number(norm.sizeMultiplierBps ?? 10_000);

    if (!Number.isFinite(executed) || executed <= 0) {
      throw new Error('SPREAD_EXCEEDS_MAX_BPS: executedHbar must be > 0');
    }
    if (executed > this.config.maxSwapHbar + 1e-9) {
      throw new Error(
        `GUARDRAIL_MAX_SWAP_EXCEEDED: executedHbar=${executed} > maxSwapHbar=${this.config.maxSwapHbar}`,
      );
    }

    const allowedBySpread = (advised * multiplierBps) / 10_000;
    if (executed > allowedBySpread + 1e-6) {
      throw new Error(
        `GUARDRAIL_SPREAD_CAP_VIOLATION: executedHbar=${executed} > allowed=${allowedBySpread.toFixed(4)} (m=${multiplierBps} bps)`,
      );
    }

    return false;
  }
}
