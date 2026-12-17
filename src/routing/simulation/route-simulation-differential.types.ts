/**
 * File: src/routing/simulation/route-simulation-differential.types.ts
 *
 * Types for route simulation differential testing and verification (#1282).
 * Enables comparing simulation outputs across independent simulation engines,
 * analytical pricing models, or live/dry-run RPCs to detect divergence,
 * revert risks, and fee estimation variances.
 */

export interface SimulationExecutionStep {
  stepIndex: number;
  protocol: string;
  action: 'swap' | 'bridge' | 'wrap' | 'unwrap';
  sourceAsset: string;
  targetAsset: string;
  expectedInput: string;
  expectedOutput: string;
  gasEstimate: string;
}

export interface RouteSimulationTarget {
  routeId: string;
  sourceChainId: number;
  destinationChainId: number;
  sourceAsset: string;
  destinationAsset: string;
  inputAmount: string;
  expectedOutputAmount: string;
  steps: SimulationExecutionStep[];
}

export interface EngineSimulationResult {
  engineId: string;
  success: boolean;
  simulatedOutputAmount?: string;
  simulatedGasUnits?: string;
  simulatedFeeAmount?: string;
  revertReason?: string;
  executionDurationMs: number;
  traceHash?: string;
}

export type SimulationRevertCode =
  | 'INSUFFICIENT_LIQUIDITY'
  | 'INSUFFICIENT_BALANCE'
  | 'INSUFFICIENT_ALLOWANCE'
  | 'SLIPPAGE_EXCEEDED'
  | 'EXPIRED_QUOTE'
  | 'CONTRACT_REVERT'
  | 'OUT_OF_GAS'
  | 'RPC_TIMEOUT'
  | 'UNKNOWN_SIMULATION_ERROR';

export interface ClassifiedSimulationRevert {
  code: SimulationRevertCode;
  actionableMessage: string;
  retryable: boolean;
}

export interface SimulationDifferentialConfig {
  maxAllowedOutputDivergenceBps: number; // e.g. 20 bps = 0.20%
  maxAllowedFeeDivergenceBps: number; // e.g. 500 bps = 5.0%
  requireRevertConsensus: boolean; // if true, all engines must agree on success/revert
  minRequiredEngines: number;
}

export type DifferentialStatus =
  | 'MATCH'
  | 'DIVERGENT_OUTPUT'
  | 'DIVERGENT_FEES'
  | 'REVERT_MISMATCH'
  | 'ENGINE_FAILURE'
  | 'INSUFFICIENT_ENGINES';

export interface RouteSimulationDifferentialReport {
  routeId: string;
  status: DifferentialStatus;
  isAcceptable: boolean;
  primaryEngineId: string;
  engineCount: number;
  outputDivergenceBps: number;
  feeDivergenceBps: number;
  engineResults: EngineSimulationResult[];
  diagnosticEvidence: {
    discrepancyDescription?: string;
    agreedOnRevert?: boolean;
    recommendedAction: 'PROCEED' | 'HOLD_FOR_REVIEW' | 'REJECT_ROUTE';
    revertClassification?: ClassifiedSimulationRevert;
    divergenceDetails?: {
      primaryOutput: string;
      secondaryOutputs: { engineId: string; output: string; deltaBps: number }[];
    };
  };
  evaluatedAt: number;
}

export interface ISimulationEngine {
  readonly engineId: string;
  simulate(route: RouteSimulationTarget): Promise<EngineSimulationResult>;
}

export function classifySimulationRevert(reason?: string): ClassifiedSimulationRevert {
  const normalized = (reason ?? '').toLowerCase();
  if (/timeout|deadline|timed out|rpc/.test(normalized)) {
    return { code: 'RPC_TIMEOUT', actionableMessage: 'Retry the simulation or refresh provider connectivity.', retryable: true };
  }
  if (/out of gas|intrinsic gas|gas required/.test(normalized)) {
    return { code: 'OUT_OF_GAS', actionableMessage: 'Increase the execution gas limit and re-run the quote simulation.', retryable: true };
  }
  if (/allowance|approved? amount|spender/.test(normalized)) {
    return { code: 'INSUFFICIENT_ALLOWANCE', actionableMessage: 'Approve the route contract for the required amount, then refresh the quote.', retryable: true };
  }
  if (/balance|funds|insufficient.*(balance|amount)/.test(normalized)) {
    return { code: 'INSUFFICIENT_BALANCE', actionableMessage: 'Fund the source account or reduce the transfer amount.', retryable: true };
  }
  if (/liquidity|reserve|pool/.test(normalized)) {
    return { code: 'INSUFFICIENT_LIQUIDITY', actionableMessage: 'Choose another route or reduce the transfer amount.', retryable: false };
  }
  if (/slippage|minimum received|min output|amountout|amount out|too.?little.?received/.test(normalized)) {
    return { code: 'SLIPPAGE_EXCEEDED', actionableMessage: 'Refresh the quote and verify the minimum received amount.', retryable: true };
  }
  if (/expired|valid until|quote.*old/.test(normalized)) {
    return { code: 'EXPIRED_QUOTE', actionableMessage: 'Refresh the expired quote before execution.', retryable: true };
  }
  if (normalized) {
    return { code: 'CONTRACT_REVERT', actionableMessage: 'The contract rejected the route; refresh and preflight execution before retrying.', retryable: false };
  }
  return { code: 'UNKNOWN_SIMULATION_ERROR', actionableMessage: 'Simulation failed without a revert reason; do not execute this route.', retryable: false };
}
