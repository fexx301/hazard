import { ethers } from 'ethers';
import { loadInterfaces } from '@hazard/core';

const SAUCERSWAP_ROUTER_ABI = [
  'function getAmountsOut(uint amountIn, address[] calldata path) view returns (uint[] memory amounts)',
  'function swapExactETHForTokens(uint amountOutMin, address[] calldata path, address to, uint deadline) payable returns (uint[] memory amounts)',
];

const SAUCERSWAP_PAIR_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function getReserves() view returns (uint112 reserve0, uint112 reserve1, uint32 blockTimestampLast)',
];

const ERC20_TRANSFER_ABI = [
  'function balanceOf(address) view returns (uint256)',
  'function associate() external returns (int64)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
];

export interface SaucerSwapPoolSnapshot {
  pairAddress: string;
  whbarReserveTinybars: string;
  whbarReserveHbar: number;
  sauceReserveAtomic: string;
  sauceReserveTokens: number;
  oneHbarQuoteSauceAtomic: string;
  oneHbarQuoteSauce: number;
  spotSaucePerHbar: number;
  capturedAtSec: number;
}

export interface SaucerSwapExecutionReceipt {
  txHash: string;
  hashscanUrl: string;
  blockNumber: number;
  hbarIn: string;
  minSauceOutAtomic: string;
  actualSauceOutAtomic: string;
  actualSauceOut: number;
  effectiveSaucePerHbar: number;
}

export interface MarketMoverShockResult {
  label: 'SIMULATED_MARKET_MOVING_SWAP_ON_QUIET_TESTNET_POOL';
  swap: SaucerSwapExecutionReceipt;
  before: SaucerSwapPoolSnapshot;
  after: SaucerSwapPoolSnapshot;
  poolShiftBps: number;
}

function getHederaProvider(): ethers.JsonRpcProvider {
  const interfaces = loadInterfaces();
  return new ethers.JsonRpcProvider(interfaces.networks.hederaTestnet.rpcUrl);
}

/**
 * Reads live on-chain SaucerSwap V1 WHBAR/SAUCE reserves and 1 HBAR quote.
 * IMPORTANT (Spec v2.3+):
 *  - Used by Desk 3 Oracle to snapshot testnet pre-move fair value
 *  - Used POST-TRADE as transparent on-chain bad-fill evidence
 *  - Used by Desk 2 Canary Hunter as a warning signal
 *  - NEVER called by Desk 1 Buyer pre-trade to filter stale quotes!
 */
export async function readSaucerSwapPoolSnapshot(): Promise<SaucerSwapPoolSnapshot> {
  const interfaces = loadInterfaces();
  const net = interfaces.networks.hederaTestnet;
  const provider = getHederaProvider();

  const pair = new ethers.Contract(net.saucerswapWhbarSaucePair, SAUCERSWAP_PAIR_ABI, provider);
  const router = new ethers.Contract(net.saucerswapV1Router, SAUCERSWAP_ROUTER_ABI, provider);

  const [token0, reserves, amountsOut] = await Promise.all([
    pair.token0(),
    pair.getReserves(),
    router.getAmountsOut(100_000_000n, [net.whbarEvmAddress, net.sauceEvmAddress]),
  ]);

  const isWhbar0 = String(token0).toLowerCase() === String(net.whbarEvmAddress).toLowerCase();
  const whbarRes: bigint = isWhbar0 ? reserves[0] : reserves[1];
  const sauceRes: bigint = isWhbar0 ? reserves[1] : reserves[0];
  const oneHbarOut: bigint = amountsOut[1];

  const whbarHbar = Number(whbarRes) / 1e8;
  const sauceTokens = Number(sauceRes) / 1e6;

  return {
    pairAddress: net.saucerswapWhbarSaucePair,
    whbarReserveTinybars: whbarRes.toString(),
    whbarReserveHbar: Number(whbarHbar.toFixed(4)),
    sauceReserveAtomic: sauceRes.toString(),
    sauceReserveTokens: Number(sauceTokens.toFixed(4)),
    oneHbarQuoteSauceAtomic: oneHbarOut.toString(),
    oneHbarQuoteSauce: Number(oneHbarOut) / 1e6,
    spotSaucePerHbar: whbarHbar > 0 ? sauceTokens / whbarHbar : 0,
    capturedAtSec: Math.floor(Date.now() / 1000),
  };
}

