// Owner script: live evidence for HazardSpendGuard on Hedera testnet. Spends testnet HBAR; needs desks.env, deployer.env
// and gateway.env in ~/.config/hazard. Writes every transaction to contracts/deployments/hedera-guard.json ("evidence").
//   1. allowed: 0.25 HBAR at the live odds of oracle-v3 (cap 1 HBAR at full size)
//   2. refused: 1.5 HBAR at the same odds -> ODDS_CAP_EXCEEDED
//   3. refused: a valid reading sent by a key that is not the agent -> NotAgent
//   4. refused: the owner pins a breached supplier (oracle-v2); the agent's genuine reading -> MarketNotInsured(3); pin restored
// Usage (from app/): npx tsx scripts/guard-evidence.ts
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';
import { parseEnvFile } from '@hazard/core';
import { getHederaProvider } from '@hazard/sdk';
import { signOddsReading } from '@hazard/ens-gateway';
import { executeGuardedSaucerSwap } from '@hazard/hedera';

const OUT = path.resolve(import.meta.dirname, '../../contracts/deployments/hedera-guard.json');
const rec = JSON.parse(fs.readFileSync(OUT, 'utf8'));
const cfg = (f: string) => parseEnvFile(path.join(os.homedir(), '.config/hazard', f));
const desks = cfg('desks.env');
const ownerKey = cfg('deployer.env').DEPLOYER_PRIVATE_KEY;
const provider = getHederaProvider();
const ABI = [
  'function swap(bytes32,uint16,uint8,uint64,bytes,uint256,uint256) payable returns (uint256[])',
  'function setLimits(bytes32,uint256,uint256,uint16,uint16)',
  'function supplier() view returns (bytes32)',
  'error NotAgent()', 'error GuardPaused()', 'error WrongSupplier(bytes32)', 'error StaleReading(uint64)',
  'error MarketNotInsured(uint8)', 'error BadOddsSignature()', 'error ODDS_ABOVE_LIMIT(uint16,uint16)',
  'error ODDS_CAP_EXCEEDED(uint256,uint256)', 'error DAILY_CAP_EXCEEDED(uint256,uint256)',
];
const iface = new ethers.Interface(ABI);
const hashscan = (h: string) => `https://hashscan.io/testnet/transaction/${h}`;

async function revertReason(hash: string): Promise<string> {
  for (let i = 0; i < 10; i++) {
    const r = await fetch(`https://testnet.mirrornode.hedera.com/api/v1/contracts/results/${hash}`);
    if (r.ok) {
      const j: any = await r.json();
      const data = j.error_message as string | undefined;
      if (data?.startsWith('0x')) {
        try { const e = iface.parseError(data)!; return `${e.name}(${e.args.map(String).join(', ')})`; } catch { return data; }
      }
      if (j.result) return j.result;
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
  return 'unknown';
}

async function refusedSwap(key: string, label: string, reading: any, hbar: string) {
  const g = new ethers.Contract(rec.guard, ABI, new ethers.Wallet(key, provider));
  const tx = await g.swap(reading.agentId, reading.spreadBps, reading.status, reading.issuedAt, reading.sig, 0,
    Math.floor(Date.now() / 1000) + 600, { value: ethers.parseEther(hbar), gasLimit: 1_500_000n });
  const r = await tx.wait().catch((e: any) => e.receipt ?? null);
  const reason = await revertReason(tx.hash);
  console.log(`${label}: status ${r?.status} -> ${reason}  ${hashscan(tx.hash)}`);
  return { label, txHash: tx.hash, status: r?.status ?? 0, reason, hashscan: hashscan(tx.hash), hbar, spreadBps: reading.spreadBps, readingStatus: reading.status };
}

async function setSupplier(name: string) {
  const g = new ethers.Contract(rec.guard, ABI, new ethers.Wallet(ownerKey, provider));
  const L = rec.limits;
  const tx = await g.setLimits(ethers.namehash(name), L.maxPerTrade, L.dailyCap, L.fullSizeBelowBps, L.maxOddsBps, { gasLimit: 300_000n });
  await tx.wait();
  return tx.hash;
}

const evidence: any[] = [];
const r1 = await signOddsReading('oracle-v3.hazard.eth', rec.guard);
const ok = await executeGuardedSaucerSwap(desks.BUYER_LP_PRIVATE_KEY, rec.guard, r1, '0.25', 1n);
console.log(`allowed: 0.25 HBAR at ${r1.spreadBps} bps -> ${ok.actualSauceOut} SAUCE  ${ok.hashscanUrl}`);
evidence.push({ label: 'allowed: 0.25 HBAR at the live odds', txHash: ok.txHash, status: 1, hashscan: ok.hashscanUrl, hbar: '0.25', spreadBps: r1.spreadBps, sauceOut: ok.actualSauceOut });

const r2 = await signOddsReading('oracle-v3.hazard.eth', rec.guard);
evidence.push(await refusedSwap(desks.BUYER_LP_PRIVATE_KEY, 'refused: 1.5 HBAR, over the odds-scaled cap', r2, '1.5'));
evidence.push(await refusedSwap(desks.OPERATOR_PRIVATE_KEY, 'refused: a valid reading from a key that is not the agent', r2, '0.1'));

const pinTx = await setSupplier('oracle-v2.hazard.eth');
try {
  const r3 = await signOddsReading('oracle-v2.hazard.eth', rec.guard); // BREACHED on the v2 hook
  evidence.push({ ...(await refusedSwap(desks.BUYER_LP_PRIVATE_KEY, 'refused: the pinned supplier is breached (oracle-v2)', r3, '0.1')), ownerPinTx: pinTx });
} finally {
  const back = await setSupplier('oracle-v3.hazard.eth');
  evidence.push({ label: 'owner restores the pin to oracle-v3', txHash: back, hashscan: hashscan(back) });
  console.log('pin restored to oracle-v3:', hashscan(back));
}
rec.evidence = { capturedAt: new Date().toISOString(), items: evidence };
fs.writeFileSync(OUT, JSON.stringify(rec, null, 2) + '\n');
