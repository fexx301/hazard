import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DeskWalletConfig } from './types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// app/packages/core/src -> repo root is 4 levels up
export const REPO_ROOT = path.resolve(__dirname, '../../../../');
export const SHARED_DIR = path.join(REPO_ROOT, 'shared');
export const INTERFACES_PATH = path.join(SHARED_DIR, 'interfaces.json');
export const DEPLOYMENTS_PATH = path.join(SHARED_DIR, 'deployments.json');

export function loadInterfaces(): Record<string, any> {
  return JSON.parse(fs.readFileSync(INTERFACES_PATH, 'utf8'));
}

export function loadDeployments(): Record<string, any> {
  return JSON.parse(fs.readFileSync(DEPLOYMENTS_PATH, 'utf8'));
}

export function parseEnvFile(filePath: string): Record<string, string> {
  const map: Record<string, string> = {};
  if (!fs.existsSync(filePath)) return map;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split('\n')) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
    map[key] = val;
  }
  return map;
}

/**
 * Loads ONLY Builder B (Neon) desk wallets W1-W4 from ~/.config/hazard/desks.env.
 * Deliberately refuses to read DEPLOYER_PRIVATE_KEY or wallets.env to enforce
 * Two-Builder key isolation.
 */
export function loadDeskWallets(
  desksEnvPath = process.env.HAZARD_DESKS_ENV ?? path.join(os.homedir(), '.config/hazard/desks.env'),
): Record<'OPERATOR' | 'BUYER_LP' | 'HUNTER' | 'MARKET_MOVER', DeskWalletConfig> {
  const normalized = path.resolve(desksEnvPath);
  if (path.basename(normalized) === 'deployer.env' || path.basename(normalized) === 'wallets.env') {
    throw new Error('Builder B (Neon) must load desks.env only — never deployer.env or wallets.env');
  }
  const env = parseEnvFile(normalized);
  const deployments = loadDeployments();

  const build = (
    role: 'OPERATOR' | 'BUYER_LP' | 'HUNTER' | 'MARKET_MOVER',
    depKey: 'w1Operator' | 'w2BuyerLp' | 'w3Hunter' | 'w4MarketMover',
  ): DeskWalletConfig => {
    const evmAddress = env[`${role}_ADDRESS`] || deployments.wallets[depKey].evmAddress;
    const privateKey = env[`${role}_PRIVATE_KEY`] || '';
    const hederaAccountId = deployments.wallets[depKey].hederaAccountId;
    if (!privateKey) {
      throw new Error(`Missing ${role}_PRIVATE_KEY in ${normalized}`);
    }
    return { role, evmAddress, privateKey, hederaAccountId };
  };

  return {
    OPERATOR: build('OPERATOR', 'w1Operator'),
    BUYER_LP: build('BUYER_LP', 'w2BuyerLp'),
    HUNTER: build('HUNTER', 'w3Hunter'),
    MARKET_MOVER: build('MARKET_MOVER', 'w4MarketMover'),
  };
}

/**
 * Loads Reclaim org token from RECLAIM_ORG_TOKEN env var, ~/.config/hazard/reclaim.env,
 * or the H3 temp env file, without ever logging it.
 */
export function loadReclaimOrgToken(): string | undefined {
  if (process.env.RECLAIM_ORG_TOKEN) return process.env.RECLAIM_ORG_TOKEN.trim();
  const candidates = [
    path.join(os.homedir(), '.config/hazard/reclaim.env'),
    '/tmp/reclaim-h3-check/.reclaim_h3.env',
  ];
  for (const p of candidates) {
    const parsed = parseEnvFile(p);
    if (parsed.RECLAIM_ORG_TOKEN) return parsed.RECLAIM_ORG_TOKEN;
    if (parsed.RECLAIM_ORG_SECRET) return parsed.RECLAIM_ORG_SECRET;
  }
  return undefined;
}
