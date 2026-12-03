export interface BuyerDecision {
  action: 'TRADE' | 'REFUSE';
  proposedHbar: string;
  thesis: string;
  model: string;
}

export interface HunterDecision {
  action: 'SHORT' | 'HOLD';
  shortUsdc: number;
  thesis: string;
  model: string;
}

async function callOpenAiJson<T>(systemPrompt: string, userPrompt: string): Promise<{ data: T; model: string } | null> {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey || process.env.NODE_ENV === 'test' || process.env.HAZARD_DISABLE_LLM === '1') {
    return null;
  }
  const model = process.env.HAZARD_LLM_MODEL ?? 'gpt-4o-mini';
  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model,
        temperature: 0.2,
        response_format: { type: 'json_object' },
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    const j: any = await res.json();
    const content = j?.choices?.[0]?.message?.content;
    if (!content) return null;
    return { data: JSON.parse(content) as T, model };
  } catch {
    return null;
  }
}

/**
 * Desk 1 (Trading Buyer) LLM decision: proposes a swap size (HBAR) and 1-line rationale.
 * Note: deterministic SpreadGuardrailPolicy + capSwapSizeHbar ALWAYS enforces
 * executedHbar = min(proposedHbar, advisedHbar * sizeMultiplierBps / 10_000).
 */
export async function decideBuyerTrade(input: {
  ensName: string;
  marginalSpreadBps: number;
  maxSpreadBps: number;
  fullSizeBelowBps: number;
  sizeMultiplierBps: number;
  advisedHbar: string;
  coverCached: boolean;
  oracleCommentary: string;
}): Promise<BuyerDecision> {
  const maxAllowedHbar = ((Number(input.advisedHbar) * input.sizeMultiplierBps) / 10_000).toFixed(2);
  const llm = await callOpenAiJson<{ action: 'TRADE' | 'REFUSE'; proposedHbar: string; thesis: string }>(
    'You are Desk 1 (Autonomous Trading Buyer) inside Hazard Protocol on Hedera. Output strict JSON: {"action":"TRADE"|"REFUSE","proposedHbar":"0.5","thesis":"concise 1-sentence trading rationale <= 140 chars"}. Never exceed advisedHbar * (sizeMultiplierBps / 10000). If sizeMultiplierBps == 0 or marginalSpreadBps >= maxSpreadBps, output action="REFUSE" and proposedHbar="0.0".',
    JSON.stringify({ ...input, maxAllowedHbar }),
  );

  if (llm?.data?.action && llm?.data?.thesis) {
    return {
      action: llm.data.action,
      proposedHbar: String(llm.data.proposedHbar ?? maxAllowedHbar),
      thesis: String(llm.data.thesis).slice(0, 180),
      model: llm.model,
    };
  }

  // Deterministic policy-aligned fallback
  if (input.sizeMultiplierBps <= 0 || input.marginalSpreadBps >= input.maxSpreadBps) {
    return {
      action: 'REFUSE',
      proposedHbar: '0.0',
      thesis: `Aborting swap: ${input.ensName} CDS spread ${input.marginalSpreadBps} bps breaches maxSpreadBps=${input.maxSpreadBps}.`,
      model: 'deterministic-policy',
    };
  }
  const scaled = Number(maxAllowedHbar);
  const formatted = scaled >= 1 ? '1.0' : Number(scaled.toFixed(2)).toString();
  return {
    action: 'TRADE',
    proposedHbar: formatted,
    thesis:
      input.sizeMultiplierBps < 10_000
        ? `Spread widened to ${input.marginalSpreadBps} bps; scaling SaucerSwap order to ${formatted} HBAR (${(input.sizeMultiplierBps / 100).toFixed(0)}% cap) under cached cover.`
        : `Spread calm at ${input.marginalSpreadBps} bps (<= ${input.fullSizeBelowBps} bps); executing full ${formatted} HBAR swap under active cover.`,
    model: 'deterministic-policy',
  };
}

/**
 * Desk 2 (Canary Hunter) LLM decision: evaluates latency/5xx/pool divergence warning signals
 * and decides whether to buy BREACH cover on Sepolia HazardHook to reprice risk.
 */
export async function decideHunterShort(input: {
  ensName: string;
  currentSpreadBps: number;
  warningSignal: string;
  latencyMs: number;
  poolDivergenceBps: number;
  targetShortUsdc: number;
}): Promise<HunterDecision> {
  const llm = await callOpenAiJson<{ action: 'SHORT' | 'HOLD'; shortUsdc: number; thesis: string }>(
    'You are Desk 2 (Canary Risk Hunter) inside Hazard Protocol. You monitor x402 service degradation (latency spikes, 5xx errors, SaucerSwap pool divergence) and buy BREACH cover on Uniswap v4 to push credit spreads higher BEFORE a formal breach occurs. Output strict JSON: {"action":"SHORT"|"HOLD","shortUsdc":416,"thesis":"concise 1-sentence short thesis <= 140 chars"}.',
    JSON.stringify(input),
  );

  if (llm?.data?.action && llm?.data?.thesis) {
    return {
      action: llm.data.action,
      shortUsdc: Number(llm.data.shortUsdc ?? input.targetShortUsdc),
      thesis: String(llm.data.thesis).slice(0, 180),
      model: llm.model,
    };
  }

  return {
    action: 'SHORT',
    shortUsdc: input.targetShortUsdc,
    thesis: `Warning ${input.warningSignal} (${input.latencyMs}ms, div=${input.poolDivergenceBps} bps): shorting $${input.targetShortUsdc} BREACH from ${input.currentSpreadBps} bps.`,
    model: 'deterministic-policy',
  };
}
