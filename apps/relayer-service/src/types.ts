export type ChainType = 'evm' | 'soroban' | 'solana';

export interface MessageValidationOptions {
  /** Validate addresses against the format of the chain named on the message. */
  enforceAddressFormat: boolean;
  /** Upper bound on `id` length in characters. */
  maxIdLength: number;
  /** Upper bound on `payload` length in characters. */
  maxPayloadLength: number;
}

export interface MessageValidationStats {
  checked: number;
  accepted: number;
  rejected: number;
}

export interface CrossChainMessage {
  id: string;
  sourceChainId: string;
  destinationChainId: string;
  sourceTxHash: string;
  sourceBlockNumber: number;
  /** Position of the emitting event in the source transaction, when one transaction emits several messages. */
  sourceLogIndex?: number;
  messageType: string;
  payload: string;
  sender: string;
  recipient: string;
  tokenAddress?: string;
  amount?: string;
  maxGasLimit?: string;
  createdAt: number;
  status: MessageStatus;
  retryCount: number;
  lastError?: string;
  /**
   * Route identity the message was quoted against. When present the executor
   * revalidates the route (chain IDs, contract targets, validity window) before
   * broadcasting so a message can never be delivered along a route that has
   * since expired or changed.
   */
  route?: RouteIdentity;
  /** End-to-end fee breakdown captured at quote time, for revalidation and reporting. */
  fees?: RouteFeeBreakdown;
  /** Gas cost estimates in source and destination native units. */
  gasEstimates?: RouteGasEstimates;
  /** Quote validity window; execution is rejected once `expiresAt` has passed. */
  quoteValidity?: QuoteValidityWindow;
  /** Price-impact policy the quote was accepted under. */
  priceImpactPolicy?: PriceImpactPolicy;
}

/** Stable identity of a route: the chains, assets and contract targets it traverses. */
export interface RouteIdentity {
  /** Provider-assigned route identifier, when the provider exposes one. */
  routeId?: string;
  sourceChainId: string;
  destinationChainId: string;
  /** Source-chain asset address (or native sentinel) the principal is taken from. */
  sourceAsset: string;
  /** Destination-chain asset address (or native sentinel) the principal is delivered as. */
  destinationAsset: string;
  /** Ordered contract targets the route executes against, per chain. */
  targets: RouteTarget[];
}

export interface RouteTarget {
  chainId: string;
  /** Contract address the route calls on `chainId`. */
  address: string;
  /** Role of the target in the route, e.g. `bridge`, `relayer`, `token`. */
  role: string;
}

/** Units of a fee component: the chain whose native currency it is denominated in. */
export interface FeeComponent {
  /** Human-readable component name, e.g. `bridge-fee`, `protocol-fee`, `liquidity-fee`. */
  name: string;
  /** Amount in the smallest unit of `chainId`'s native currency, as a decimal string. */
  amount: string;
  /** Chain whose native currency the amount is denominated in. */
  chainId: string;
  /** Asset the fee is charged in, when it is not the chain's native currency. */
  asset?: string;
}

/**
 * End-to-end fee breakdown for a route. `principal` is the amount the user
 * sends; `fees` are every non-gas cost across all route components; `gas` is
 * the gas cost; `minimumReceived` is the worst-case amount delivered after
 * slippage. All amounts are decimal strings in the smallest unit of the asset
 * or native currency named alongside them.
 */
export interface RouteFeeBreakdown {
  /** Principal amount sent by the user, in source asset smallest units. */
  principal: string;
  /** Source-chain asset the principal is denominated in. */
  principalAsset: string;
  /** Every non-gas fee component across the route. */
  fees: FeeComponent[];
  /** Total of `fees` expressed in the source chain's native currency, when convertible. */
  totalFeesSourceNative?: string;
  /** Total of `fees` expressed in the destination chain's native currency, when convertible. */
  totalFeesDestinationNative?: string;
  /** Gas cost estimates in source and destination native units. */
  gas: RouteGasEstimates;
  /** Worst-case amount received at the destination after slippage, in destination asset smallest units. */
  minimumReceived: string;
  /** Destination-chain asset `minimumReceived` is denominated in. */
  minimumReceivedAsset: string;
  /** Slippage tolerance applied to the quote, in basis points. */
  slippageBps: number;
  /** Estimated destination amount before fees/slippage, in the destination asset's smallest units. */
  estimatedOutput: string;
  /** Destination-chain asset `estimatedOutput` is denominated in. */
  estimatedOutputAsset: string;
}

