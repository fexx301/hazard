import { loadDeskWallets, type OracleQuoteResponse } from '@hazard/core';
import { executeHederaX402Fetch } from '@hazard/hedera';
import { createOracleServer } from './app.js';

async function main() {
  const wallets = loadDeskWallets();
  const buyer = wallets.BUYER_LP;
  const oracle = await createOracleServer({ port: 0 });

  try {
    const url = `${oracle.baseUrl}/v1/quote?pair=HBAR-SAUCE`;
    console.log(`[smoke-x402] Calling ${url} with W2 (${buyer.hederaAccountId}) -> W1 (${oracle.getState().payTo})...`);

    const res = await executeHederaX402Fetch<OracleQuoteResponse>({
      url,
      payerAccountId: buyer.hederaAccountId,
      payerHexPrivateKey: buyer.privateKey,
      onChallenge: (req) => {
        console.log(
          `[smoke-x402] Received 402 challenge: network=${req.network} asset=${req.asset} amount=${req.amount} payTo=${req.payTo}`,
        );
      },
    });

    console.log(`[smoke-x402] HTTP status=${res.status}, txId=${res.txId}, payer=${res.payer}`);
    console.log('[smoke-x402] Quote body:', JSON.stringify(res.body, null, 2));
    if (res.status !== 200 || !res.txId) {
      throw new Error(`Expected 200 OK with settled txId, got status=${res.status}, txId=${res.txId}`);
    }
    console.log(`[smoke-x402] HashScan: https://hashscan.io/testnet/transaction/${res.txId}`);
    console.log('[smoke-x402] SUCCESS — live Blocky402 Circle USDC 0.0.429274 x402 payment verified!');
  } finally {
    await oracle.close();
  }
}

main().catch((err) => {
  console.error('[smoke-x402] FAILED:', err);
  process.exit(1);
});
