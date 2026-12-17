/**
 * @bridgewise/router — Smart cross-chain liquidity and bridge path routing engine.
 *
 * @example
 * ```ts
 * import { PathFinder, CostCalculator } from '@bridgewise/router';
 * import type { GraphNode, GraphEdge, PathResult, RoutingOptions } from '@bridgewise/router';
 * ```
 */

export { PathFinder } from "./path-finder";
export { CostCalculator } from "./cost-calculator";
export type {
  GraphEdge,
  GraphNode,
  PathResult,
  RoutingOptions,
  RoutingStrategy,
  RouteIdentity,
  FeeBreakdown,
  RoutePathIdentity,
  GasEstimates,
  RouteQuote,
  EstimateBreakdown,
  RouteRejectionReason,
  RouteDecisionTelemetry,
} from "./types";

export type { GasEstimate, RouteCostOptions, RouteEstimate } from "./cost-calculator";
export { isQuoteExpired, DEFAULT_MAX_PRICE_IMPACT_BPS } from "./cost-calculator";
export { isQuoteValid, isRegistryValid, isQuoteUsable } from "./types";
export type { SupportedAssetRegistry, RejectionDiagnostic, PathFinderHooks } from "./path-finder";

export { parseCorpusFile, assertCorpusConsistent, CorpusValidationError, CORPUS_LIMITS } from "./regression/corpus-validator";
export { runConformanceSuite, formatConformanceReport } from "./conformance/runner";
export { BUILT_IN_CASES } from "./conformance/cases";
export type {
  RouteProvider,
  ProviderHealthResult,
  ConformanceFixture,
  ConformanceCase,
  ConformanceCaseOutcome,
  ConformanceCaseResult,
  ConformanceCaseStatus,
  ConformanceReport,
  ConformanceSuiteOptions,
} from "./conformance/types";
export { DEFAULT_CONFORMANCE_TIMEOUT_MS } from "./conformance/types";
export { runRegressionCorpus, formatRegressionReport, diffOutcome, hopSignature } from "./regression/runner";
export { DEFAULT_CASE_TIMEOUT_MS, DEFAULT_FEE_TOLERANCE, SUPPORTED_SCHEMA_VERSIONS } from "./regression/types";
export type {
  CaseOutcome,
  CaseResult,
  CaseStatus,
  CorpusFile,
  ExpectedOutcome,
  ExpectedRoute,
  GeneratedEdgeSpec,
  GraphSource,
  RegressionCase,
  RegressionLogger,
  RegressionMetricsSink,
  RegressionReport,
  RegressionRequest,
  RunnerOptions,
} from "./regression/types";

export { normalizeAssetId, isNativeSentinel, isWrappedNativeAddress, requiresWrapUnwrap, NATIVE_SENTINEL } from "./types";
export type { CanonicalAssetId, AssetKind } from "./types";
export { normalizeNodeId, validateHop } from "./path-finder";
export type { AssetRegistry, SupportedChain, SupportedAsset, HopValidationIssue } from "./path-finder";
