import { runEmpiricalSweep } from './probe.js';

const args = process.argv.slice(2);
const once = args.includes('--once');
const intervalIdx = args.indexOf('--interval-min');
const intervalMin = intervalIdx >= 0 ? Number(args[intervalIdx + 1] || '30') : 30;

async function tick() {
  const snap = await runEmpiricalSweep();
  console.log(
    `[hazard-monitor] ${snap.sweptAt} (${(snap.durationMs / 1000).toFixed(1)}s) | ` +
      `total=${snap.totalEndpoints} match=${snap.summary.match} ` +
      `higher=${snap.summary.priceDriftHigher} lower=${snap.summary.priceDriftLower} ` +
      `dead/err=${snap.summary.deadOrError} other=${snap.summary.non402Other} | ` +
      `higherBps=${snap.summary.observedHigherOnlyBps} higher+deadBps=${snap.summary.observedHigherOrDeadBps} | ` +
      `p50=${snap.summary.p50LatencyMs}ms p95=${snap.summary.p95LatencyMs}ms`,
  );
}

await tick();
if (!once) {
  console.log(`[hazard-monitor] Watching every ${intervalMin} min...`);
  setInterval(() => {
    tick().catch((err) => console.error('[hazard-monitor] sweep failed:', err));
  }, intervalMin * 60 * 1000);
}
