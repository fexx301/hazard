import { ethers } from 'ethers';
import { loadDeployments, loadInterfaces } from '@hazard/core';
import { readGatewayEnvKey } from './gateway.js';

/** A signed odds reading for HazardSpendGuard (Hedera): the Sepolia hook's live status and currentSpreadBps for one
 *  supplier, signed by the gateway key that also signs the supplier's ENS risk records. EIP-712, bound to chain 296
 *  and to the guard's address, so it cannot be replayed elsewhere; the guard accepts it for 120 s. */
export interface OddsReading {
  agentId: string;
  spreadBps: number;
  status: number; // 1 INSURED, 2 WATCH, 3 BREACHED
  issuedAt: number;
  sig: string;
  signer: string;
  guard: string;
}

export const ODDS_TYPES = {
  OddsReading: [
    { name: 'agentId', type: 'bytes32' },
    { name: 'spreadBps', type: 'uint16' },
    { name: 'status', type: 'uint8' },
    { name: 'issuedAt', type: 'uint64' },
  ],
};

export async function signOddsReading(ensName: string, guard: string, signerKey = process.env.ENS_GATEWAY_SIGNER_KEY ?? readGatewayEnvKey()): Promise<OddsReading> {
  if (!signerKey) throw new Error('gateway signer key not configured');
  const dep = loadDeployments();
  const abi = loadInterfaces().contracts.HazardHook.humanReadableAbi;
  const provider = new ethers.JsonRpcProvider(process.env.SEPOLIA_RPC_URL ?? loadInterfaces().networks.sepolia.rpcUrl);
  const agentId = ethers.namehash(ensName);
  // newest hook first, like the ENS gateway: earlier markets (the v2 self-healing run, the v1 run) live on older hooks
  let hook = new ethers.Contract(dep.sepolia.hazardHook, abi, provider);
  let m = await hook.markets(agentId);
  for (const older of [dep.sepoliaV2?.hazardHook, dep.sepoliaV1?.hazardHook].filter(Boolean)) {
    if (m.operator !== ethers.ZeroAddress) break;
    hook = new ethers.Contract(older, abi, provider);
    m = await hook.markets(agentId);
  }
  const spread = await hook.currentSpreadBps(agentId);
  const wallet = new ethers.Wallet(signerKey);
  const value = { agentId, spreadBps: Number(spread), status: Number(m.status), issuedAt: Math.floor(Date.now() / 1000) };
  const domain = { name: 'HazardSpendGuard', version: '1', chainId: 296, verifyingContract: guard };
  const sig = await wallet.signTypedData(domain, ODDS_TYPES, value);
  return { ...value, sig, signer: wallet.address, guard };
}
