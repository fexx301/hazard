import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { computeSpreadSizing, formatUsdc6 } from '@hazard/core';
import {
  createHazardClient,
  quoteSepoliaBreachBuy,
  readSepoliaMarketSnapshot,
} from '@hazard/sdk';

/** readOnly: only hazard_get_risk_quote (the hosted endpoint), so a public server can never spend anyone's funds. */
export function createHazardMcpServer(opts: { readOnly?: boolean } = {}) {
  const server = new McpServer({
    name: 'hazard-protocol',
    version: '0.1.0',
  });

  // Paid calls use your own Hedera testnet account when these are set (falls back to ~/.config/hazard/desks.env).
  if (!opts.readOnly) {
  const client = createHazardClient({
    buyerAccountId: process.env.HAZARD_BUYER_ACCOUNT_ID,
    buyerPrivateKey: process.env.HAZARD_BUYER_PRIVATE_KEY,
  });

  server.tool(
    'hazard_paid_fetch',
    'Execute an insured x402 paid API fetch gated by Hazard Protocol live Uniswap v4 CDS spread, ENSv2 risk record, v2.4 spread-scaled sizing, Circle USDC 0.0.429274 Blocky402 payment, Reclaim zkFetch proof, and Hedera HCS audit trail.',
    {
      url: z.string().url().describe('Target x402 endpoint URL (e.g. price-oracle /v1/quote)'),
      ensName: z
        .string()
        .min(1)
        .describe('ENSv2 agent name (e.g. price-oracle.hazard.eth)'),
      maxSpreadBps: z
        .number()
        .int()
        .min(10)
        .max(10_000)
        .default(500)
        .describe('Refuse SPREAD_EXCEEDS_MAX_BPS above this threshold'),
      fullSizeBelowBps: z
        .number()
        .int()
        .min(0)
        .max(10_000)
        .default(250)
        .describe('v2.4 full-size threshold; linear scale m(s) down to 0 at maxSpreadBps'),
      coverUsdc: z
        .number()
        .positive()
        .default(500)
        .describe('Epoch BREACH cover notional in hzUSD (reuses cached lot if already covered)'),
      maxStalenessSec: z
        .number()
        .int()
        .positive()
        .default(60)
        .describe('Maximum acceptable quote age in seconds before STALE_DATA_200 breach'),
      requireZkTls: z
        .boolean()
        .default(true)
        .describe('Capture Reclaim zkFetch proof on HTTPS 200 OK'),
      autoFileBreach: z
        .boolean()
        .default(true)
        .describe('Anchor detected breaches to HCS and submit verified proofs on Hedera'),
    },
    async (args) => {
      const result = await client.fetch(args.url, {
        ensName: args.ensName,
        maxSpreadBps: args.maxSpreadBps,
        fullSizeBelowBps: args.fullSizeBelowBps,
        coverUsdc: args.coverUsdc,
        maxStalenessSec: args.maxStalenessSec,
        requireZkTls: args.requireZkTls,
        autoFileBreach: args.autoFileBreach,
      });

      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(result, null, 2),
          },
        ],
      };
    },
  );

  }

  server.tool(
    'hazard_get_risk_quote',
    'Read live Sepolia Uniswap v4 HazardHook CDS spread, open interest, available cover, and v2.4 sizeMultiplierBps without spending funds.',
    {
      ensName: z.string().min(1).describe('ENSv2 agent name or agentId'),
      coverUsdc: z.number().positive().default(500),
      fullSizeBelowBps: z.number().int().default(250),
      maxSpreadBps: z.number().int().default(500),
    },
    async (args) => {
      const snap = await readSepoliaMarketSnapshot(args.ensName);
      if (!snap) {
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ found: false, ensName: args.ensName }, null, 2),
            },
          ],
        };
      }
      const quote = await quoteSepoliaBreachBuy(args.ensName, args.coverUsdc).catch(() => null);
      const sizing = computeSpreadSizing(
        snap.currentSpreadBps,
        args.fullSizeBelowBps,
        args.maxSpreadBps,
      );
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                found: true,
                ensName: args.ensName,
                agentId: snap.agentId,
                epochId: snap.epochId,
                status: snap.status,
                currentSpreadBps: snap.currentSpreadBps,
                juniorBondHzUsd: formatUsdc6(snap.juniorBondAtomic),
                seniorLiquidityHzUsd: formatUsdc6(snap.seniorLiquidityAtomic),
                breachOIHZUsd: formatUsdc6(snap.breachOIAtomic),
                availableCoverHzUsd: formatUsdc6(snap.availableCoverAtomic),
                sizing,
                quote: quote
                  ? {
                      costHzUsd: formatUsdc6(quote.costAtomic),
                      marginalSpreadBps: quote.marginalSpreadBps,
                      effectiveRateBps: quote.effectiveRateBps,
                      postTradeSpreadBps: quote.postTradeSpreadBps,
                    }
                  : null,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  return server;
}

export async function startHazardMcpStdio() {
  // without a Hedera buyer key, serve only the free quote tool (no paid calls, nothing to sign)
  const server = createHazardMcpServer({ readOnly: !process.env.HAZARD_BUYER_PRIVATE_KEY });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

// Run stdio transport when invoked directly as CLI
if (process.argv[1] && process.argv[1].endsWith('server.ts')) {
  startHazardMcpStdio().catch((err) => {
    console.error('[hazard-mcp] fatal:', err);
    process.exit(1);
  });
}
