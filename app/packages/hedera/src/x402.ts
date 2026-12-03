import { x402Client } from '@x402/core/client';
import {
  HTTPFacilitatorClient,
  x402ResourceServer,
} from '@x402/core/server';
import {
  x402HTTPClient,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
  decodePaymentSignatureHeader,
  decodePaymentResponseHeader,
} from '@x402/core/http';
import {
  PrivateKey,
  createClientHederaSigner,
  HEDERA_TESTNET_CAIP2,
  HEDERA_TESTNET_USDC,
  HEDERA_USDC_DECIMALS,
} from '@x402/hedera';
import { ExactHederaScheme as ExactHederaClientScheme } from '@x402/hedera/exact/client';
import { ExactHederaScheme as ExactHederaServerScheme } from '@x402/hedera/exact/server';
import type { Network, PaymentRequirements } from '@x402/core/types';
import { loadInterfaces } from '@hazard/core';

export const HAZARD_X402_NETWORK = HEDERA_TESTNET_CAIP2 as Network;
export const HAZARD_X402_USDC_ASSET = HEDERA_TESTNET_USDC; // "0.0.429274" verified live!

export interface HederaX402ServerHandle {
  server: x402ResourceServer;
  facilitatorUrl: string;
  buildRequirements: (opts: {
    payTo: string;
    amountAtomicUsdc: string;
    resourceUrl: string;
    description: string;
  }) => Promise<PaymentRequirements>;
  encodeChallengeHeader: (req: PaymentRequirements, resourceUrl: string, description: string) => string;
  buildChallengeBody: (req: PaymentRequirements, resourceUrl: string, description: string) => Record<string, unknown>;
  verifyAndSettle: (
    paymentSignatureHeader: string,
    requirements: PaymentRequirements,
  ) => Promise<{
    ok: boolean;
    txId?: string;
    payer?: string;
    responseHeader?: string;
    errorReason?: string;
  }>;
}

/**
 * Creates a Hedera x402 resource server backed by the hosted Blocky402 testnet facilitator
 * and Circle USDC 0.0.429274 (Rule 4: never build a self-hosted facilitator or switch to native HBAR).
 */
export async function createHederaX402Server(
  facilitatorUrl?: string,
): Promise<HederaX402ServerHandle> {
  const interfaces = loadInterfaces();
  const url = facilitatorUrl ?? interfaces.networks.hederaTestnet.blocky402FacilitatorUrl;

  const facilitator = new HTTPFacilitatorClient({ url });
  const hederaScheme = new ExactHederaServerScheme({
    defaultAssets: {
      [HAZARD_X402_NETWORK]: {
        asset: HAZARD_X402_USDC_ASSET,
        decimals: HEDERA_USDC_DECIMALS,
      },
    },
  });

  const server = new x402ResourceServer(facilitator).register(HAZARD_X402_NETWORK, hederaScheme);
  await server.initialize();

  const buildRequirements = async (opts: {
    payTo: string;
    amountAtomicUsdc: string;
    resourceUrl: string;
    description: string;
  }): Promise<PaymentRequirements> => {
    const built = await server.buildPaymentRequirements({
      scheme: 'exact',
      network: HAZARD_X402_NETWORK,
      payTo: opts.payTo,
      price: {
        asset: HAZARD_X402_USDC_ASSET,
        amount: opts.amountAtomicUsdc,
        extra: { assetTransferMethod: 'cryptoTransfer' },
      },
      maxTimeoutSeconds: 120,
    });
    if (!built || built.length === 0) {
      throw new Error('Failed to build Hedera x402 payment requirements from Blocky402');
    }
    return built[0];
  };

  const buildChallengeBody = (
    req: PaymentRequirements,
    resourceUrl: string,
    description: string,
  ) => ({
    x402Version: 2,
    error: 'Payment required',
    resource: { url: resourceUrl, description, mimeType: 'application/json' },
    accepts: [req],
  });

  const encodeChallengeHeader = (
    req: PaymentRequirements,
    resourceUrl: string,
    description: string,
  ) => encodePaymentRequiredHeader(buildChallengeBody(req, resourceUrl, description) as any);

  const verifyAndSettle = async (
    paymentSignatureHeader: string,
    requirements: PaymentRequirements,
  ) => {
    const payload = decodePaymentSignatureHeader(paymentSignatureHeader);
    const verification = await server.verifyPayment(payload, requirements);
    if (!verification.isValid) {
      return {
        ok: false,
        errorReason: verification.invalidReason || 'payment_verification_failed',
      };
    }
    const settlement = await server.settlePayment(payload, requirements);
    if (!settlement.success) {
      return {
        ok: false,
        errorReason: settlement.errorReason || 'payment_settlement_failed',
      };
    }
    return {
      ok: true,
      txId: settlement.transaction,
      payer: settlement.payer ?? verification.payer,
      responseHeader: encodePaymentResponseHeader(settlement),
    };
  };

  return {
    server,
    facilitatorUrl: url,
    buildRequirements,
    encodeChallengeHeader,
    buildChallengeBody,
    verifyAndSettle,
  };
}

