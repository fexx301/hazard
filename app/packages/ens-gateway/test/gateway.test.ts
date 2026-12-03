import test from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import {
  computeHazardCcipDigest,
  createEnsGatewayServer,
  decodeDnsName,
  encodeDnsName,
} from '../src/gateway.js';

const RESOLVER_SERVICE_IFACE = new ethers.Interface([
  'function resolve(bytes name, bytes data) view returns (bytes result, uint64 expires, bytes sig)',
]);
const TEXT_IFACE = new ethers.Interface([
  'function text(bytes32 node, string key) view returns (string)',
]);
const ABI_CODER = ethers.AbiCoder.defaultAbiCoder();

test('DNS wire encoding round-trips ENS names cleanly', () => {
  const encoded = encodeDnsName('price-oracle.hazard.eth');
  assert.equal(decodeDnsName(encoded), 'price-oracle.hazard.eth');
});

test('ERC-3668 CCIP-Read gateway produces exact EIP-191 0x1900 signature verified by HazardEnsResolver.resolveWithProof', async () => {
  const testWallet = ethers.Wallet.createRandom();
  const resolverAddr = '0x13b78c64dEa00389A698d2b07967AdF76A2E8888';

  const gw = await createEnsGatewayServer({
    port: 0,
    signerPrivateKey: testWallet.privateKey,
    ttlSeconds: 30,
    valueProvider: async (_ensName, _node, key) => {
      if (key === 'agent.risk.empirical_fail_bps') return '2848';
      if (key === 'agent.risk.last_hcs_seq') return '42';
      return '';
    },
  });

  try {
    const ensName = 'price-oracle.hazard.eth';
    const node = ethers.namehash(ensName);
    const inner = TEXT_IFACE.encodeFunctionData('text', [node, 'agent.risk.empirical_fail_bps']);
    const callData = RESOLVER_SERVICE_IFACE.encodeFunctionData('resolve', [
      encodeDnsName(ensName),
      inner,
    ]);

    const res = await fetch(`${gw.baseUrl}/${resolverAddr}/${callData}.json`);
    assert.equal(res.status, 200);
    const json: any = await res.json();
    assert.ok(typeof json.data === 'string' && json.data.startsWith('0x'));

    // Mirror HazardEnsResolver.resolveWithProof(response, extraData) exact verification
    const [resultBytes, expires, sig] = ABI_CODER.decode(['bytes', 'uint64', 'bytes'], json.data);
    assert.ok(Number(expires) > Math.floor(Date.now() / 1000));

    const digest = computeHazardCcipDigest({
      resolverAddress: resolverAddr,
      expires,
      extraData: callData,
      result: resultBytes,
    });
    const recovered = ethers.recoverAddress(digest, sig);
    assert.equal(recovered.toLowerCase(), testWallet.address.toLowerCase());

    const [decodedValue] = ABI_CODER.decode(['string'], resultBytes);
    assert.equal(decodedValue, '2848');
  } finally {
    await gw.close();
  }
});