/** Gas cost estimates expressed in the native currency of each chain the route touches. */
export interface RouteGasEstimates {
  /** Gas cost on the source chain, in source native currency smallest units. */
  sourceNative: string;
  /** Gas cost on the destination chain, in destination native currency smallest units. */
  destinationNative: string;
  /** Source chain the `sourceNative` estimate is denominated in. */
  sourceChainId: string;
  /** Destination chain the `destinationNative` estimate is denominated in. */
  destinationChainId: string;
  /** Estimated gas units on the source chain, when known. */
  sourceGasUnits?: string;
  /** Estimated gas units on the destination chain, when known. */
  destinationGasUnits?: string;
}

/** Time window during which a quote remains valid for execution. */
export interface QuoteValidityWindow {
  /** Wall-clock time the quote was produced. */
  quotedAt: number;
  /** Wall-clock time after which the quote must not be executed. */
  expiresAt: number;
  /** Block number on the source chain the quote was computed against, when known. */
  sourceBlockNumber?: number;
}

/** Policy bounding acceptable price impact for a route. */
export interface PriceImpactPolicy {
  /** Maximum acceptable price impact, in basis points. */
  maxPriceImpactBps: number;
  /** Price impact measured for the quote, in basis points. */
  observedPriceImpactBps?: number;
  /** Whether the quote exceeded the policy and was rejected. */
  exceeded?: boolean;
}

export type MessageStatus =
  | 'pending'
  | 'queued'
  | 'processing'
  | 'submitted'
  | 'confirmed'
  | 'failed'
  | 'expired';

export interface ChainNonce {
  chainId: string;
  nonce: number;
}

/**
 * Durable storage for the relayer's per-chain message nonces.
 *
 * The executors hand out a fresh nonce for every message they deliver to a
 * destination chain. Keeping that counter only in memory means a restart
 * resets it to zero and a redelivered message can receive a different nonce,
 * which lets the same message be executed twice on the destination chain. A
 * `NonceStore` makes both the high-water counter and the nonce pinned to each
 * message survive across restarts and instances.
 *
 * Implementations must satisfy two guarantees:
 *
 * - `setNonce`/`setMessageNonce` are durable before the returned value is
 *   used, so a crash can never re-issue an already-assigned nonce;
 * - writes are serialised, so concurrent callers never observe a gap-free
 *   counter as anything but strictly increasing.
 *
 * The package ships `InMemoryNonceStore` (the default, matching today's
 * behaviour) and `FileNonceStore` (a single-instance file-backed store with
 * atomic writes). Multi-replica deployments must supply a transactional
 * shared store (for example Redis-backed) implementing the same interface.
 */
export interface NonceStore {
  /** The persisted next nonce to use for `chainId`, or `null` when unknown. */
  getNonce(chainId: string): Promise<number | null>;
  /** Persists `nonce` as the next nonce to use for `chainId`. */
  setNonce(chainId: string, nonce: number): Promise<void>;
  /**
   * The nonce already pinned to `messageId`, or `null`. Used so a redelivered
   * message reuses the nonce it was first delivered with.
   */
  getMessageNonce(messageId: string): Promise<ChainNonce | null>;
  /** Pins `nonce` to `messageId`, durably, before the nonce is used. */
  setMessageNonce(messageId: string, chainId: string, nonce: number): Promise<void>;
  /** Drops the pin for `messageId` once its delivery is confirmed and complete. */
  removeMessageNonce(messageId: string): Promise<void>;
}

export interface FileNonceStoreOptions {
  /** Path of the JSON file holding the nonce state. The parent directory is created if missing. */
  filePath: string;
  /**
   * Flush the written payload to disk before atomically renaming it into
   * place. Defaults to `true` so a completed `setNonce` survives a crash.
   */
  fsync?: boolean;
  /**
   * Upper bound on remembered message-nonce pins. Oldest pins are evicted
   * first; the evicted count is exposed through `getStats()`. Defaults to
   * 100_000.
   */
  maxMessageNonces?: number;
}

export interface ExecutionResult {
  messageId: string;
  success: boolean;
  transactionHash?: string;
  blockNumber?: number;
  gasUsed?: string;
  error?: string;
  timestamp: number;
  /** Route identity the execution was performed against, when known. */
  route?: RouteIdentity;
  /** Fee breakdown reported for the execution, when known. */
  fees?: RouteFeeBreakdown;
  /** Gas cost estimates in source and destination native units, when known. */
  gasEstimates?: RouteGasEstimates;
  /** Outcome of revalidating the route preconditions before broadcast. */
  preflight?: ExecutionPreflightResult;
}

