import {
  AccountId,
  Client,
  PrivateKey,
  TopicCreateTransaction,
  TopicMessageSubmitTransaction,
} from '@hiero-ledger/sdk';
import { loadInterfaces, type HcsMessageV1 } from '@hazard/core';

export interface HcsSubmitReceipt {
  topicId: string;
  sequenceNumber: number;
  transactionId: string;
  consensusTimestamp: string | null;
  consensusTimestampSec: number;
  hashscanUrl: string;
}

export interface HcsDecodedMessage {
  sequenceNumber: number;
  consensusTimestamp: string;
  consensusTimestampSec: number;
  payerAccountId?: string;
  payload: HcsMessageV1;
}

function createHederaTestnetClient(accountId: string, hexPrivateKey: string): Client {
  const cleanHex = hexPrivateKey.startsWith('0x') ? hexPrivateKey.slice(2) : hexPrivateKey;
  const client = Client.forTestnet();
  client.setOperator(AccountId.fromString(accountId), PrivateKey.fromStringECDSA(cleanHex));
  return client;
}

export async function createHazardHcsTopic(
  accountId: string,
  hexPrivateKey: string,
  memo = 'Hazard Protocol — Agent Credit Default Swap Audit & Breach Watermark Log (hazard.hcs.v1)',
): Promise<{ topicId: string; transactionId: string; hashscanUrl: string }> {
  const client = createHederaTestnetClient(accountId, hexPrivateKey);
  try {
    // Open submit (no submitKey) so all 3 desks + external judges can submit messages signed by their own Hedera accounts.
    const txResponse = await new TopicCreateTransaction().setTopicMemo(memo).execute(client);
    const receipt = await txResponse.getReceipt(client);
    if (!receipt.topicId) throw new Error('TopicCreateTransaction succeeded without topicId');
    const topicId = receipt.topicId.toString();
    const transactionId = txResponse.transactionId.toString();
    return {
      topicId,
      transactionId,
      hashscanUrl: `https://hashscan.io/testnet/topic/${topicId}`,
    };
  } finally {
    client.close();
  }
}

async function waitForConsensusTimestamp(
  mirrorNodeUrl: string,
  topicId: string,
  sequenceNumber: number,
  maxWaitMs = 12_000,
): Promise<{ consensusTimestamp: string | null; consensusTimestampSec: number }> {
  const deadline = Date.now() + maxWaitMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${mirrorNodeUrl}/api/v1/topics/${topicId}/messages/${sequenceNumber}`);
      if (res.ok) {
        const j: any = await res.json();
        if (j?.consensus_timestamp) {
          const sec = Math.floor(Number(String(j.consensus_timestamp).split('.')[0]));
          return { consensusTimestamp: String(j.consensus_timestamp), consensusTimestampSec: sec };
        }
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 1200));
  }
  return { consensusTimestamp: null, consensusTimestampSec: Math.floor(Date.now() / 1000) };
}

export async function submitHcsMessage(
  accountId: string,
  hexPrivateKey: string,
  topicId: string,
  message: HcsMessageV1,
): Promise<HcsSubmitReceipt> {
  const serialized = JSON.stringify(message);
  const byteLen = Buffer.byteLength(serialized, 'utf8');
  if (byteLen > 1024) {
    throw new Error(`HCS message exceeds 1024-byte limit (${byteLen} bytes)`);
  }

  const interfaces = loadInterfaces();
  const mirrorNodeUrl: string = interfaces.networks.hederaTestnet.mirrorNodeUrl;

  const client = createHederaTestnetClient(accountId, hexPrivateKey);
  try {
    const txResponse = await new TopicMessageSubmitTransaction()
      .setTopicId(topicId)
      .setMessage(serialized)
      .execute(client);
    const receipt = await txResponse.getReceipt(client);
    const sequenceNumber = Number(receipt.topicSequenceNumber?.toString() ?? '0');
    const transactionId = txResponse.transactionId.toString();

    const { consensusTimestamp, consensusTimestampSec } = await waitForConsensusTimestamp(
      mirrorNodeUrl,
      topicId,
      sequenceNumber,
    );

    return {
      topicId,
      sequenceNumber,
      transactionId,
      consensusTimestamp,
      consensusTimestampSec,
      hashscanUrl: `https://hashscan.io/testnet/transaction/${transactionId}`,
    };
  } finally {
    client.close();
  }
}

export async function fetchHcsMessages(topicId: string, limit = 50): Promise<HcsDecodedMessage[]> {
  const interfaces = loadInterfaces();
  const mirrorNodeUrl: string = interfaces.networks.hederaTestnet.mirrorNodeUrl;
  const res = await fetch(
    `${mirrorNodeUrl}/api/v1/topics/${topicId}/messages?limit=${limit}&order=desc`,
  );
  if (!res.ok) {
    throw new Error(`Mirror Node HCS fetch failed (${res.status}) for topic ${topicId}`);
  }
  const body: any = await res.json();
  const out: HcsDecodedMessage[] = [];
  for (const m of body?.messages ?? []) {
    try {
      const raw = Buffer.from(m.message, 'base64').toString('utf8');
      const payload = JSON.parse(raw) as HcsMessageV1;
      if (payload?.v !== 'hazard.hcs.v1') continue;
      const ts = String(m.consensus_timestamp);
      out.push({
        sequenceNumber: Number(m.sequence_number),
        consensusTimestamp: ts,
        consensusTimestampSec: Math.floor(Number(ts.split('.')[0])),
        payerAccountId: m.payer_account_id,
        payload,
      });
    } catch {}
  }
  return out;
}
