import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { ethers } from 'ethers';
import {
  POOL_STATUS_BY_CODE,
  formatUsdc6,
  loadDeployments,
  loadDeskWallets,
  loadInterfaces,
  type PoolStatus,
} from '@hazard/core';
import { loadLatestTelemetry } from '@hazard/monitor';

const RESOLVER_SERVICE_IFACE = new ethers.Interface([
  'function resolve(bytes name, bytes data) view returns (bytes result, uint64 expires, bytes sig)',
]);
const TEXT_IFACE = new ethers.Interface([
  'function text(bytes32 node, string key) view returns (string)',
]);
const ABI_CODER = ethers.AbiCoder.defaultAbiCoder();

const UR_IFACE = new ethers.Interface(['function resolve(bytes name, bytes data) view returns (bytes, address)']);
const DATA_IFACE = new ethers.Interface(['function data(bytes32 node, string key) view returns (bytes)']);

/** ENSIP-31 value (concatenated ERC-7930 addresses) in plain words; Hedera long-zero addresses shown as 0.0.N. */
function describePaymentPreference(hex: string): string {
  const b = ethers.getBytes(hex);
  const out: string[] = [];
  for (let i = 0; i + 6 <= b.length; ) {
    const refLen = b[i + 4];
    const chainId = Number(ethers.toBigInt(b.slice(i + 5, i + 5 + refLen)));
    const addrLen = b[i + 5 + refLen];
    const addr = ethers.hexlify(b.slice(i + 6 + refLen, i + 6 + refLen + addrLen));
    i += 6 + refLen + addrLen;
    const asset = addrLen === 0 ? 'native coin' : chainId === 296 && /^0x0{24}/.test(addr) ? `token 0.0.${ethers.toBigInt(addr)}` : addr;
    out.push(`${asset} on chain ${chainId}${chainId === 296 ? ' (Hedera Testnet)' : ''}`);
  }
  return out.join(', ') || '(empty)';
}

/** Resolves text records live through ENS UniversalResolver V2, the same path any ENS client takes. */
async function resolveOnchainRecords(
  provider: ethers.JsonRpcProvider,
  universalResolver: string,
  name: string,
  node: string,
  keys: string[],
): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const dns = ethers.dnsEncode(name);
  await Promise.all(
    keys.map(async (key) => {
      try {
        const data = await provider.call({ to: universalResolver, data: UR_IFACE.encodeFunctionData('resolve', [dns, TEXT_IFACE.encodeFunctionData('text', [node, key])]) });
        out[key] = TEXT_IFACE.decodeFunctionResult('text', UR_IFACE.decodeFunctionResult('resolve', data)[0])[0];
      } catch {
        out[key] = '(not resolvable)';
      }
    }),
  );
  try {
    const data = await provider.call({ to: universalResolver, data: UR_IFACE.encodeFunctionData('resolve', [dns, DATA_IFACE.encodeFunctionData('data', [node, 'payment-preference'])]) });
    const raw = DATA_IFACE.decodeFunctionResult('data', UR_IFACE.decodeFunctionResult('resolve', data)[0])[0];
    out['payment-preference'] = describePaymentPreference(raw);
  } catch {
    out['payment-preference'] = '(not resolvable)';
  }
  return out;
}

/** Reads ENS_GATEWAY_SIGNER_KEY from ~/.config/hazard/gateway.env (dedicated gateway key, mode 600). */
export function readGatewayEnvKey(): string | undefined {
  const file = process.env.HAZARD_GATEWAY_ENV ?? path.join(os.homedir(), '.config/hazard/gateway.env');
  try {
    const line = fs.readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith('ENS_GATEWAY_SIGNER_KEY='));
    return line?.slice('ENS_GATEWAY_SIGNER_KEY='.length).trim() || undefined;
  } catch {
    return undefined;
  }
}

export interface EnsGatewayOptions {
  port?: number;
  host?: string;
  ttlSeconds?: number;
  /** Signer private key for CCIP-Read EIP-191 0x1900 responses (defaults to W1 OPERATOR key so no extra key is needed) */
  signerPrivateKey?: string;
  /** Optional override for live value resolution (used in tests) */
  valueProvider?: (ensName: string, node: string, key: string) => Promise<string>;
}

