import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let lastLlmError: string | null = null;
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

/** Key file written by the user (never by code): ~/.config/hazard/llm.env with OPENROUTER_API_KEY=... */
function readLlmEnv(name: string): string | undefined {
  try {
    const file = process.env.HAZARD_LLM_ENV ?? path.join(os.homedir(), '.config/hazard/llm.env');
    const line = fs.readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith(`${name}=`));
    return line?.slice(name.length + 1).trim() || undefined;
  } catch {
    return undefined;
  }
}

/** OpenRouter (preferred) or OpenAI; both speak the same chat-completions format. */
function llmProvider(): { url: string; key: string; model: string; extraHeaders: Record<string, string> } | null {
  const openrouter = process.env.OPENROUTER_API_KEY ?? readLlmEnv('OPENROUTER_API_KEY');
  if (openrouter) {
    return {
      url: 'https://openrouter.ai/api/v1/chat/completions',
      key: openrouter,
      model: process.env.HAZARD_LLM_MODEL ?? 'anthropic/claude-haiku-5.5',
      extraHeaders: { 'x-title': 'Hazard' },
    };
  }
  const openai = process.env.OPENAI_API_KEY ?? readLlmEnv('OPENAI_API_KEY');
  if (openai) {
    return { url: 'https://api.openai.com/v1/chat/completions', key: openai, model: process.env.HAZARD_LLM_MODEL ?? 'gpt-4o-mini', extraHeaders: {} };
  }
  return null;
}

async function callOpenAiJson<T>(systemPrompt: string, userPrompt: string): Promise<{ data: T; model: string } | null> {
  const provider = llmProvider();
  if (!provider || process.env.NODE_ENV === 'test' || process.env.HAZARD_DISABLE_LLM === '1') {
    lastLlmError = provider ? 'disabled by environment' : 'No AI key: put OPENROUTER_API_KEY in ~/.config/hazard/llm.env';
    return null;
  }
  const { url, key: apiKey, model, extraHeaders } = provider;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${apiKey}`,
        ...extraHeaders,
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
    if (!res.ok) {
      // never silent: a failed AI call falls back to fixed rules, so say why (OpenAI's message only, never the key)
      const body: any = await res.json().catch(() => ({}));
      lastLlmError = `${new URL(url).host} ${res.status}: ${body?.error?.code ?? ''} ${body?.error?.message ?? res.statusText}`.trim();
      console.warn(`[hazard-llm] ${lastLlmError} -> falling back to deterministic policy`);
      return null;
    }
    const j: any = await res.json();
    const content = j?.choices?.[0]?.message?.content;
    if (!content) {
      lastLlmError = 'OpenAI returned no content';
      console.warn('[hazard-llm] empty completion -> falling back to deterministic policy');
      return null;
    }
    lastLlmError = null;
    return { data: JSON.parse(content) as T, model };
  } catch (err: any) {
    lastLlmError = `OpenAI call failed: ${err?.name ?? ''} ${err?.message ?? err}`.trim();
    console.warn(`[hazard-llm] ${lastLlmError} -> falling back to deterministic policy`);
    return null;
  }
}


/** One tiny call to confirm the AI is actually reachable (used by /api/llm-check). Never returns the key. */
export async function checkLlm(): Promise<{ ok: boolean; provider: string | null; model: string | null; error: string | null }> {
  const p = llmProvider();
  const out = await callOpenAiJson<{ ok: boolean }>('Reply with JSON {"ok": true}.', 'ping');
  return { ok: Boolean(out?.data?.ok), provider: p ? new URL(p.url).host : null, model: out?.model ?? p?.model ?? null, error: out ? null : lastLlmError };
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
    'You are Desk 2 (Canary Risk Hunter) inside Hazard Protocol. You monitor x402 service degradation (latency spikes, 5xx errors, SaucerSwap pool divergence) and, when the signals suggest the supplier may fail this week, buy BREACH cover on Uniswap v4 as a forecast: your bet pays only if a failure is later proven cryptographically, so it is a priced opinion, not manipulation, and it warns other agents early. Output strict JSON: {"action":"SHORT"|"HOLD","shortUsdc":416,"thesis":"concise 1-sentence short thesis <= 140 chars"}.',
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

export interface HunterSellBackDecision {
  action: 'SELL_BACK' | 'HOLD';
  percent: number;
  thesis: string;
  model: string;
}

/** v2: the hunter reviews the cover it holds. If the warning that made it buy has cleared (the supplier serves fresh
 *  data again), selling cover back recovers part of the premium and lowers the odds for everyone; the model decides. */
export async function decideHunterSellBack(input: {
  ensName: string;
  currentSpreadBps: number;
  heldUsdc: number;
  supplierServingFreshData: boolean;
  quotedRefundUsdc: number;
}): Promise<HunterSellBackDecision> {
  const llm = await callOpenAiJson<{ action: 'SELL_BACK' | 'HOLD'; percent: number; thesis: string }>(
    'You are Desk 2 (Canary Risk Hunter) inside Hazard Protocol. You hold BREACH cover on a data supplier, bought as a forecast that it would fail this week. Cover can now be sold back to the pool for a refund on the curve, which also lowers the market odds. Decide whether the evidence still supports your forecast: if the supplier is serving fresh data again, the warning has cleared and selling back (some or all) is rational; if not, hold. Output strict JSON: {"action":"SELL_BACK"|"HOLD","percent":50,"thesis":"concise 1-sentence reason <= 140 chars"}.',
    JSON.stringify(input),
  );
  if (llm?.data?.action && llm?.data?.thesis) {
    return {
      action: llm.data.action,
      percent: Math.min(100, Math.max(10, Number(llm.data.percent ?? 50))),
      thesis: String(llm.data.thesis).slice(0, 180),
      model: llm.model,
    };
  }
  return input.supplierServingFreshData
    ? { action: 'SELL_BACK', percent: 50, thesis: 'Warning cleared: the supplier serves fresh data again, so half the cover is sold back.', model: 'deterministic-policy' }
    : { action: 'HOLD', percent: 0, thesis: 'The supplier is still serving stale data: keeping the cover.', model: 'deterministic-policy' };
}
