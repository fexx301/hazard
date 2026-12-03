import { ethers } from 'ethers';
import { loadDeskWallets, loadInterfaces } from '@hazard/core';

async function main() {
  const wallets = loadDeskWallets();
  const interfaces = loadInterfaces();
  const rpcUrl: string = interfaces.networks.hederaTestnet.rpcUrl;
  const mirrorUrl: string = interfaces.networks.hederaTestnet.mirrorNodeUrl;
  const provider = new ethers.JsonRpcProvider(rpcUrl);

  for (const role of ['OPERATOR', 'BUYER_LP', 'HUNTER', 'MARKET_MOVER'] as const) {
    const w = wallets[role];
    const infoRes = await fetch(`${mirrorUrl}/api/v1/accounts/${w.hederaAccountId}`);
    const info: any = await infoRes.json();
    if (info?.key?._type) {
      console.log(`[finalize-desks] ${role} (${w.hederaAccountId}) already finalized: ${info.key._type}`);
      continue;
    }
    console.log(`[finalize-desks] Finalizing hollow account ${role} (${w.hederaAccountId} / ${w.evmAddress})...`);
    const signer = new ethers.Wallet(w.privateKey, provider);
    const tx = await signer.sendTransaction({
      to: signer.address,
      value: 0n,
      gasLimit: 25_000n,
    });
    const receipt = await tx.wait();
    console.log(`[finalize-desks] ${role} finalized in tx=${receipt?.hash} status=${receipt?.status}`);
  }

  // Brief wait for Mirror Node ingestion, then confirm all 4 keys
  await new Promise((r) => setTimeout(r, 4000));
  for (const role of ['OPERATOR', 'BUYER_LP', 'HUNTER', 'MARKET_MOVER'] as const) {
    const w = wallets[role];
    const info: any = await (await fetch(`${mirrorUrl}/api/v1/accounts/${w.hederaAccountId}`)).json();
    console.log(
      `[finalize-desks] VERIFY ${role} (${w.hederaAccountId}): key=${info?.key?._type ?? 'NULL'} hbar=${((info?.balance?.balance ?? 0) / 1e8).toFixed(4)}`,
    );
  }
}

main().catch((err) => {
  console.error('[finalize-desks] FAILED:', err);
  process.exit(1);
});
