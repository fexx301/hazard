import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';
import type { OnchainProof, Proof } from '@reclaimprotocol/zk-fetch';
import { loadInterfaces, loadReclaimOrgToken } from '@hazard/core';

const BUDGET_FILE = path.join(os.homedir(), '.config/hazard/reclaim-budget.json');
const HARD_CALL_LIMIT = 90; // Out of 98 remaining Hacker tier calls; leaves 8-call safety buffer

export interface ZkFetchCaptureResult {
  proof: Proof;
  onchainProof: OnchainProof;
  proofDigest: string;
  verifiedOffchain: boolean;
  witnessAddresses: string[];
  extractedParameters: Record<string, string>;
  elapsedMs: number;
  budgetUsed: number;
  budgetLimit: number;
}

function readBudget(): { used: number; history: Array<{ at: string; url: string; elapsedMs: number }> } {
  try {
    if (fs.existsSync(BUDGET_FILE)) {
      return JSON.parse(fs.readFileSync(BUDGET_FILE, 'utf8'));
    }
  } catch {}
  return { used: 0, history: [] };
}

function recordBudgetCall(url: string, elapsedMs: number): number {
  const b = readBudget();
  b.used += 1;
  b.history.push({ at: new Date().toISOString(), url, elapsedMs });
  fs.mkdirSync(path.dirname(BUDGET_FILE), { recursive: true, mode: 0o700 });
  fs.writeFileSync(BUDGET_FILE, JSON.stringify(b, null, 2), { mode: 0o600 });
  return b.used;
}

export function getZkFetchBudgetStatus(): { used: number; limit: number; remaining: number } {
  const b = readBudget();
  return { used: b.used, limit: HARD_CALL_LIMIT, remaining: Math.max(0, HARD_CALL_LIMIT - b.used) };
}

export function computeOnchainProofDigest(onchain: OnchainProof): string {
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const encoded = coder.encode(
    ['string', 'string', 'string', 'bytes32', 'address', 'uint32', 'uint32'],
    [
      onchain.claimInfo.provider,
      onchain.claimInfo.parameters,
      onchain.claimInfo.context,
      onchain.signedClaim.claim.identifier,
      onchain.signedClaim.claim.owner,
      onchain.signedClaim.claim.timestampS,
      onchain.signedClaim.claim.epoch,
    ],
  );
  return ethers.keccak256(encoded);
}

/**
 * Captures a headless Reclaim zkFetch proof on an HTTP 200 OK JSON endpoint.
 * Enforces H3-verified settings:
 *  - useTee: false (pure-JS stwo path, zero native koffi requirement)
 *  - payment / secret headers placed in secretOptions.headers (redacted from proof)
 *  - responseRedactions: [] passed explicitly to hashProofClaimParams
 *  - Hard 90-call budget cap persisted at ~/.config/hazard/reclaim-budget.json
 *  - Refuses to spend quota inside automated unit tests (NODE_ENV=test / HAZARD_DISABLE_ZKFETCH=1)
 */
export async function captureZkTlsQuoteProof(params: {
  url: string;
  method?: 'GET' | 'POST';
  publicHeaders?: Record<string, string>;
  secretHeaders?: Record<string, string>;
  responseMatches: Array<{ type: 'regex' | 'contains'; value: string }>;
}): Promise<ZkFetchCaptureResult> {
  if (process.env.NODE_ENV === 'test' || process.env.HAZARD_DISABLE_ZKFETCH === '1') {
    throw new Error('zkFetch blocked in test mode to protect the 98-proof Reclaim budget');
  }

  const budget = readBudget();
  if (budget.used >= HARD_CALL_LIMIT) {
    throw new Error(`Reclaim zkFetch hard budget cap reached (${budget.used}/${HARD_CALL_LIMIT})`);
  }

  const orgToken = loadReclaimOrgToken();
  if (!orgToken) {
    throw new Error('RECLAIM_ORG_TOKEN not found (set env var or ~/.config/hazard/reclaim.env)');
  }

  const interfaces = loadInterfaces();
  const jwksUrl: string = interfaces.networks.reclaim.jwksUrl;
  const method = params.method ?? 'GET';

  const { ReclaimClient, transformForOnchain } = await import('@reclaimprotocol/zk-fetch');
  const { hashProofClaimParams, verifyRequestProof } = await import('@reclaimprotocol/client');

  const client = new ReclaimClient({ orgToken, logs: false, retries: 1 });
  const t0 = Date.now();
  const proof = await client.zkFetch(
    params.url,
    {
      method,
      headers: { accept: 'application/json', ...(params.publicHeaders ?? {}) },
      useTee: false,
    },
    {
      headers: params.secretHeaders,
      responseMatches: params.responseMatches,
    },
  );
  const elapsedMs = Date.now() - t0;
  const budgetUsed = recordBudgetCall(params.url, elapsedMs);

  const hashes = hashProofClaimParams({
    url: params.url,
    method,
    responseMatches: params.responseMatches,
    responseRedactions: [],
  });
  const outcome = await verifyRequestProof(proof as any, {
    hashes,
    attestorJwksUrl: jwksUrl,
  });

  const onchainProof = transformForOnchain(proof);
  const proofDigest = computeOnchainProofDigest(onchainProof);
  const witnessAddresses = (proof.witnesses ?? []).map((w) => w.id);

  let extractedParameters: Record<string, string> = {};
  try {
    const ctx = JSON.parse(proof.claimData?.context || '{}');
    extractedParameters = ctx.extractedParameters ?? {};
  } catch {}

  return {
    proof,
    onchainProof,
    proofDigest,
    verifiedOffchain: Boolean(outcome?.valid),
    witnessAddresses,
    extractedParameters,
    elapsedMs,
    budgetUsed,
    budgetLimit: HARD_CALL_LIMIT,
  };
}