/** Outcome of revalidating route preconditions immediately before execution. */
export interface ExecutionPreflightResult {
  /** Whether every precondition passed and execution was allowed to proceed. */
  passed: boolean;
  /** Chain ID observed at execution time, when checked. */
  observedChainId?: string;
  /** Whether the quote validity window was still open at execution time. */
  quoteValid?: boolean;
  /** Whether balances and allowances covered the route's requirements. */
  balancesSufficient?: boolean;
  /** Whether every route target matched the expected contract address. */
  targetsVerified?: boolean;
  /** Human-readable reasons for any failed precondition. */
  failures?: string[];
}

export interface GasRepriceConfig {
  initialGasPrice: string;
  maxGasPrice: string;
  bumpPercentage: number;
  bumpIntervalBlocks: number;
  maxBumps: number;
}

export interface ExecutorConfig {
  chainId: string;
  chainType: ChainType;
  rpcUrl: string;
  privateKey?: string;
  gasRepricing: GasRepriceConfig;
  confirmationBlocks: number;
  confirmationPollIntervalMs: number;
  /**
   * Durable store backing the per-chain nonce counter and per-message nonce
   * pins. Defaults to a process-local `InMemoryNonceStore`, which matches the
   * pre-feature behaviour; pass a `FileNonceStore` (or a shared transactional
   * store in multi-replica deployments) so a restart or failover never resets
   * the counter or re-issues a message's nonce.
   */
  nonceStore?: NonceStore;
}

export interface QueueConfig {
  maxRetries: number;
  retryDelayMs: number;
  concurrency: number;
  pollIntervalMs: number;
  /** Duplicate message detection settings. Enabled by default; pass `false` to disable. */
  deduplication?: Partial<DuplicateDetectorConfig> | false;
  /**
   * Structural validation applied to every message on the way in. Enabled by
   * default; pass `false` to accept messages unvalidated, which is only safe
   * when every producer is already trusted and schema-checked.
   */
  validation?: Partial<MessageValidationOptions> | false;
}

export interface DuplicateDetectorConfig {
  /** How long a message is remembered after it is first accepted. Must exceed the longest time a message can stay in flight. */
  windowMs: number;
  /** Upper bound on remembered messages; the oldest are evicted first. */
  maxEntries: number;
}

export type DuplicateReason =
  /** Same message ID and same content: a benign re-delivery. */
  | 'message-id'
  /** New message ID, but the same source event and content as an earlier message. */
  | 'fingerprint'
  /** Same message ID with different content: a spoofed or mis-generated message. */
  | 'message-id-conflict';

export interface DuplicateCheckResult {
  duplicate: boolean;
  fingerprint: string;
  reason?: DuplicateReason;
  originalMessageId?: string;
  firstSeenAt?: number;
  occurrences?: number;
}

export interface DuplicateDetectorStats {
  tracked: number;
  checked: number;
  duplicates: number;
  conflicts: number;
  evicted: number;
}

export interface MessageQueueItem {
  message: CrossChainMessage;
  queuedAt: number;
  nextRetryAt: number;
  attempts: number;
  /** Wall-clock time the current delivery attempt started (when the message left the queue). */
  inflightAt?: number;
  /** Destination transaction hash once the message has been broadcast, if any. */
  submittedTxHash?: string;
  /** Wall-clock time the message entered the `submitted` state. */
  submittedAt?: number;
}

/** Read-only view of a message currently being delivered, for monitoring and reconciliation. */
export interface InflightMessageSnapshot {
  messageId: string;
  status: MessageStatus;
  attempts: number;
  queuedAt: number;
  inflightAt?: number;
  submittedAt?: number;
  submittedTxHash?: string;
  destinationChainId: string;
  message: CrossChainMessage;
}

/**
 * The actual state of a transaction on its destination chain.
 * `not-found` means no receipt exists at the queried state; `unknown` means the
 * provider could not reach the chain or could not answer.
 */
export type OnChainMessageStatus =
  | { kind: 'confirmed'; blockNumber?: number }
  | { kind: 'reverted'; error?: string }
  | { kind: 'not-found' }
  | { kind: 'unknown'; error?: string };