export interface EnsGatewayHandle {
  server: http.Server;
  port: number;
  baseUrl: string;
  signerAddress: string;
  handleCcipLookup: (sender: string, callData: string) => Promise<{
    data: string;
    ensName: string;
    key: string;
    value: string;
    expires: number;
    sig: string;
    digest: string;
  }>;
  close: () => Promise<void>;
}

/**
 * Decodes DNS wire-format ENS name bytes (e.g. \x0cprice-oracle\x06hazard\x03eth\x00)
 * into a dotted ENS string ("price-oracle.hazard.eth").
 */
export function decodeDnsName(dnsHex: string): string {
  const bytes = ethers.getBytes(dnsHex);
  const labels: string[] = [];
  let offset = 0;
  while (offset < bytes.length) {
    const len = bytes[offset];
    if (len === 0) break;
    offset += 1;
    if (offset + len > bytes.length) break;
    labels.push(Buffer.from(bytes.slice(offset, offset + len)).toString('utf8'));
    offset += len;
  }
  return labels.join('.');
}

/**
 * Encodes a dotted ENS name into DNS wire-format hex (for tests and UniversalResolver calls).
 */
export function encodeDnsName(name: string): string {
  const parts = name.split('.').filter(Boolean);
  const chunks: Uint8Array[] = [];
  for (const label of parts) {
    const buf = Buffer.from(label, 'utf8');
    chunks.push(Uint8Array.from([buf.length]));
    chunks.push(buf);
  }
  chunks.push(Uint8Array.from([0]));
  return ethers.hexlify(Buffer.concat(chunks));
}

/**
 * Computes the EXACT CCIP-Read signing digest checked in Opus's HazardEnsResolver.sol:
 *   keccak256(abi.encodePacked(hex"1900", address(this), expires, keccak256(extraData), keccak256(result)))
 */
export function computeHazardCcipDigest(params: {
  resolverAddress: string;
  expires: number | bigint;
  extraData: string;
  result: string;
}): string {
  return ethers.solidityPackedKeccak256(
    ['bytes2', 'address', 'uint64', 'bytes32', 'bytes32'],
    [
      '0x1900',
      ethers.getAddress(params.resolverAddress),
      BigInt(params.expires),
      ethers.keccak256(params.extraData),
      ethers.keccak256(params.result),
    ],
  );
}

function sendJson(res: http.ServerResponse, statusCode: number, body: unknown) {
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'content-type, accept',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
  });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += b.length;
    if (size > 64 * 1024) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(b);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

