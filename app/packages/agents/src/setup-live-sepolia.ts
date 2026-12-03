import fs from 'node:fs';
import path from 'node:path';
import { ethers } from 'ethers';
import {
  SHARED_DIR,
  USD_SCALE,
  loadDeployments,
  loadDeskWallets,
  loadInterfaces,
} from '@hazard/core';
import { resolveEnsTextV2 } from '@hazard/sdk';

const PERMISSIONED_RESOLVER_ABI = [
  'function setText(bytes32 node, string key, string value) external',
  'function text(bytes32 node, string key) external view returns (string)',
];

async function main() {
  const deployments = loadDeployments();
  const interfaces = loadInterfaces();
  const wallets = loadDeskWallets();

  const rpcUrl = process.env.SEPOLIA_RPC_URL ?? interfaces.networks.sepolia.rpcUrl;
  const provider = new ethers.JsonRpcProvider(rpcUrl);

  const hookAddr: string = deployments.sepolia.hazardHook;
  const hzUsdAddr: string = deployments.sepolia.hzUsdToken;
  const permResolverAddr: string = deployments.sepolia.ensPermissionedResolver;
  const oraclePublicBase =
    process.env.HAZARD_PUBLIC_URL ?? deployments.services?.oracleUrl ?? 'http://localhost:4102';
  const oracleQuoteUrl = oraclePublicBase.includes('/v1/quote')
    ? oraclePublicBase
    : `${oraclePublicBase.replace(/\/$/, '')}/v1/quote?pair=HBAR-SAUCE`;

  const w1 = new ethers.Wallet(wallets.OPERATOR.privateKey, provider);
  const w2 = new ethers.Wallet(wallets.BUYER_LP.privateKey, provider);
  const w3 = new ethers.Wallet(wallets.HUNTER.privateKey, provider);

  const hookAbi = interfaces.contracts.HazardHook.humanReadableAbi;
  const usdAbi = interfaces.contracts.HazardTestUSD.humanReadableAbi;

  const priceOracleName = deployments.sepolia.ensSubnames.priceOracle ?? 'price-oracle.hazard.eth';
  const buyerName = deployments.sepolia.ensSubnames.buyer ?? 'buyer.hazard.eth';
  const hunterName = deployments.sepolia.ensSubnames.hunter ?? 'hunter.hazard.eth';

  const priceOracleNode = ethers.namehash(priceOracleName);
  const slaSpecHash = ethers.keccak256(ethers.toUtf8Bytes('hazard.sla.v1:price-oracle'));

  console.log('=== 1. Registering price-oracle.hazard.eth market on Sepolia HazardHook ===');
  const hookW1 = new ethers.Contract(hookAddr, hookAbi, w1);
  const usdW1 = new ethers.Contract(hzUsdAddr, usdAbi, w1);

  const existing = await hookW1.markets(priceOracleNode);
  if (existing.operator === ethers.ZeroAddress) {
    const bondAmt = 4_500n * USD_SCALE;
    const bal1: bigint = await usdW1.balanceOf(w1.address);
    if (bal1 < bondAmt) {
      console.log('  W1 minting 5,000 hzUSD...');
      await (await usdW1.faucet(w1.address, 5_000n * USD_SCALE)).wait();
    }
    const allow1: bigint = await usdW1.allowance(w1.address, hookAddr);
    if (allow1 < bondAmt) {
      console.log('  W1 approving HazardHook...');
      await (await usdW1.approve(hookAddr, ethers.MaxUint256)).wait();
    }
    console.log('  W1 calling registerMarket(namehash("price-oracle.hazard.eth"), B=$4,500, p0=180 bps)...');
    const regTx = await hookW1.registerMarket(
      priceOracleNode,
      priceOracleNode,
      slaSpecHash,
      180,
      7 * 24 * 3600,
      bondAmt,
    );
    const regRcpt = await regTx.wait();
    console.log(`  OK registerMarket tx=${regRcpt.hash}`);
  } else {
    console.log(`  Already registered! operator=${existing.operator} juniorBond=${existing.juniorBond}`);
  }

  console.log('=== 2. Depositing $2,000 Senior Liquidity from W2 (BUYER_LP) ===');
  const mAfterReg = await hookW1.markets(priceOracleNode);
  if (BigInt(mAfterReg.seniorLiquidity) < 2_000n * USD_SCALE) {
    const hookW2 = new ethers.Contract(hookAddr, hookAbi, w2);
    const usdW2 = new ethers.Contract(hzUsdAddr, usdAbi, w2);
    const seniorAmt = 2_000n * USD_SCALE;
    const bal2: bigint = await usdW2.balanceOf(w2.address);
    if (bal2 < seniorAmt) {
      console.log('  W2 minting 5,000 hzUSD...');
      await (await usdW2.faucet(w2.address, 5_000n * USD_SCALE)).wait();
    }
    const allow2: bigint = await usdW2.allowance(w2.address, hookAddr);
    if (allow2 < seniorAmt) {
      console.log('  W2 approving HazardHook...');
      await (await usdW2.approve(hookAddr, ethers.MaxUint256)).wait();
    }
    console.log('  W2 calling depositSeniorLiquidity(price-oracle.hazard.eth, $2,000)...');
    const depTx = await hookW2.depositSeniorLiquidity(priceOracleNode, seniorAmt);
    const depRcpt = await depTx.wait();
    console.log(`  OK depositSeniorLiquidity tx=${depRcpt.hash}`);
  } else {
    console.log(`  Already funded! seniorLiquidity=${mAfterReg.seniorLiquidity}`);
  }

  console.log('=== 3. Writing granted discovery text records from W1, W2, W3 to PermissionedResolver ===');
  const deskRecords: Array<{
    label: string;
    ensName: string;
    signer: ethers.Wallet;
    records: Record<string, string>;
  }> = [
    {
      label: 'price-oracle',
      ensName: priceOracleName,
      signer: w1,
      records: {
        description:
          'Hazard Desk 3: Paid HBAR/SAUCE fair-value & execution-sizing oracle over Hedera x402 ($0.01 Circle USDC 0.0.429274 via Blocky402), backed by $4,500 first-loss junior bond on Sepolia Uniswap v4.',
        'agent-context':
          'Returns signed HBAR-SAUCE fair-value quotes (schema hazard.quote.v1, 50 bps slippage, <=60s staleness SLA). Insured via HazardHook 0x13b78c64dEa00389A698d2b07967AdF76A2E8888.',
        'agent-endpoint[x402]': oracleQuoteUrl,
        'agent-endpoint[mcp]': 'stdio://@hazard/mcp#hazard_paid_fetch',
      },
    },
    {
      label: 'buyer',
      ensName: buyerName,
      signer: w2,
      records: {
        description:
          'Hazard Desk 1: Autonomous Hedera DeFi trading agent (Hedera Agent Kit v4 + SpreadGuardrailPolicy). Sizes SaucerSwap V1 HBAR->SAUCE swaps linearly by live CDS spread m(s) and aborts above maxSpreadBps.',
        'agent-context':
          'Executes hazard.fetch() before every paid API call; enforces deterministic spread-sized caps and logs every allow/refuse receipt to Hedera HCS topic 0.0.11716623.',
        'agent-endpoint[x402]': oracleQuoteUrl,
        'agent-endpoint[mcp]': 'stdio://@hazard/mcp#hazard_paid_fetch',
      },
    },
    {
      label: 'hunter',
      ensName: hunterName,
      signer: w3,
      records: {
        description:
          'Hazard Desk 2: Autonomous Canary Risk Hunter. Monitors x402 latency, 5xx bursts, and SaucerSwap V1 reserve divergence, shorting BREACH on Uniswap v4 to reprice supplier risk before breaches hit buyers.',
        'agent-context':
          'Publishes CANARY_WARNING theses to Hedera HCS 0.0.11716623 and stakes real capital on Sepolia HazardHook; warning signals can move spreads but never trigger ungriefable payouts.',
        'agent-endpoint[x402]': oracleQuoteUrl,
        'agent-endpoint[mcp]': 'stdio://@hazard/mcp#hazard_get_risk_quote',
      },
    },
  ];

  const txLog: Record<string, Record<string, string>> = {};
  for (const desk of deskRecords) {
    const node = ethers.namehash(desk.ensName);
    const pr = new ethers.Contract(permResolverAddr, PERMISSIONED_RESOLVER_ABI, desk.signer);
    txLog[desk.label] = {};
    for (const [key, val] of Object.entries(desk.records)) {
      const current: string = await pr.text(node, key).catch(() => '');
      if (current === val) {
        console.log(`  [${desk.label}] ${key} already up to date`);
        txLog[desk.label][key] = 'unchanged';
        continue;
      }
      const tx = await pr.setText(node, key, val);
      const rcpt = await tx.wait();
      console.log(`  [${desk.label}] setText(${key}) OK tx=${rcpt.hash}`);
      txLog[desk.label][key] = rcpt.hash;
    }
  }

  console.log('=== 4. Verifying LIVE UniversalResolver V2 (0x85ed...92cf) resolution ===');
  for (const key of [
    'agent.risk.spread_bps',
    'agent.risk.coverage_usdc',
    'agent.risk.status',
    'agent.sla.hash',
    'description',
    'agent-endpoint[x402]',
    'agent-registration[0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e][211]',
  ]) {
    const val = await resolveEnsTextV2(priceOracleName, key);
    console.log(`  URv2 ${priceOracleName} [${key}] => ${val}`);
  }

  console.log('=== 5. Proving Attack Lab #3 LIVE on Sepolia: W1 cannot overwrite agent.sla.hash ===');
  let selfRatingBlocked = false;
  let selfRatingError = '';
  try {
    const prW1 = new ethers.Contract(permResolverAddr, PERMISSIONED_RESOLVER_ABI, w1);
    await prW1.setText.staticCall(priceOracleNode, 'agent.sla.hash', '0xdeadbeef');
  } catch (err: any) {
    selfRatingBlocked = true;
    selfRatingError = err?.shortMessage ?? err?.message ?? 'reverted';
    console.log(`  PASS SELF_RATING_UNAUTHORIZED verified on-chain: ${selfRatingError}`);
  }
  if (!selfRatingBlocked) {
    throw new Error('SECURITY VIOLATION: W1 was able to call setText on agent.sla.hash!');
  }

  console.log('=== 6. Generating ENSIP-28 signed account consents & ENSIP-31 payment preferences for Opus ===');
  const issuedAt = new Date().toISOString();
  const makeConsent = async (ensName: string, signer: ethers.Wallet, hederaAccountId: string) => {
    const caip10Sepolia = `eip155:11155111:${signer.address}`;
    const caip10Hedera = `eip155:296:${signer.address}`;
    const statement = `I authorize ${ensName} to link account ${caip10Sepolia} and Hedera ${hederaAccountId} (${caip10Hedera}) under ENSIP-28.`;
    const signature = await signer.signMessage(statement);
    return {
      ensName,
      evmAddress: signer.address,
      hederaAccountId,
      ensip28: {
        key: `accounts[${caip10Hedera}]`,
        sepoliaKey: `accounts[${caip10Sepolia}]`,
        statement,
        issuedAt,
        signature,
      },
      ensip31: {
        key: 'payment-preference',
        value: JSON.stringify({
          v: 1,
          network: 'hedera:testnet',
          asset: '0.0.429274',
          symbol: 'USDC',
          payTo: hederaAccountId,
          evmAddress: signer.address,
          facilitator: 'https://api.testnet.blocky402.com',
          defaultAmountAtomic: '10000',
        }),
      },
    };
  };

  const agentData = {
    generatedAt: issuedAt,
    gatewaySignerAddress: w1.address,
    oracleQuoteUrl,
    discoverySetTextTxs: txLog,
    selfRatingProof: { blocked: selfRatingBlocked, error: selfRatingError },
    agents: {
      'price-oracle': await makeConsent(priceOracleName, w1, wallets.OPERATOR.hederaAccountId),
      buyer: await makeConsent(buyerName, w2, wallets.BUYER_LP.hederaAccountId),
      hunter: await makeConsent(hunterName, w3, wallets.HUNTER.hederaAccountId),
    },
  };

  const outPath = path.join(SHARED_DIR, 'ens-agent-data.json');
  fs.writeFileSync(outPath, `${JSON.stringify(agentData, null, 2)}\n`, 'utf8');
  console.log(`Saved ENSIP-28/31 & discovery proof data to ${outPath}`);
}

main().catch((err) => {
  console.error('[setup-live-sepolia] FAILED:', err);
  process.exit(1);
});
