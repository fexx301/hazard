import fs from 'node:fs';
import path from 'node:path';
import { SHARED_DIR, loadDeskWallets } from '@hazard/core';
import { captureZkTlsQuoteProof, executeHederaX402Fetch } from '@hazard/hedera';

async function main() {
  const oracleUrl = process.env.ORACLE_HTTPS_URL;
  if (!oracleUrl || !oracleUrl.startsWith('https://')) {
    throw new Error('Set ORACLE_HTTPS_URL=https://<host>/oracle/v1/quote?pair=HBAR-SAUCE');
  }

  const wallets = loadDeskWallets();
  const buyer = wallets.BUYER_LP;

  console.log(`[capture-zktls] Running 1 live Blocky402 x402 + Reclaim zkFetch (useTee: false) against ${oracleUrl}...`);

  let capturedProof: Awaited<ReturnType<typeof captureZkTlsQuoteProof>> | null = null;

  const res = await executeHederaX402Fetch({
    url: oracleUrl,
    payerAccountId: buyer.hederaAccountId,
    payerHexPrivateKey: buyer.privateKey,
    onChallenge: (req) => {
      console.log(
        `[capture-zktls] 402 challenge: asset=${req.asset} amount=${req.amount} payTo=${req.payTo}`,
      );
    },
    paidTransport: async (targetUrl, publicHeaders, secretPaymentHeaders) => {
      const zk = await captureZkTlsQuoteProof({
        url: targetUrl,
        method: 'GET',
        publicHeaders,
        secretHeaders: secretPaymentHeaders,
        responseMatches: [
          { type: 'regex', value: '"schema":"(?<schema>[^"]+)"' },
          { type: 'regex', value: '"quoteTs":(?<quoteTs>\\d+)' },
        ],
      });
      capturedProof = zk;
      return {
        status: 200,
        rawText: JSON.stringify(zk.extractedParameters),
        zkProof: zk,
      };
    },
  });

  if (!capturedProof) {
    throw new Error(`Did not capture zkFetch proof (HTTP status=${res.status})`);
  }
  const zk = capturedProof as Awaited<ReturnType<typeof captureZkTlsQuoteProof>>;

  const artifact = {
    capturedAt: new Date().toISOString(),
    oracleUrl,
    verifiedOffchain: zk.verifiedOffchain,
    elapsedMs: zk.elapsedMs,
    witnessAddresses: zk.witnessAddresses,
    extractedParameters: zk.extractedParameters,
    proofDigest: zk.proofDigest,
    budgetUsed: zk.budgetUsed,
    budgetLimit: zk.budgetLimit,
    onchainProof: zk.onchainProof,
  };

  const outPath = path.join(SHARED_DIR, 'sample-zktls-proof.json');
  fs.writeFileSync(outPath, `${JSON.stringify(artifact, null, 2)}\n`, 'utf8');
  console.log(`[capture-zktls] SUCCESS! verifiedOffchain=${zk.verifiedOffchain} elapsedMs=${zk.elapsedMs}`);
  console.log(`[capture-zktls] witnesses=${JSON.stringify(zk.witnessAddresses)}`);
  console.log(`[capture-zktls] extractedParameters=${JSON.stringify(zk.extractedParameters)}`);
  console.log(`[capture-zktls] Saved transformForOnchain JSON to ${outPath}`);
  process.exit(0);
}

main().catch((err) => {
  console.error('[capture-zktls] FAILED:', err);
  process.exit(1);
});