/**
 * Executes a real HBAR -> SAUCE swap on SaucerSwap V1 Testnet (0.0.19264).
 * Uses Hedera EVM 18-decimal weibar msg.value (ethers.parseEther(hbarAmountStr)).
 */
export async function executeSaucerSwapHbarToSauce(
  hexPrivateKey: string,
  hbarAmountStr: string,
  minSauceOutAtomic: bigint,
  recipientAddress?: string,
): Promise<SaucerSwapExecutionReceipt> {
  const interfaces = loadInterfaces();
  const net = interfaces.networks.hederaTestnet;
  const provider = getHederaProvider();
  const wallet = new ethers.Wallet(hexPrivateKey, provider);
  const to = recipientAddress ?? wallet.address;

  const router = new ethers.Contract(net.saucerswapV1Router, SAUCERSWAP_ROUTER_ABI, wallet);
  const sauce = new ethers.Contract(net.sauceEvmAddress, ERC20_TRANSFER_ABI, wallet);

  // Ensure recipient is associated with HTS SAUCE (0.0.1183558) via HIP-719 associate() before first swap
  try {
    const tokRes = await fetch(
      `${net.mirrorNodeUrl}/api/v1/accounts/${to.toLowerCase()}/tokens?token.id=${net.sauceTokenId}`,
    );
    if (tokRes.ok) {
      const tokJson: any = await tokRes.json();
      if (!tokJson?.tokens || tokJson.tokens.length === 0) {
        const assocTx = await sauce.associate({ gasLimit: 800_000n });
        await assocTx.wait();
      }
    }
  } catch {}

  const balBefore: bigint = await sauce.balanceOf(to).catch(() => 0n);
  const deadline = Math.floor(Date.now() / 1000) + 600;
  const tx = await router.swapExactETHForTokens(
    minSauceOutAtomic,
    [net.whbarEvmAddress, net.sauceEvmAddress],
    to,
    deadline,
    {
      value: ethers.parseEther(hbarAmountStr),
      gasLimit: 1_200_000n,
    },
  );
  const receipt = await tx.wait();
  if (!receipt || receipt.status !== 1) {
    throw new Error(`SaucerSwap swap reverted: ${tx.hash}`);
  }

  // Compute exact SAUCE received via balance delta (reliable across HTS precompile transfers)
  const balAfter: bigint = await sauce.balanceOf(to);
  const actualOut = balAfter >= balBefore ? balAfter - balBefore : 0n;
  const hbarNum = Number(hbarAmountStr);
  const actualSauceNum = Number(actualOut) / 1e6;

  return {
    txHash: receipt.hash,
    hashscanUrl: `${net.hashscanBaseUrl}/transaction/${receipt.hash}`,
    blockNumber: receipt.blockNumber,
    hbarIn: hbarAmountStr,
    minSauceOutAtomic: minSauceOutAtomic.toString(),
    actualSauceOutAtomic: actualOut.toString(),
    actualSauceOut: Number(actualSauceNum.toFixed(6)),
    effectiveSaucePerHbar: hbarNum > 0 ? actualSauceNum / hbarNum : 0,
  };
}

/**
 * Executes the explicitly labeled Act 4 pool-moving swap from Wallet 4 (MARKET_MOVER)
 * on the quiet testnet WHBAR/SAUCE pool (~50 HBAR -> ~13 bps shift inside 50 bps slippage tolerance).
 */
export async function executeMarketMoverShockSwap(
  marketMoverPrivateKey: string,
  hbarAmountStr = '50.0',
): Promise<MarketMoverShockResult> {
  const before = await readSaucerSwapPoolSnapshot();
  // Allow generous slippage for the shock mover itself (3%)
  const expectedOut = BigInt(Math.floor(before.oneHbarQuoteSauce * Number(hbarAmountStr) * 1e6));
  const minOut = (expectedOut * 9700n) / 10_000n;
  const swap = await executeSaucerSwapHbarToSauce(marketMoverPrivateKey, hbarAmountStr, minOut);
  const after = await readSaucerSwapPoolSnapshot();

  const shiftBps =
    before.oneHbarQuoteSauce > 0
      ? Number((((before.oneHbarQuoteSauce - after.oneHbarQuoteSauce) / before.oneHbarQuoteSauce) * 10_000).toFixed(2))
      : 0;

  return {
    label: 'SIMULATED_MARKET_MOVING_SWAP_ON_QUIET_TESTNET_POOL',
    swap,
    before,
    after,
    poolShiftBps: shiftBps,
  };
}
