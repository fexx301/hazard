// Build the publishable npm packages: hazard-sdk (hazard.fetch + risk reads) and hazard-mcp (stdio MCP server, `npx`).
// Each is one ESM bundle: our workspace packages and shared/*.json (contract ABIs, live addresses) are inlined,
// real npm libraries stay external and are listed as dependencies at the versions installed here.
// Usage: SCOPE=@yourname node scripts/build-npm.mjs   -> dist/npm/{hazard-sdk,hazard-mcp}, ready for `npm pack` / `npm publish`
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';

const APP = path.resolve(import.meta.dirname, '..');
const ROOT = path.resolve(APP, '..');
const SCOPE = process.env.SCOPE;
if (!SCOPE?.startsWith('@')) throw new Error('set SCOPE=@your-npm-username');
const VERSION = process.env.VERSION ?? '0.1.0';
const OUT = path.join(APP, 'dist/npm');
const shared = (f) => fs.readFileSync(path.join(ROOT, 'shared', f), 'utf8');

// core/src/config.ts reads shared/*.json by repo path; an installed package has no repo, so inline both files
const inlineShared = {
  name: 'inline-shared',
  setup(b) {
    b.onLoad({ filter: /core[\\/]src[\\/]config\.ts$/ }, (args) => {
      let src = fs.readFileSync(args.path, 'utf8');
      for (const [p, f] of [['INTERFACES_PATH', 'interfaces.json'], ['DEPLOYMENTS_PATH', 'deployments.json']]) {
        const call = `JSON.parse(fs.readFileSync(${p}, 'utf8'))`;
        if (!src.includes(call)) throw new Error(`config.ts changed: ${call} not found`);
        src = src.replace(call, `JSON.parse(${JSON.stringify(shared(f))})`);
      }
      return { contents: src, loader: 'ts' };
    });
  },
};
// everything that is not ours or relative stays external
const externalize = {
  name: 'externalize',
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, (args) => (args.path.startsWith('@hazard/') ? undefined : { path: args.path, external: true }));
  },
};

const pkgName = (spec) => (spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0]);
function versionOf(name) {
  if (name.startsWith('node:')) return null;
  const f = path.join(APP, 'node_modules', name, 'package.json');
  if (!fs.existsSync(f)) return null; // a Node built-in (fs, path, ...)
  return `^${JSON.parse(fs.readFileSync(f, 'utf8')).version}`;
}

async function bundle(name, entry, bin) {
  const dir = path.join(OUT, name);
  fs.rmSync(dir, { recursive: true, force: true });
  const res = await build({
    ...entry, bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile: path.join(dir, 'dist/index.mjs'),
    plugins: [inlineShared, externalize], metafile: true, logLevel: 'warning',
    banner: { js: bin ? '#!/usr/bin/env node' : '' },
  });
  const deps = {};
  for (const out of Object.values(res.metafile.outputs)) {
    for (const imp of out.imports ?? []) {
      if (!imp.external) continue;
      const n = pkgName(imp.path);
      const v = versionOf(n);
      if (v) deps[n] = v;
    }
  }
  const pkg = {
    name: `${SCOPE}/${name}`, version: VERSION, type: 'module', license: 'MIT',
    description: name === 'hazard-mcp'
      ? 'MCP server for Hazard: read the market odds that a paid API an agent relies on fails this week (testnet).'
      : 'hazard.fetch(): insured x402 fetch gated by the market odds that the supplier fails this week (testnet).',
    repository: { type: 'git', url: 'git+https://github.com/fexx301/hazard.git' },
    homepage: 'https://hazard-cds.fly.dev',
    exports: { '.': './dist/index.mjs' }, files: ['dist', 'README.md'], engines: { node: '>=20' },
    ...(bin ? { bin: { 'hazard-mcp': 'dist/index.mjs' } } : {}),
    dependencies: Object.fromEntries(Object.entries(deps).sort()),
  };
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  fs.writeFileSync(path.join(dir, 'README.md'), readme(name));
  if (bin) fs.chmodSync(path.join(dir, 'dist/index.mjs'), 0o755);
  console.log(`${pkg.name}@${VERSION}: ${Object.keys(deps).length} dependencies -> ${path.relative(APP, dir)}`);
}

function readme(name) {
  const repo = 'https://github.com/fexx301/hazard';
  return name === 'hazard-mcp'
    ? `# ${SCOPE}/hazard-mcp\n\nMCP server for [Hazard](${repo}). Testnet only.\n\n\`\`\`json\n{ "mcpServers": { "hazard": { "command": "npx", "args": ["-y", "${SCOPE}/hazard-mcp"] } } }\n\`\`\`\n\nWithout keys it serves \`hazard_get_risk_quote\` (free): the live odds, cover and status for an insured supplier, e.g. \`oracle-v3.hazard.eth\`. Set \`HAZARD_BUYER_ACCOUNT_ID\` and \`HAZARD_BUYER_PRIVATE_KEY\` (a Hedera testnet account) to also enable \`hazard_paid_fetch\`. A hosted, read-only copy runs at https://hazard-cds.fly.dev/mcp.\n`
    : `# ${SCOPE}/hazard-sdk\n\n\`hazard.fetch()\` from [Hazard](${repo}): before an agent pays for data, read the market's odds that the supplier fails this week and size the trade from them. Testnet only.\n\n\`\`\`js\nimport { createHazardClient } from '${SCOPE}/hazard-sdk';\nconst hazard = createHazardClient({ buyerAccountId, buyerPrivateKey }); // Hedera testnet\n\`\`\`\n\nSee the repository README for the full API.\n`;
}

await bundle('hazard-sdk', { entryPoints: [path.join(APP, 'packages/sdk/src/index.ts')] });
await bundle('hazard-mcp', {
  stdin: { contents: "import { startHazardMcpStdio } from './packages/mcp/src/server.ts';\nawait startHazardMcpStdio();\n", resolveDir: APP, loader: 'ts' },
}, true);
