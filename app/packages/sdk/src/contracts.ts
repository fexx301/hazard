import { ethers } from 'ethers';
import { createPublicClient, http } from 'viem';
import { sepolia } from 'viem/chains';
import {
  POOL_STATUS_BY_CODE,
  EPOCH_OUTCOME_BY_CODE,
  BREACH_TYPE_BY_CODE,
  USD_SCALE,
  loadDeployments,
  loadInterfaces,
  type BreachType,
  type EpochOutcome,
  type PoolStatus,
} from '@hazard/core';
import type { OnchainProof } from '@reclaimprotocol/zk-fetch';

export const UNIVERSAL_RESOLVER_V2_SEPOLIA =
  '0x85edf8b6b7d4211e2b07aa687506b746357b92cf' as const;

export function getViemSepoliaClient() {
  const interfaces = loadInterfaces();
  const rpcUrl = process.env.SEPOLIA_RPC_URL ?? interfaces.networks.sepolia.rpcUrl;
  return createPublicClient({
    chain: sepolia,
    transport: http(rpcUrl),
  });
}

/**
 * Resolves an ENSv2 text record on Sepolia through UniversalResolver V2 (0x85ed...92cf).
 * viem's default Sepolia resolver (0xeEeE...) cannot see ENSv2 subregistry names.
 */
export async function resolveEnsTextV2(name: string, key: string): Promise<string | null> {
  const deployments = loadDeployments();
  const urAddr = (deployments.sepolia?.universalResolverV2 ??
    UNIVERSAL_RESOLVER_V2_SEPOLIA) as `0x${string}`;
  const client = getViemSepoliaClient();
  return client.getEnsText({
    name,
    key,
    universalResolverAddress: urAddr,
  });
}

export function agentIdFromName(nameOrId: string): string {
  if (/^0x[0-9a-fA-F]{64}$/.test(nameOrId)) return nameOrId;
  // Match Opus's HazardEnsResolver.sol: agentId of an ENS market IS the name's namehash!
  if (nameOrId.includes('.eth')) return ethers.namehash(nameOrId);
  return ethers.keccak256(ethers.toUtf8Bytes(nameOrId));
}

export function getSepoliaProvider(): ethers.JsonRpcProvider {
  const interfaces = loadInterfaces();
  return new ethers.JsonRpcProvider(
    process.env.SEPOLIA_RPC_URL ?? interfaces.networks.sepolia.rpcUrl,
  );
}

export function getHederaProvider(): ethers.JsonRpcProvider {
  const interfaces = loadInterfaces();
  return new ethers.JsonRpcProvider(
    process.env.HEDERA_RPC_URL ?? interfaces.networks.hederaTestnet.rpcUrl,
  );
}

export interface OnchainMarketSnapshot {
  agentId: string;
  operator: string;
  ensNode: string;
  slaSpecHash: string;
  epochId: number;
  epochEndTs: number;
  epochDurationSec: number;
  baselineSpreadBps: number;
  status: PoolStatus;
  watchBreachHcsTs: number;
  breachType: BreachType;
  breachProofDigest: string;
  juniorBondAtomic: bigint;
  seniorLiquidityAtomic: bigint;
  seniorSharesAtomic: bigint;
  seniorRebatesBnMAtomic: bigint;
  breachOIAtomic: bigint;
  payoutReserveAtomic: bigint;
  currentSpreadBps: number;
  availableCoverAtomic: bigint;
  epochOutcome: EpochOutcome;
  seniorPremiumsAccruedAtomic: bigint;
  juniorPremiumsAccruedAtomic: bigint;
}

export async function readSepoliaMarketSnapshot(
  agentNameOrId: string,
  hookAddressOverride?: string,
): Promise<OnchainMarketSnapshot | null> {
  const deployments = loadDeployments();
  const interfaces = loadInterfaces();
  const hookAddr = hookAddressOverride ?? deployments.sepolia?.hazardHook;
  if (!hookAddr) return null;

  const agentId = agentIdFromName(agentNameOrId);
  const provider = getSepoliaProvider();
  const hook = new ethers.Contract(hookAddr, interfaces.contracts.HazardHook.humanReadableAbi, provider);

  const m = await hook.markets(agentId);
  if (!m || m.operator === ethers.ZeroAddress) return null;

  const [spreadBps, availCover, ledger] = await Promise.all([
    hook.currentSpreadBps(agentId),
    hook.availableCover(agentId),
    hook.epochLedgers(agentId, m.epochId),
  ]);

  return {
    agentId,
    operator: m.operator,
    ensNode: m.ensNode,
    slaSpecHash: m.slaSpecHash,
    epochId: Number(m.epochId),
    epochEndTs: Number(m.epochEndTs),
    epochDurationSec: Number(m.epochDurationSec),
    baselineSpreadBps: Number(m.baselineSpreadBps),
    status: POOL_STATUS_BY_CODE[Number(m.status)] ?? 'UNINITIALIZED',
    watchBreachHcsTs: Number(m.watchBreachHcsTs),
    breachType: BREACH_TYPE_BY_CODE[Number(m.breachType)] ?? 'NONE',
    breachProofDigest: m.breachProofDigest,
    juniorBondAtomic: BigInt(m.juniorBond),
    seniorLiquidityAtomic: BigInt(m.seniorLiquidity),
    seniorSharesAtomic: BigInt(m.seniorShares),
    seniorRebatesBnMAtomic: BigInt(m.seniorRebates),
    breachOIAtomic: BigInt(m.breachOI),
    payoutReserveAtomic: BigInt(m.payoutReserve),
    currentSpreadBps: Number(spreadBps),
    availableCoverAtomic: BigInt(availCover),
    epochOutcome: EPOCH_OUTCOME_BY_CODE[Number(ledger.outcome)] ?? 'OPEN',
    seniorPremiumsAccruedAtomic: BigInt(ledger.seniorPremiumsAccrued),
    juniorPremiumsAccruedAtomic: BigInt(ledger.juniorPremiumsAccrued),
  };
}