/**
 * Resolves whether a broadcast message actually landed on its destination
 * chain. Implementations are chain-specific: the relayer ships an EVM adapter
 * backed by `EvmExecutor.getTransactionStatus`, and adapters for other chains
 * can be built to the same shape.
 */
export interface MessageStatusProvider {
  /** Chain this provider answers for; matched against `CrossChainMessage.destinationChainId`. */
  chainId: string;
  getMessageStatus(messageId: string, txHash: string): Promise<OnChainMessageStatus>;
}

export interface ReconciliationConfig {
  /** An in-flight message older than this (measured from when it left the queue) is reconciled. */
  staleAfterMs: number;
  /** Automatic poll interval. `0` disables the timer; `start()` stays an explicit call. */
  intervalMs: number;
  /** Run one `reconcile()` pass when `start()` is called, before the first interval tick. */
  reconcileOnStart: boolean;
  /**
   * A run that only sees provider errors and makes no corrections increments a
   * consecutive counter. When the counter reaches this threshold the
   * reconciler emits `reconciler-degraded` (and `reconciler-recovered` once it
   * makes a correction again). Runs always keep trying, so a recovered
   * provider resumes reconciliation without operator action.
   */
  maxConsecutiveErrorRuns: number;
}

export type ReconciliationAction =
  /** The tracked status already matches the source of truth; nothing was moved. */
  | 'no-op'
  /** Moved back to `queued` for another delivery attempt. */
  | 'requeued'
  /** Marked `confirmed` because the destination receipt is final. */
  | 'confirmed'
  /** Marked `failed` and left alone until an operator intervenes. */
  | 'failed'
  /** Left in flight because the truth could not be established during this run. */
  | 'deferred';

export type ReconciliationReason =
  | 'not-stale'
  | 'stale-processing'
  | 'stale-submitted'
  | 'confirmed-on-chain'
  | 'reverted-on-chain'
  | 'not-found-on-chain'
  | 'provider-unavailable'
  | 'provider-error'
  | 'already-resolved';

export interface MessageReconciliation {
  messageId: string;
  destinationChainId: string;
  /** Tracked status before the reconciliation run. */
  before: MessageStatus;
  /** Tracked status afterwards; unchanged for `no-op` and `deferred`. */
  after: MessageStatus | null;
  action: ReconciliationAction;
  reason: ReconciliationReason;
  detail?: string;
}

export interface ReconciliationSummary {
  runId: number;
  startedAt: number;
  durationMs: number;
  scanned: number;
  transitions: MessageReconciliation[];
}

export interface ReconciliationStats {
  runs: number;
  scanned: number;
  /** Successful corrections: requeued, confirmed or failed transitions. */
  corrections: number;
  requeued: number;
  confirmed: number;
  failed: number;
  deferred: number;
  errors: number;
  providerUnavailable: number;
  consecutiveErrorRuns: number;
  lastRunAt: number | null;
  lastRunDurationMs: number | null;
}

/**
 * Canonical asset identifier used for route validation and quote comparison.
 *
 * Native assets are normalised to a single canonical form per chain (for
 * example `native` on EVM chains, `native` on Soroban, `native` on Solana)
 * while wrapped-native assets are identified by their canonical contract
 * address. The relayer treats every provider-supplied identifier as untrusted
 * and must resolve it through the supported asset registry before use.
 */
export interface CanonicalAssetId {
  /** Chain the asset lives on. */
  chainId: string;
  /** Canonical symbol, e.g. `ETH`, `USDC`, `XLM`. */
  symbol: string;
  /** Canonical contract address, or `native` for the chain's native asset. */
  address: string;
  /** Number of decimals used for base-unit conversion. */
  decimals: number;
  /** True when the asset is the chain's native asset (not an ERC-20/SPL/SAC token). */
  isNative: boolean;
  /** True when the asset is the wrapped form of the chain's native asset. */
  isWrappedNative: boolean;
}

/** A single hop of a route, validated against the supported asset registry. */
export interface RouteHop {
  sourceChainId: string;
  destinationChainId: string;
  sourceAsset: CanonicalAssetId;
  destinationAsset: CanonicalAssetId;
  /** Bridge/protocol identifier that services this hop. */
  bridge: string;
  /** Contract target that must be called for this hop. */
  targetContract: string;
  /** Minimum amount out for this hop, in destination asset base units. */
  minAmountOut: string;
  /** Estimated fee for this hop, in source asset base units. */
  fee: string;
}

/**
 * Stable identity for a route. Two quotes with the same route identity are
 * directly comparable; any difference in hops, assets or bridge invalidates
 * the identity.
 */
