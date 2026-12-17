/**
 * Daily Bridge Accounting Invariant Report
 * Validates accounting invariants across the bridge system
 */

export interface InvariantCheck {
  name: string;
  passed: boolean;
  value: number;
  expected: number;
  tolerance?: number;
  message: string;
}

export interface AccountingReport {
  date: string;
  timestamp: number;
  invariants: InvariantCheck[];
  overallStatus: 'passed' | 'failed' | 'warning';
  summary: {
    total: number;
    passed: number;
    failed: number;
    warnings: number;
  };
}

export interface LiquidityReservation {
  id: string;
  amount: number;
  createdAt: number;
  expiresAt: number;
  released?: boolean;
  releasedAt?: number;
}

export interface BridgeState {
  sourceChain: string;
  targetChain: string;
  asset: string;
  lockedAmount: number;
  mintedAmount: number;
  burnedAmount: number;
  releasedAmount: number;
  /** Total liquidity available for withdrawals (excludes reserved funds) */
  availableLiquidity?: number;
  /** Total outstanding transfer obligations that must remain backed */
  outstandingObligations?: number;
  /** Active liquidity reservations backing pending transfers */
  reservations?: LiquidityReservation[];
  /** Reference timestamp used to evaluate reservation expiry (defaults to now) */
  asOf?: number;
}

export class AccountingInvariantReportService {
  /**
   * Check if locked amount equals minted amount for a bridge
   */
  private checkLockMintInvariant(bridge: BridgeState): InvariantCheck {
    const tolerance = 0.0001; // Small tolerance for floating point
    const diff = Math.abs(bridge.lockedAmount - bridge.mintedAmount);
    const passed = diff <= tolerance;

    return {
      name: 'Lock-Mint Balance',
      passed,
      value: bridge.lockedAmount,
      expected: bridge.mintedAmount,
      tolerance,
      message: passed
        ? 'Locked amount matches minted amount'
        : `Lock-mint mismatch: locked=${bridge.lockedAmount}, minted=${bridge.mintedAmount}`,
    };
  }

  /**
   * Check if burned amount equals released amount for a bridge
   */
  private checkBurnReleaseInvariant(bridge: BridgeState): InvariantCheck {
    const tolerance = 0.0001;
    const diff = Math.abs(bridge.burnedAmount - bridge.releasedAmount);
    const passed = diff <= tolerance;

    return {
      name: 'Burn-Release Balance',
      passed,
      value: bridge.burnedAmount,
      expected: bridge.releasedAmount,
      tolerance,
      message: passed
        ? 'Burned amount matches released amount'
        : `Burn-release mismatch: burned=${bridge.burnedAmount}, released=${bridge.releasedAmount}`,
    };
  }

  /**
   * Check that amounts are non-negative
   */
  private checkNonNegativeInvariant(bridge: BridgeState): InvariantCheck {
    const amounts = [
      bridge.lockedAmount,
      bridge.mintedAmount,
      bridge.burnedAmount,
      bridge.releasedAmount,
    ];

    const allNonNegative = amounts.every((amount) => amount >= 0);
    const minValue = Math.min(...amounts);

    return {
      name: 'Non-Negative Amounts',
      passed: allNonNegative,
      value: minValue,
      expected: 0,
      message: allNonNegative
        ? 'All amounts are non-negative'
        : `Negative amount detected: ${minValue}`,
    };
  }

  /**
   * Check that available liquidity covers outstanding transfer obligations.
   * Withdrawals must never consume reserves backing pending user liabilities.
   */
  private checkOutstandingObligationInvariant(bridge: BridgeState): InvariantCheck {
    const available = bridge.availableLiquidity ?? 0;
    const obligations = bridge.outstandingObligations ?? 0;
    const tolerance = 0.0001;
    const passed = available + tolerance >= obligations;

    return {
      name: 'Outstanding Obligation Coverage',
      passed,
      value: available,
      expected: obligations,
      tolerance,
      message: passed
        ? 'Available liquidity covers outstanding transfer obligations'
        : `Liquidity shortfall: available=${available}, outstandingObligations=${obligations}`,
    };
  }

  /**
   * Check that no active reservation has expired without being released.
   * Stale reservations indicate a missed expiry/release path.
   */
  private checkReservationExpiryInvariant(bridge: BridgeState): InvariantCheck {
    const asOf = bridge.asOf ?? Date.now();
    const reservations = bridge.reservations ?? [];
    const stale = reservations.filter(
      (r) => !r.released && r.expiresAt <= asOf,
    );
    const passed = stale.length === 0;

    return {
      name: 'Reservation Expiry',
      passed,
      value: stale.length,
      expected: 0,
      message: passed
        ? 'No stale (expired but unreleased) reservations'
        : `Stale reservations detected: ${stale.map((r) => r.id).join(', ')}`,
    };
  }