export async function quoteSepoliaBreachBuy(
  agentNameOrId: string,
  sharesUsdc: number,
  hookAddressOverride?: string,
): Promise<{
  costAtomic: bigint;
  marginalSpreadBps: number;
  effectiveRateBps: number;
  postTradeSpreadBps: number;
}> {
  const deployments = loadDeployments();
  const interfaces = loadInterfaces();
  const hookAddr = hookAddressOverride ?? deployments.sepolia?.hazardHook;
  if (!hookAddr) throw new Error('HazardHook address missing in shared/deployments.json');

  const agentId = agentIdFromName(agentNameOrId);
  const sharesAtomic = BigInt(Math.round(sharesUsdc * Number(USD_SCALE)));
  const provider = getSepoliaProvider();
  const hook = new ethers.Contract(hookAddr, interfaces.contracts.HazardHook.humanReadableAbi, provider);
  const [cost, marginalSpreadBps, effectiveRateBps, postTradeSpreadBps] =
    await hook.quoteBreachBuy(agentId, sharesAtomic);

  return {
    costAtomic: BigInt(cost),
    marginalSpreadBps: Number(marginalSpreadBps),
    effectiveRateBps: Number(effectiveRateBps),
    postTradeSpreadBps: Number(postTradeSpreadBps),
  };
}

export async function ensureHzUsdAndBuyCover(params: {
  privateKey: string;
  agentNameOrId: string;
  sharesUsdc: number;
  maxCostAtomic?: bigint;
  hookAddressOverride?: string;
}): Promise<{
  lotId: string;
  txHash: string;
  etherscanUrl: string;
  costPaidAtomic: bigint;
  acquiredTs: number;
  newSpreadBps: number;
}> {
  const deployments = loadDeployments();
  const interfaces = loadInterfaces();
  const hookAddr = params.hookAddressOverride ?? deployments.sepolia?.hazardHook;
  const hzUsdAddr = deployments.sepolia?.hzUsdToken;
  if (!hookAddr || !hzUsdAddr) {
    throw new Error('Sepolia HazardHook or hzUSD address missing in shared/deployments.json');
  }

  const agentId = agentIdFromName(params.agentNameOrId);
  const sharesAtomic = BigInt(Math.round(params.sharesUsdc * Number(USD_SCALE)));

  const provider = getSepoliaProvider();
  const wallet = new ethers.Wallet(params.privateKey, provider);
  const hook = new ethers.Contract(hookAddr, interfaces.contracts.HazardHook.humanReadableAbi, wallet);
  const hzUsd = new ethers.Contract(
    hzUsdAddr,
    interfaces.contracts.HazardTestUSD.humanReadableAbi,
    wallet,
  );

  const [quotedCost] = await hook.quoteBreachBuy(agentId, sharesAtomic);
  const costBig = BigInt(quotedCost);
  const maxCost = params.maxCostAtomic ?? (costBig * 101n) / 100n + 10n;

  const bal: bigint = await hzUsd.balanceOf(wallet.address);
  if (bal < maxCost) {
    const mintAmt = maxCost > 10_000n * USD_SCALE ? maxCost : 10_000n * USD_SCALE;
    const faucetTx = await hzUsd.faucet(wallet.address, mintAmt);
    await faucetTx.wait();
  }

  const allowance: bigint = await hzUsd.allowance(wallet.address, hookAddr);
  if (allowance < maxCost) {
    const appTx = await hzUsd.approve(hookAddr, ethers.MaxUint256);
    await appTx.wait();
  }

  const tx = await hook.buyBreachCover(agentId, sharesAtomic, maxCost);
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) {
    throw new Error(`buyBreachCover reverted: ${tx.hash}`);
  }

  let lotId = '0';
  let costPaidAtomic = costBig;
  let acquiredTs = Math.floor(Date.now() / 1000);
  let newSpreadBps = 0;

  for (const log of receipt.logs) {
    try {
      const parsed = hook.interface.parseLog(log);
      if (parsed?.name === 'BreachCoverBought') {
        lotId = parsed.args.lotId.toString();
        costPaidAtomic = BigInt(parsed.args.cost);
        acquiredTs = Number(parsed.args.acquiredTs);
        newSpreadBps = Number(parsed.args.newSpreadBps);
        break;
      }
    } catch {}
  }

  return {
    lotId,
    txHash: receipt.hash,
    etherscanUrl: `${interfaces.networks.sepolia.etherscanBaseUrl}/tx/${receipt.hash}`,
    costPaidAtomic,
    acquiredTs,
    newSpreadBps,
  };
}

