/** Live progress for long multi-chain steps. The demo server installs a sink for the step in flight;
 *  library code reports plain-language stages, with an explorer link once a transaction lands. */
export interface ProgressStage {
  at: string;
  stage: string;
  link?: string;
}

let sink: ((s: ProgressStage) => void) | null = null;

export function setProgressSink(fn: ((s: ProgressStage) => void) | null): void {
  sink = fn;
}

export function reportProgress(stage: string, link?: string): void {
  sink?.({ at: new Date().toISOString(), stage, link });
}

/** HashScan URL for a Hedera transaction id like 0.0.123@1796337496.607383425 */
export function hashscanTxUrl(txId: string): string {
  const [payer, ts] = txId.split('@');
  return `https://hashscan.io/testnet/transaction/${payer}-${(ts ?? '').replace('.', '-')}`;
}
