import fs from 'node:fs';
import { ethers } from 'ethers';
import {
  DEPLOYMENTS_PATH,
  loadDeployments,
  loadDeskWallets,
  type HcsMessageV1,
} from '@hazard/core';
import { createHazardHcsTopic, fetchHcsMessages, submitHcsMessage } from './hcs.js';

async function main() {
  const wallets = loadDeskWallets();
  const operator = wallets.OPERATOR;
  const deployments = loadDeployments();

  let topicId: string | null = deployments.hederaTestnet?.hcsTopicId ?? null;
  if (!topicId) {
    console.log(`[init-hcs] Creating Hedera Testnet HCS topic with W1 (${operator.hederaAccountId})...`);
    const created = await createHazardHcsTopic(operator.hederaAccountId, operator.privateKey);
    topicId = created.topicId;
    console.log(`[init-hcs] Created HCS topic ${topicId} (tx=${created.transactionId})`);
    console.log(`[init-hcs] HashScan: ${created.hashscanUrl}`);

    deployments.hederaTestnet.hcsTopicId = topicId;
    deployments.updatedAt = new Date().toISOString();
    fs.writeFileSync(DEPLOYMENTS_PATH, `${JSON.stringify(deployments, null, 2)}\n`, 'utf8');
    console.log(`[init-hcs] Updated ${DEPLOYMENTS_PATH}`);
  } else {
    console.log(`[init-hcs] Reusing existing HCS topic ${topicId}`);
  }

  const agentId = ethers.keccak256(ethers.toUtf8Bytes('price-oracle.hazard.eth'));
  const msg: HcsMessageV1 = {
    v: 'hazard.hcs.v1',
    kind: 'CALL_RECEIPT',
    agentId,
    ensName: deployments.sepolia?.ensSubnames?.priceOracle ?? 'price-oracle.hazard.eth',
    epochId: 1,
    breachType: 'NONE',
    warningSignal: 'NONE',
    spreadBps: 180,
    sizeMultiplierBps: 10000,
    proposedHbar: '1.0',
    executedHbar: '1.0',
    decision: 'ALLOW',
    thesis: 'Hazard Protocol HCS audit topic initialized on Hedera Testnet (v2.5)',
    observedAt: Math.floor(Date.now() / 1000),
  };

  console.log(`[init-hcs] Submitting bootstrap hazard.hcs.v1 message to ${topicId}...`);
  const receipt = await submitHcsMessage(operator.hederaAccountId, operator.privateKey, topicId, msg);
  console.log('[init-hcs] Receipt:', JSON.stringify(receipt, null, 2));

  const messages = await fetchHcsMessages(topicId, 5);
  console.log(`[init-hcs] Mirror Node readback count=${messages.length}, latest seq=${messages[0]?.sequenceNumber}, ts=${messages[0]?.consensusTimestamp}`);
}

main().catch((err) => {
  console.error('[init-hcs] Failed:', err);
  process.exit(1);
});
