import {
  AbstractHook,
  type PostSecondaryActionParams,
  type PreToolExecutionParams,
} from '@hashgraph/hedera-agent-kit';
import { type HcsMessageV1 } from '@hazard/core';
import { submitHcsMessage } from '@hazard/hedera';

export interface AuditHookEntry {
  at: string;
  method: string;
  accountId?: string;
  hcsMessage?: HcsMessageV1;
  hcsSequence?: number;
  hcsTxId?: string;
  summary: string;
}

/**
 * Non-blocking Hedera Agent Kit v4 lifecycle hook that audits every Hazard tool execution
 * both in-memory (for live Risk Terminal streaming) and on Hedera Consensus Service (HCS).
 */
export class HazardHcsAuditHook extends AbstractHook {
  readonly name = 'Hazard HCS Audit Hook';
  readonly description =
    'Records structured hazard.hcs.v1 tool execution receipts to Hedera HCS and an observable audit buffer.';
  readonly relevantTools = [
    'hazard_paid_fetch_tool',
    'saucerswap_swap_tool',
    'canary_short_tool',
    'breach_anchor_tool',
  ];

  readonly entries: AuditHookEntry[] = [];
  private readonly hcsTopicId: string | null;
  private readonly signerAccountId: string;
  private readonly signerPrivateKey: string;
  private readonly disableOnchainHcs: boolean;

  constructor(opts: {
    hcsTopicId: string | null;
    signerAccountId: string;
    signerPrivateKey: string;
    disableOnchainHcs?: boolean;
  }) {
    super();
    this.hcsTopicId = opts.hcsTopicId;
    this.signerAccountId = opts.signerAccountId;
    this.signerPrivateKey = opts.signerPrivateKey;
    this.disableOnchainHcs = Boolean(opts.disableOnchainHcs);
  }

  async preToolExecutionHook(_params: PreToolExecutionParams, _method: string): Promise<void> {
    // Non-blocking observation only; blocking belongs in SpreadGuardrailPolicy.
  }

  async postToolExecutionHook(params: PostSecondaryActionParams, method: string): Promise<void> {
    const result: any = params.toolResult ?? {};
    const raw: any = result.raw ?? result;
    const hcsPayload: HcsMessageV1 | undefined = raw?.hcsMessage;

    let hcsSequence: number | undefined = raw?.hcsSequence;
    let hcsTxId: string | undefined = raw?.hcsTxId;

    if (
      hcsPayload &&
      !hcsSequence &&
      !this.disableOnchainHcs &&
      this.hcsTopicId &&
      this.signerAccountId &&
      this.signerPrivateKey
    ) {
      try {
        const receipt = await submitHcsMessage(
          this.signerAccountId,
          this.signerPrivateKey,
          this.hcsTopicId,
          hcsPayload,
        );
        hcsSequence = receipt.sequenceNumber;
        hcsTxId = receipt.transactionId;
      } catch (err: any) {
        console.warn('[HazardHcsAuditHook] HCS submit warning:', err?.message ?? err);
      }
    }

    this.entries.unshift({
      at: new Date().toISOString(),
      method,
      accountId: params.context?.accountId,
      hcsMessage: hcsPayload,
      hcsSequence,
      hcsTxId,
      summary: String(result.humanMessage ?? `${method} executed`),
    });
    if (this.entries.length > 200) this.entries.pop();
  }
}
