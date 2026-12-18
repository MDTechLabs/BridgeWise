/** How many confirmations a destination transaction needs before BridgeWise treats it as final. */
export interface FinalityRule {
  /** Blocks counted from the block that includes the transaction (that block counts as 1). */
  confirmations: number;
}

/**
 * Policy defaults, not protocol guarantees: operators must review them per deployment.
 * Stellar closes ledgers with consensus finality, so one ledger is enough.
 */
export const DEFAULT_FINALITY_RULES: Readonly<Record<string, FinalityRule>> = {
  ethereum: { confirmations: 64 },
  polygon: { confirmations: 128 },
  bsc: { confirmations: 15 },
  stellar: { confirmations: 1 },
};

export class UnknownChainError extends Error {
  constructor(chain: string) {
    super(`no finality rule configured for chain "${chain}"`);
    this.name = 'UnknownChainError';
  }
}

/** Per-chain finality thresholds. A chain with no rule is never final: the policy fails closed. */
export class FinalityPolicy {
  private readonly rules: Map<string, FinalityRule>;

  constructor(rules: Readonly<Record<string, FinalityRule>> = DEFAULT_FINALITY_RULES) {
    this.rules = new Map();
    for (const [chain, rule] of Object.entries(rules)) {
      if (!Number.isInteger(rule.confirmations) || rule.confirmations < 1) {
        throw new Error(`finality rule for "${chain}" needs an integer confirmations >= 1`);
      }
      this.rules.set(chain, { ...rule });
    }
  }

  rule(chain: string): FinalityRule {
    const rule = this.rules.get(chain);
    if (!rule) throw new UnknownChainError(chain);
    return rule;
  }

  /** Confirmations of a transaction included in `txBlock` when the chain head is `headBlock`. */
  confirmations(txBlock: number, headBlock: number): number {
    return headBlock >= txBlock ? headBlock - txBlock + 1 : 0;
  }

  isFinal(chain: string, txBlock: number, headBlock: number): boolean {
    return this.confirmations(txBlock, headBlock) >= this.rule(chain).confirmations;
  }

  /** Blocks still to wait; 0 once final. */
  remaining(chain: string, txBlock: number, headBlock: number): number {
    return Math.max(0, this.rule(chain).confirmations - this.confirmations(txBlock, headBlock));
  }
}