  /**
   * Check that active reservations do not exceed available liquidity,
   * ensuring reserved funds are separately accounted from free liquidity.
   */
  private checkReservationAccountingInvariant(bridge: BridgeState): InvariantCheck {
    const asOf = bridge.asOf ?? Date.now();
    const reservations = bridge.reservations ?? [];
    const activeReserved = reservations
      .filter((r) => !r.released && r.expiresAt > asOf)
      .reduce((sum, r) => sum + r.amount, 0);
    const available = bridge.availableLiquidity ?? 0;
    const tolerance = 0.0001;
    const passed = activeReserved <= available + tolerance;

    return {
      name: 'Reservation Accounting',
      passed,
      value: activeReserved,
      expected: available,
      tolerance,
      message: passed
        ? 'Active reservations are within available liquidity'
        : `Reservations exceed available liquidity: reserved=${activeReserved}, available=${available}`,
    };
  }

  /**
   * Check that a withdrawal guard would not breach outstanding obligations.
   * Reports the maximum safe withdrawal amount for the bridge.
   */
  private checkWithdrawalGuardInvariant(bridge: BridgeState): InvariantCheck {
    const available = bridge.availableLiquidity ?? 0;
    const obligations = bridge.outstandingObligations ?? 0;
    const tolerance = 0.0001;
    const maxSafeWithdrawal = Math.max(0, available - obligations);
    const passed = maxSafeWithdrawal >= 0 && available + tolerance >= obligations;

    return {
      name: 'Withdrawal Guard',
      passed,
      value: maxSafeWithdrawal,
      expected: 0,
      tolerance,
      message: passed
        ? `Withdrawals capped at ${maxSafeWithdrawal} to preserve obligations`
        : `Withdrawal guard breached: available=${available}, obligations=${obligations}`,
    };
  }

  /**
   * Generate daily accounting report for a set of bridges
   */
  generateReport(bridges: BridgeState[]): AccountingReport {
    const invariants: InvariantCheck[] = [];

    for (const bridge of bridges) {
      invariants.push(this.checkLockMintInvariant(bridge));
      invariants.push(this.checkBurnReleaseInvariant(bridge));
      invariants.push(this.checkNonNegativeInvariant(bridge));
      invariants.push(this.checkOutstandingObligationInvariant(bridge));
      invariants.push(this.checkReservationExpiryInvariant(bridge));
      invariants.push(this.checkReservationAccountingInvariant(bridge));
      invariants.push(this.checkWithdrawalGuardInvariant(bridge));
    }

    const passed = invariants.filter((inv) => inv.passed).length;
    const failed = invariants.filter((inv) => !inv.passed).length;
    const warnings = 0; // Can be extended for warning-level invariants

    const overallStatus: 'passed' | 'failed' | 'warning' =
      failed > 0 ? 'failed' : 'passed';

    const now = new Date();
    const dateStr = now.toISOString().split('T')[0];

    return {
      date: dateStr,
      timestamp: now.getTime(),
      invariants,
      overallStatus,
      summary: {
        total: invariants.length,
        passed,
        failed,
        warnings,
      },
    };
  }

  /**
   * Generate report for a single bridge
   */
  generateSingleBridgeReport(bridge: BridgeState): AccountingReport {
    return this.generateReport([bridge]);
  }

  /**
   * Check if report indicates a failure
   */
  isReportFailed(report: AccountingReport): boolean {
    return report.overallStatus === 'failed';
  }

  /**
   * Get failed invariants from a report
   */
  getFailedInvariants(report: AccountingReport): InvariantCheck[] {
    return report.invariants.filter((inv) => !inv.passed);
  }

  /**
   * Format report as JSON string
   */
  formatReportJson(report: AccountingReport): string {
    return JSON.stringify(report, null, 2);
  }

  /**
   * Format report as human-readable text
   */
  formatReportText(report: AccountingReport): string {
    const lines: string[] = [];
    lines.push(`=== Accounting Invariant Report ===`);
    lines.push(`Date: ${report.date}`);
    lines.push(`Status: ${report.overallStatus.toUpperCase()}`);
    lines.push(`Summary: ${report.summary.passed}/${report.summary.total} passed`);
    lines.push('');

    for (const invariant of report.invariants) {
      const status = invariant.passed ? '✓' : '✗';
      lines.push(
        `${status} ${invariant.name}: ${invariant.message}`,
      );
    }

    return lines.join('\n');
  }
}