export interface QuoteRouteIdentity {
  /** Deterministic hash over the canonical route (hops, assets, bridges). */
  id: string;
  hops: RouteHop[];
}

/** Time-bounded validity window for a quote. */
export interface ProviderQuoteValidityWindow {
  /** Wall-clock time the quote was produced. */
  issuedAt: number;
  /** Wall-clock time after which the quote must not be executed. */
  expiresAt: number;
}

/** Structured outcome of a quote provider call. */
export type QuoteProviderResult =
  | {
      kind: 'ok';
      quote: ProviderQuote;
      /** Time spent waiting for the provider, in milliseconds. */
      latencyMs: number;
    }
  | {
      kind: 'timeout';
      /** Provider that timed out. */
      provider: string;
      /** Configured timeout budget, in milliseconds. */
      timeoutMs: number;
      /** Time spent waiting before giving up, in milliseconds. */
      elapsedMs: number;
    }
  | {
      kind: 'error';
      provider: string;
      /** Machine-readable error code, e.g. `malformed-response`, `low-liquidity`. */
      code: QuoteProviderErrorCode;
      message: string;
      retryable: boolean;
    };

export type QuoteProviderErrorCode =
  | 'malformed-response'
  | 'unsupported-chain'
  | 'unsupported-asset'
  | 'low-liquidity'
  | 'rate-limited'
  | 'network-error'
  | 'unknown';

/** Raw quote as returned by an external provider. Treated as untrusted input. */
export interface ProviderQuote {
  provider: string;
  routeId?: string;
  hops: Array<{
    sourceChainId: string;
    destinationChainId: string;
    sourceAsset: string;
    destinationAsset: string;
    bridge: string;
    targetContract: string;
    amountIn: string;
    amountOut: string;
    minAmountOut: string;
    fee: string;
  }>;
  /** Estimated gas cost, in source chain native asset base units. */
  gasEstimate?: string;
  /** Slippage tolerance in basis points. */
  slippageBps?: number;
  /** Provider-supplied expiry, if any. */
  expiresAt?: number;
}

/** Normalised, validated quote ready for comparison and execution. */
export interface NormalizedQuote {
  route: QuoteRouteIdentity;
  provider: string;
  /** Principal amount sent, in source asset base units. */
  principal: string;
  /** Total fees, in source asset base units. */
  fees: string;
  /** Estimated gas, in source chain native asset base units. */
  gas: string;
  /** Minimum amount received, in destination asset base units. */
  minReceived: string;
  /** Slippage tolerance in basis points. */
  slippageBps: number;
  validity: ProviderQuoteValidityWindow;
}

/** Snapshot of a quote comparison, used for regression testing. */
export interface QuoteComparisonSnapshot {
  /** Schema version of the snapshot format. */
  version: number;
  /** Deterministic identifier of the comparison input. */
  id: string;
  /** Route identity the snapshot was produced for. */
  routeId: string;
  /** Timestamp the snapshot was captured. */
  capturedAt: number;
  /** Normalised quotes included in the comparison, keyed by provider. */
  quotes: NormalizedQuote[];
  /** Provider failures observed during the comparison. */
  failures: QuoteProviderResult[];
  /** Selected provider, or `null` when no safe route was available. */
  selectedProvider: string | null;
  /** Reason the selection was made (or refused). */
  selectionReason: string;
}

/** Bounded fallback configuration for quote providers. */
export interface QuoteProviderTimeoutConfig {
  /** Per-provider timeout budget, in milliseconds. */
  timeoutMs: number;
  /** Overall deadline for the whole comparison, in milliseconds. */
  overallDeadlineMs: number;
  /** Maximum number of providers consulted concurrently. */
  maxConcurrentProviders: number;
  /** Whether a provider failure may fall back to the next provider. */
  allowFallback: boolean;
}

/** Execution-time preconditions revalidated before broadcasting a route. */
export interface RouteExecutionPreconditions {
  /** Expected chain ID of the destination chain. */
  chainId: string;
  /** Expected contract targets for every hop. */
  targetContracts: string[];
  /** Required balance of the source asset, in base units. */
  requiredBalance: string;
  /** Required allowance for the source asset, in base units. */
  requiredAllowance: string;
  /** Route identity that must still match the quote being executed. */
  routeId: string;
  /** Quote validity window that must not have expired. */
  validity: ProviderQuoteValidityWindow;
}