export async function redeemBreachLotOnSepolia(params: {
  privateKey: string;
  lotId: string | number;
  hookAddressOverride?: string;
}): Promise<{ txHash: string; payoutAtomic: bigint; etherscanUrl: string }> {
  const deployments = loadDeployments();
  const interfaces = loadInterfaces();
  const hookAddr = params.hookAddressOverride ?? deployments.sepolia?.hazardHook;
  if (!hookAddr) throw new Error('HazardHook address missing');

  const provider = getSepoliaProvider();
  const wallet = new ethers.Wallet(params.privateKey, provider);
  const hook = new ethers.Contract(hookAddr, interfaces.contracts.HazardHook.humanReadableAbi, wallet);
  const tx = await hook.redeemBreachLot(BigInt(params.lotId));
  const receipt = await tx.wait();

  let payoutAtomic = 0n;
  for (const log of receipt.logs) {
    try {
      const parsed = hook.interface.parseLog(log);
      if (parsed?.name === 'BreachRedeemed') {
        payoutAtomic = BigInt(parsed.args.payout);
      }
    } catch {}
  }
  return {
    txHash: receipt.hash,
    payoutAtomic,
    etherscanUrl: `${interfaces.networks.sepolia.etherscanBaseUrl}/tx/${receipt.hash}`,
  };
}

export async function readHederaEpochState(agentNameOrId: string, epochId: number) {
  const deployments = loadDeployments();
  const interfaces = loadInterfaces();
  const ctrlAddr = deployments.hederaTestnet?.hazardEpochController;
  if (!ctrlAddr) return null;

  const agentId = agentIdFromName(agentNameOrId);
  const provider = getHederaProvider();
  const ctrl = new ethers.Contract(
    ctrlAddr,
    interfaces.contracts.HazardEpochController.humanReadableAbi,
    provider,
  );
  const e = await ctrl.epochs(agentId, epochId);
  if (Number(e.expirySecond) === 0) return null;

  return {
    agentId,
    epochId,
    expirySecond: Number(e.expirySecond),
    breachHcsTs: Number(e.breachHcsTs),
    breachType: BREACH_TYPE_BY_CODE[Number(e.breachType)] ?? 'NONE',
    dispatched: Boolean(e.dispatched),
    slaSpecHash: e.slaSpecHash as string,
    hcsTopicId: e.hcsTopicId as string,
    proofDigest: e.proofDigest as string,
    rebateAccruedAtomic: BigInt(e.rebateAccrued),
    scheduleAddress: e.schedule as string,
    ccipMessageId: e.ccipMessageId as string,
  };
}

export async function submitZkTlsBreachOnHedera(params: {
  privateKey: string;
  agentNameOrId: string;
  epochId: number;
  breachTypeCode: 2 | 3; // 2=STALE_DATA_200, 3=SCHEMA_VIOLATION_200
  onchainProof: OnchainProof;
  hcsConsensusTs: number;
  hcsTxHash: string;
}): Promise<{ txHash: string; hashscanUrl: string }> {
  const deployments = loadDeployments();
  const interfaces = loadInterfaces();
  const verifierAddr = deployments.hederaTestnet?.hazardBreachVerifier;
  if (!verifierAddr) throw new Error('HazardBreachVerifier address missing');

  const agentId = agentIdFromName(params.agentNameOrId);
  const provider = getHederaProvider();
  const wallet = new ethers.Wallet(params.privateKey, provider);
  const verifier = new ethers.Contract(
    verifierAddr,
    interfaces.contracts.HazardBreachVerifier.humanReadableAbi,
    wallet,
  );

  const tx = await verifier.verifyZkTlsBreach(
    agentId,
    params.epochId,
    params.breachTypeCode,
    params.onchainProof.claimInfo,
    params.onchainProof.signedClaim,
    params.hcsConsensusTs,
    params.hcsTxHash,
    { gasLimit: 1_500_000n },
  );
  const receipt = await tx.wait();
  return {
    txHash: receipt.hash,
    hashscanUrl: `${interfaces.networks.hederaTestnet.hashscanBaseUrl}/transaction/${receipt.hash}`,
  };
}