export interface HederaX402PaidFetchResult<T = unknown> {
  status: number;
  body: T;
  rawText: string;
  txId?: string;
  payer?: string;
  paymentHeadersSent?: Record<string, string>;
  offeredRequirements?: PaymentRequirements;
}

export interface PaidTransportResponse {
  status: number;
  rawText: string;
  headers?: Record<string, string>;
  zkProof?: unknown;
}

/**
 * Executes a paid HTTP request against a Hedera x402 endpoint using Circle USDC 0.0.429274.
 * Supports optional custom paid-request transport (so hazard.fetch() can pipe the signed
 * PAYMENT-SIGNATURE header straight into Reclaim zkFetch secretOptions.headers when target is HTTPS).
 */
export async function executeHederaX402Fetch<T = unknown>(params: {
  url: string;
  payerAccountId: string;
  payerHexPrivateKey: string;
  extraHeaders?: Record<string, string>;
  onChallenge?: (req: PaymentRequirements) => void;
  paidTransport?: (
    url: string,
    publicHeaders: Record<string, string>,
    secretPaymentHeaders: Record<string, string>,
  ) => Promise<PaidTransportResponse>;
}): Promise<HederaX402PaidFetchResult<T> & { zkProof?: unknown }> {
  const cleanHex = params.payerHexPrivateKey.startsWith('0x')
    ? params.payerHexPrivateKey.slice(2)
    : params.payerHexPrivateKey;
  const signer = createClientHederaSigner(
    params.payerAccountId,
    PrivateKey.fromStringECDSA(cleanHex),
    { network: HAZARD_X402_NETWORK },
  );
  const httpClient = new x402HTTPClient(
    new x402Client().register(HAZARD_X402_NETWORK, new ExactHederaClientScheme(signer)),
  );

  const publicHeaders: Record<string, string> = {
    accept: 'application/json',
    ...(params.extraHeaders ?? {}),
  };

  const first = await fetch(params.url, {
    method: 'GET',
    headers: publicHeaders,
  });

  if (first.status !== 402) {
    const rawText = await first.text();
    let body: any = rawText;
    try {
      body = JSON.parse(rawText);
    } catch {}
    return { status: first.status, body, rawText };
  }

  const firstJson = await first.clone().json().catch(() => undefined);
  const paymentRequired = httpClient.getPaymentRequiredResponse(
    (name: string) => first.headers.get(name),
    firstJson,
  );
  const selected = paymentRequired.accepts?.[0];
  if (selected && params.onChallenge) {
    params.onChallenge(selected);
  }

  const payload = await httpClient.createPaymentPayload(paymentRequired);
  const paymentHeaders = httpClient.encodePaymentSignatureHeader(payload);

  let paidStatus = 0;
  let rawText = '';
  let respHeader: string | null = null;
  let zkProof: unknown;

  if (params.paidTransport) {
    const res = await params.paidTransport(params.url, publicHeaders, paymentHeaders);
    paidStatus = res.status;
    rawText = res.rawText;
    zkProof = res.zkProof;
    if (res.headers) {
      const lower = Object.fromEntries(
        Object.entries(res.headers).map(([k, v]) => [k.toLowerCase(), v]),
      );
      respHeader = lower['payment-response'] ?? lower['x-payment-response'] ?? null;
    }
  } else {
    const paid = await fetch(params.url, {
      method: 'GET',
      headers: {
        ...publicHeaders,
        ...paymentHeaders,
      },
    });
    paidStatus = paid.status;
    rawText = await paid.text();
    respHeader = paid.headers.get('payment-response') || paid.headers.get('x-payment-response');
  }

  let body: any = rawText;
  try {
    body = JSON.parse(rawText);
  } catch {}

  let txId: string | undefined;
  let payer: string | undefined;
  if (respHeader) {
    try {
      const settled = decodePaymentResponseHeader(respHeader);
      txId = settled.transaction;
      payer = settled.payer;
    } catch {}
  }

  return {
    status: paidStatus,
    body,
    rawText,
    txId,
    payer,
    paymentHeadersSent: paymentHeaders,
    offeredRequirements: selected,
    zkProof,
  };
}
