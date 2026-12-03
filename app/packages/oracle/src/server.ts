import { createOracleServer } from './app.js';

const port = Number(process.env.ORACLE_PORT ?? process.env.PORT ?? 4102);
const handle = await createOracleServer({
  port,
  publicBaseUrl: process.env.ORACLE_PUBLIC_URL,
});

console.log(
  `[hazard-oracle] Listening on ${handle.baseUrl} | payee=${handle.getState().payTo} | SLA=$0.01 USDC (0.0.429274)`,
);

const shutdown = async () => {
  await handle.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