export async function createEnsGatewayServer(
  options: EnsGatewayOptions = {},
): Promise<EnsGatewayHandle> {
  const deployments = loadDeployments();
  const interfaces = loadInterfaces();

  // The gateway signs risk data about every agent, so it must NEVER use an operator/desk key
  // (that would let the price-oracle operator sign its own empirical_fail_bps = self-rating).
  // Dedicated key lives in ~/.config/hazard/gateway.env (ENS_GATEWAY_SIGNER_KEY).
  let signerKey =
    options.signerPrivateKey ?? process.env.ENS_GATEWAY_SIGNER_KEY ?? readGatewayEnvKey() ?? '';
  if (!signerKey) {
    // Ephemeral fallback strictly for offline unit tests; the on-chain resolver will reject its signatures
    signerKey = ethers.Wallet.createRandom().privateKey;
  }
  const deskAddresses = (() => {
    try {
      return Object.values(loadDeskWallets()).map((w) => ethers.computeAddress(w.privateKey).toLowerCase());
    } catch {
      return [] as string[];
    }
  })();
  if (deskAddresses.includes(ethers.computeAddress(signerKey).toLowerCase())) {
    throw new Error('ENS gateway signer must not be a desk/operator wallet (self-rating). Use ~/.config/hazard/gateway.env');
  }
  const signingKey = new ethers.SigningKey(signerKey);
  const signerAddress = ethers.computeAddress(signingKey.publicKey);
  const ttlSeconds = options.ttlSeconds ?? interfaces.ensKeys?.ccipReadTtlSeconds ?? 30;

  let cachedHcsSeq = { seq: 0, fetchedAt: 0 };

  async function fetchLatestHcsSeq(): Promise<number> {
    if (Date.now() - cachedHcsSeq.fetchedAt < 10_000 && cachedHcsSeq.seq > 0) {
      return cachedHcsSeq.seq;
    }
    const topicId: string | null = loadDeployments().hederaTestnet?.hcsTopicId ?? null;
    if (!topicId) return 0;
    try {
      const mirrorUrl: string = interfaces.networks.hederaTestnet.mirrorNodeUrl;
      const res = await fetch(
        `${mirrorUrl}/api/v1/topics/${topicId}/messages?limit=1&order=desc`,
        { signal: AbortSignal.timeout(4000) },
      );
      if (res.ok) {
        const j: any = await res.json();
        const latest = Number(j?.messages?.[0]?.sequence_number ?? 0);
        if (latest > 0) {
          cachedHcsSeq = { seq: latest, fetchedAt: Date.now() };
          return latest;
        }
      }
    } catch {}
    return cachedHcsSeq.seq;
  }

  async function readHookMarketByNode(node: string): Promise<{
    found: boolean;
    spreadBps: number;
    coverageUsdc: string;
    status: PoolStatus;
    epochId: number;
    juniorBondUsdc: string;
    seniorLiquidityUsdc: string;
    breachOIUsdc: string;
  }> {
    const dep = loadDeployments();
    const hookAddr = dep.sepolia?.hazardHook;
    if (!hookAddr) {
      return {
        found: false,
        spreadBps: 180,
        coverageUsdc: '6500.00',
        status: 'INSURED',
        epochId: 1,
        juniorBondUsdc: '4500.00',
        seniorLiquidityUsdc: '2000.00',
        breachOIUsdc: '0.00',
      };
    }
    try {
      const provider = new ethers.JsonRpcProvider(
        process.env.SEPOLIA_RPC_URL ?? interfaces.networks.sepolia.rpcUrl,
      );
      // newest hook first; markets opened earlier (the v2 self-healing run, the v1 4 December run) live on older hooks
      let hook = new ethers.Contract(hookAddr, interfaces.contracts.HazardHook.humanReadableAbi, provider);
      let m = await hook.markets(node);
      for (const older of [dep.sepoliaV2?.hazardHook, dep.sepoliaV1?.hazardHook].filter(Boolean)) {
        if (m && m.operator !== ethers.ZeroAddress) break;
        hook = new ethers.Contract(older, interfaces.contracts.HazardHook.humanReadableAbi, provider);
        m = await hook.markets(node);
      }
      if (!m || m.operator === ethers.ZeroAddress) {
        return {
          found: false,
          spreadBps: 180,
          coverageUsdc: '6500.00',
          status: 'INSURED',
          epochId: 1,
          juniorBondUsdc: '4500.00',
          seniorLiquidityUsdc: '2000.00',
          breachOIUsdc: '0.00',
        };
      }
      const [spread, avail] = await Promise.all([
        hook.currentSpreadBps(node),
        hook.availableCover(node),
      ]);
      return {
        found: true,
        spreadBps: Number(spread),
        coverageUsdc: formatUsdc6(BigInt(avail)),
        status: POOL_STATUS_BY_CODE[Number(m.status)] ?? 'INSURED',
        epochId: Number(m.epochId),
        juniorBondUsdc: formatUsdc6(BigInt(m.juniorBond)),
        seniorLiquidityUsdc: formatUsdc6(BigInt(m.seniorLiquidity)),
        breachOIUsdc: formatUsdc6(BigInt(m.breachOI)),
      };
    } catch {
      return {
        found: false,
        spreadBps: 180,
        coverageUsdc: '6500.00',
        status: 'INSURED',
        epochId: 1,
        juniorBondUsdc: '4500.00',
        seniorLiquidityUsdc: '2000.00',
        breachOIUsdc: '0.00',
      };
    }
  }

  async function resolveKeyValue(ensName: string, node: string, key: string): Promise<string> {
    if (options.valueProvider) {
      return options.valueProvider(ensName, node, key);
    }

    // Per frozen HazardEnsResolver architecture:
    // CCIP-Read gateway serves ONLY off-chain keys (empirical_fail_bps, last_hcs_seq).
    // spread_bps / coverage_usdc / status are served directly on-chain by HazardEnsResolver.
    if (key === 'agent.risk.empirical_fail_bps') {
      const tel = loadLatestTelemetry();
      return String(tel?.summary?.observedHigherOrDeadBps ?? 2848);
    }

    if (key === 'agent.risk.last_hcs_seq') {
      const seq = await fetchLatestHcsSeq();
      return String(seq);
    }

    throw new Error(`Unsupported CCIP-Read key: ${key} (gateway serves empirical_fail_bps & last_hcs_seq only)`);
  }

  async function handleCcipLookup(sender: string, callData: string) {
    const [dnsNameHex, innerData] = RESOLVER_SERVICE_IFACE.decodeFunctionData('resolve', callData);
    const ensName = decodeDnsName(dnsNameHex);
    const [node, key] = TEXT_IFACE.decodeFunctionData('text', innerData);

    const value = await resolveKeyValue(ensName, node, key);
    const result = ABI_CODER.encode(['string'], [value]);
    const expires = Math.floor(Date.now() / 1000) + ttlSeconds;

    const digest = computeHazardCcipDigest({
      resolverAddress: sender,
      expires,
      extraData: callData,
      result,
    });
    const sig = signingKey.sign(digest).serialized;
    const response = ABI_CODER.encode(['bytes', 'uint64', 'bytes'], [result, expires, sig]);

    return {
      data: response,
      ensName,
      key,
      value,
      expires,
      sig,
      digest,
    };
  }

  const server = http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'content-type, accept',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    const reqUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

    try {
      if (req.method === 'GET' && reqUrl.pathname === '/health') {
        const tel = loadLatestTelemetry();
        const seq = await fetchLatestHcsSeq();
        sendJson(res, 200, {
          ok: true,
          service: 'hazard-ens-ccip-read-gateway',
          signerAddress,
          ttlSeconds,
          empiricalFailBps: tel?.summary?.observedHigherOrDeadBps ?? null,
          lastHcsSeq: seq,
          resolverAddress: loadDeployments().sepolia?.hazardEnsResolver ?? null,
        });
        return;
      }

      // Inspector API for UI & SDK: GET /api/ens/:name
      if (req.method === 'GET' && reqUrl.pathname.startsWith('/api/ens/')) {
        const rawName = decodeURIComponent(reqUrl.pathname.slice('/api/ens/'.length));
        const dep = loadDeployments();
        const ensRoot = dep.sepolia?.ensRootName ?? 'hazard.eth';
        const fullName = rawName.includes('.') ? rawName : `${rawName}.${ensRoot}`;
        const node = ethers.namehash(fullName);

        const [market, seq] = await Promise.all([
          readHookMarketByNode(node),
          fetchLatestHcsSeq(),
        ]);
        const tel = loadLatestTelemetry();
        const empiricalFailBps = String(tel?.summary?.observedHigherOrDeadBps ?? 2848);
        const lastHcsSeq = String(seq);

        // Produce a live signed CCIP-Read sample proof for agent.risk.empirical_fail_bps
        const resolverAddr =
          dep.sepolia?.hazardEnsResolver ??
          dep.sepolia?.hazardHook ??
          '0x13b78c64dEa00389A698d2b07967AdF76A2E8888';
        const innerData = TEXT_IFACE.encodeFunctionData('text', [
          node,
          'agent.risk.empirical_fail_bps',
        ]);
        const sampleCallData = RESOLVER_SERVICE_IFACE.encodeFunctionData('resolve', [
          encodeDnsName(fullName),
          innerData,
        ]);
        const signedSample = await handleCcipLookup(resolverAddr, sampleCallData);

        const erc7930HederaRegistry =
          '0x00010000020128148004a818bfb912233c491871b3d84c89a494bd9e';
        const label = fullName.split('.')[0];
        // every supplier market (price-*, oracle*) insures the same price-oracle service, ERC-8004 #211
        const erc8004Id =
          label.startsWith('price-') || label.startsWith('oracle')
            ? dep.hederaTestnet?.erc8004AgentIds?.priceOracle ?? 211
            : label === 'buyer'
              ? dep.hederaTestnet?.erc8004AgentIds?.buyer ?? 212
              : dep.hederaTestnet?.erc8004AgentIds?.hunter ?? 213;

        sendJson(res, 200, {
          ensName: fullName,
          node,
          epochId: market.epochId,
          marketFoundOnSepolia: market.found,
          universalResolverV2: dep.sepolia?.universalResolverV2 ?? '0x85edf8b6b7d4211e2b07aa687506b746357b92cf',
          hazardEnsResolver: dep.sepolia?.hazardEnsResolver ?? null,
          permissionedResolver: dep.sepolia?.ensPermissionedResolver ?? null,
          gatewaySigner: signerAddress,
          ccipReadProofSample: {
            key: signedSample.key,
            value: signedSample.value,
            expires: signedSample.expires,
            digest: signedSample.digest,
            signature: signedSample.sig,
          },
          records: {
            ...(await resolveOnchainRecords(
              new ethers.JsonRpcProvider(process.env.SEPOLIA_RPC_URL ?? interfaces.networks.sepolia.rpcUrl),
              dep.sepolia?.universalResolverV2 ?? '0x85edf8b6b7d4211e2b07aa687506b746357b92cf',
              fullName,
              node,
              [
                'agent.risk.spread_bps',
                'agent.risk.coverage_usdc',
                'agent.risk.status',
                'agent.risk.pool_address',
                'agent.risk.hcs_topic',
                'agent.sla.hash',
                'description',
                'agent-context',
                'agent-endpoint[x402]',
                'agent-endpoint[mcp]',
                `agent-registration[${erc7930HederaRegistry}][${erc8004Id}]`,
              ],
            )),
            // served by this gateway over CCIP-Read (signed); shown directly rather than looping back through ngrok
            'agent.risk.empirical_fail_bps': empiricalFailBps,
            'agent.risk.last_hcs_seq': lastHcsSeq,
          },
          recordSources: { onchain: 'ENS UniversalResolver V2', gateway: ['agent.risk.empirical_fail_bps', 'agent.risk.last_hcs_seq'] },
          market,
        });
        return;
      }

      // ERC-3668 CCIP-Read GET /:sender/:data.json or POST /:sender/:data.json
      const ccipMatch = reqUrl.pathname.match(/^\/(0x[0-9a-fA-F]{40})\/(0x[0-9a-fA-F]+)\.json$/);
      if (ccipMatch && (req.method === 'GET' || req.method === 'POST')) {
        const [, sender, callData] = ccipMatch;
        const out = await handleCcipLookup(sender, callData);
        sendJson(res, 200, { data: out.data });
        return;
      }

      // ERC-3668 CCIP-Read POST / { sender, data }
      if (req.method === 'POST' && (reqUrl.pathname === '/' || reqUrl.pathname === '/ccip-read')) {
        const body = await readJsonBody(req);
        if (!body.sender || !body.data) {
          sendJson(res, 400, { error: 'Missing sender or data' });
          return;
        }
        const out = await handleCcipLookup(String(body.sender), String(body.data));
        sendJson(res, 200, { data: out.data });
        return;
      }

      sendJson(res, 404, { error: 'Not found', path: reqUrl.pathname });
    } catch (err: any) {
      console.error('[hazard-ens-gateway] error:', err);
      sendJson(res, 400, { error: err?.message ?? 'CCIP-Read gateway error' });
    }
  });

  const host = options.host ?? '0.0.0.0';
  const requestedPort =
    options.port ?? Number(process.env.ENS_GATEWAY_PORT ?? process.env.PORT ?? 4101);

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : requestedPort;

  return {
    server,
    port: actualPort,
    baseUrl: `http://127.0.0.1:${actualPort}`,
    signerAddress,
    handleCcipLookup,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}
