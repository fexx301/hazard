import { createEnsGatewayServer } from './gateway.js';

const port = Number(process.env.ENS_GATEWAY_PORT ?? process.env.PORT ?? 4101);
const handle = await createEnsGatewayServer({ port });

console.log(
  `[hazard-ens-gateway] Listening on ${handle.baseUrl} | CCIP-Read signer=${handle.signerAddress}`,
);

const shutdown = async () => {
  await handle.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
