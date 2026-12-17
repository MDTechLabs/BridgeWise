export const stellarRpcFixtures = {};

/**
 * Deterministic Stellar fixtures used by routing, quote and execution tests.
 *
 * All values are synthetic and must never be treated as production data.
 * Fixtures are intentionally frozen so tests can assert on deep equality and
 * snapshot comparisons without accidental mutation.
 */

export const STELLAR_CHAIN_ID = "stellar:testnet";
export const STELLAR_NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";

export const STELLAR_NATIVE_ASSET = "native";
export const STELLAR_WRAPPED_NATIVE_ASSET =
  "USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";

export const STELLAR_ACCOUNTS = Object.freeze({
  source: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF",
  destination: "GBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBX",
  issuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  router: "GCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCD",
  bridge: "GDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDE",
});

export const STELLAR_ASSET_REGISTRY = Object.freeze({
  [STELLAR_CHAIN_ID]: Object.freeze({
    native: Object.freeze({
      code: "XLM",
      issuer: null,
      canonical: STELLAR_NATIVE_ASSET,
      decimals: 7,
      wrapped: false,
    }),
    wrappedNative: Object.freeze({
      code: "USDC",
      issuer: STELLAR_ACCOUNTS.issuer,
      canonical: STELLAR_WRAPPED_NATIVE_ASSET,
      decimals: 7,
      wrapped: true,
    }),
  }),
});

export const STELLAR_QUOTE_VALIDITY_WINDOW_MS = 30_000;

export const STELLAR_VALID_ROUTE_FIXTURE = Object.freeze({
  routeId: "stellar-testnet-xlm-usdc-valid",
  chainId: STELLAR_CHAIN_ID,
  networkPassphrase: STELLAR_NETWORK_PASSPHRASE,
  sourceAsset: STELLAR_NATIVE_ASSET,
  destinationAsset: STELLAR_WRAPPED_NATIVE_ASSET,
  sourceAccount: STELLAR_ACCOUNTS.source,
  destinationAccount: STELLAR_ACCOUNTS.destination,
  amountIn: "100000000",
  amountOut: "98500000",
  minimumReceived: "97515000",
  principal: "100000000",
  fees: Object.freeze({
    bridgeFee: "500000",
    networkFee: "100000",
    providerFee: "250000",
    total: "850000",
  }),
  gas: Object.freeze({
    baseFeeStroops: "100",
    estimatedStroops: "100000",
  }),
  slippageBps: 100,
  issuedAt: 1_700_000_000_000,
  expiresAt: 1_700_000_030_000,
  hops: Object.freeze([
    Object.freeze({
      index: 0,
      chainId: STELLAR_CHAIN_ID,
      sourceAsset: STELLAR_NATIVE_ASSET,
      destinationAsset: STELLAR_WRAPPED_NATIVE_ASSET,
      contractTarget: STELLAR_ACCOUNTS.router,
      amountIn: "100000000",
      amountOut: "98500000",
      minimumReceived: "97515000",
      liquidity: "1000000000000",
    }),
  ]),
  provider: "stellar-test-provider",
  simulated: true,
  reverted: false,
});

export const STELLAR_STALE_QUOTE_FIXTURE = Object.freeze({
  ...STELLAR_VALID_ROUTE_FIXTURE,
  routeId: "stellar-testnet-xlm-usdc-stale",
  issuedAt: 1_699_999_000_000,
  expiresAt: 1_699_999_030_000,
});

export const STELLAR_MALFORMED_PROVIDER_RESPONSES = Object.freeze({
  missingAmountOut: Object.freeze({
    ...STELLAR_VALID_ROUTE_FIXTURE,
    amountOut: undefined,
  }),
  negativeAmountIn: Object.freeze({
    ...STELLAR_VALID_ROUTE_FIXTURE,
    amountIn: "-100000000",
  }),
  nonNumericAmountOut: Object.freeze({
    ...STELLAR_VALID_ROUTE_FIXTURE,
    amountOut: "not-a-number",
  }),
  unknownChain: Object.freeze({
    ...STELLAR_VALID_ROUTE_FIXTURE,
    chainId: "stellar:unknown-network",
  }),
  unknownAsset: Object.freeze({
    ...STELLAR_VALID_ROUTE_FIXTURE,
    destinationAsset: "FAKE:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  }),
  untrustedContractTarget: Object.freeze({
    ...STELLAR_VALID_ROUTE_FIXTURE,
    hops: Object.freeze([
      Object.freeze({
        ...STELLAR_VALID_ROUTE_FIXTURE.hops[0],
        contractTarget: "GZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZE",
      }),
    ]),
  }),
  emptyHops: Object.freeze({
    ...STELLAR_VALID_ROUTE_FIXTURE,
    hops: Object.freeze([]),
  }),
  malformedJson: "{ \"routeId\": \"stellar-testnet-xlm-usdc-valid\", ",
});

export const STELLAR_LOW_LIQUIDITY_FIXTURE = Object.freeze({
  ...STELLAR_VALID_ROUTE_FIXTURE,
  routeId: "stellar-testnet-xlm-usdc-low-liquidity",
  amountIn: "1000000000000",
  amountOut: "1000000",
  minimumReceived: "990000",
  hops: Object.freeze([
    Object.freeze({
      ...STELLAR_VALID_ROUTE_FIXTURE.hops[0],
      amountIn: "1000000000000",
      amountOut: "1000000",
      minimumReceived: "990000",
      liquidity: "5000000",
    }),
  ]),
});

export const STELLAR_REVERTED_EXECUTION_FIXTURE = Object.freeze({
  routeId: "stellar-testnet-xlm-usdc-reverted",
  chainId: STELLAR_CHAIN_ID,
  networkPassphrase: STELLAR_NETWORK_PASSPHRASE,
  transactionHash:
    "0000000000000000000000000000000000000000000000000000000000000000",
  status: "reverted",
  reverted: true,
  errorCode: "tx_failed",
  errorMessage: "Transaction failed: op_underfunded",
  ledger: 123456,
  resultXdr: "AAAAAAAAAGT/////AAAAAQAAAAAAAAAB////+wAAAAA=",
  events: Object.freeze([
    Object.freeze({
      type: "contract",
      contractId: STELLAR_ACCOUNTS.router,
      topics: Object.freeze(["transfer", STELLAR_NATIVE_ASSET]),
      data: Object.freeze({ amount: "100000000", success: false }),
    }),
  ]),
});

export const STELLAR_NATIVE_WRAPPED_NORMALIZATION_FIXTURES = Object.freeze({
  nativeVariants: Object.freeze([
    "native",
    "NATIVE",
    " Native ",
    "XLM",
    "xlm",
    "stellar:native",
  ]),
  wrappedNativeVariants: Object.freeze([
    STELLAR_WRAPPED_NATIVE_ASSET,
    `USDC:${STELLAR_ACCOUNTS.issuer}`,
    `usdc:${STELLAR_ACCOUNTS.issuer}`,
    ` USDC:${STELLAR_ACCOUNTS.issuer} `,
  ]),
  expectedCanonical: Object.freeze({
    native: STELLAR_NATIVE_ASSET,
    wrappedNative: STELLAR_WRAPPED_NATIVE_ASSET,
  }),
  invalidVariants: Object.freeze([
    "",
    "   ",
    "USDC",
    `USDC:${STELLAR_ACCOUNTS.issuer}:extra`,
    "native:issuer",
  ]),
});

export const STELLAR_PROVIDER_TIMEOUT_FIXTURES = Object.freeze({
  slowProvider: Object.freeze({
    provider: "stellar-slow-provider",
    delayMs: 5_000,
    response: STELLAR_VALID_ROUTE_FIXTURE,
  }),
  failingProvider: Object.freeze({
    provider: "stellar-failing-provider",
    error: "ETIMEDOUT",
  }),
  boundedFallback: Object.freeze({
    timeoutMs: 250,
    maxAttempts: 2,
    allowUnsafeFallback: false,
  }),
});

export const stellarQuoteComparisonSnapshot = Object.freeze({
  routeId: STELLAR_VALID_ROUTE_FIXTURE.routeId,
  chainId: STELLAR_CHAIN_ID,
  sourceAsset: STELLAR_NATIVE_ASSET,
  destinationAsset: STELLAR_WRAPPED_NATIVE_ASSET,
  principal: STELLAR_VALID_ROUTE_FIXTURE.principal,
  fees: STELLAR_VALID_ROUTE_FIXTURE.fees,
  gas: STELLAR_VALID_ROUTE_FIXTURE.gas,
  minimumReceived: STELLAR_VALID_ROUTE_FIXTURE.minimumReceived,
  amountOut: STELLAR_VALID_ROUTE_FIXTURE.amountOut,
  slippageBps: STELLAR_VALID_ROUTE_FIXTURE.slippageBps,
  hopCount: STELLAR_VALID_ROUTE_FIXTURE.hops.length,
});

export const stellarFixtures = Object.freeze({
  chainId: STELLAR_CHAIN_ID,
  networkPassphrase: STELLAR_NETWORK_PASSPHRASE,
  accounts: STELLAR_ACCOUNTS,
  assetRegistry: STELLAR_ASSET_REGISTRY,
  validRoute: STELLAR_VALID_ROUTE_FIXTURE,
  staleQuote: STELLAR_STALE_QUOTE_FIXTURE,
  malformedProviderResponses: STELLAR_MALFORMED_PROVIDER_RESPONSES,
  lowLiquidity: STELLAR_LOW_LIQUIDITY_FIXTURE,
  revertedExecution: STELLAR_REVERTED_EXECUTION_FIXTURE,
  normalization: STELLAR_NATIVE_WRAPPED_NORMALIZATION_FIXTURES,
  providerTimeouts: STELLAR_PROVIDER_TIMEOUT_FIXTURES,
  quoteComparisonSnapshot: stellarQuoteComparisonSnapshot,
});

export default stellarFixtures;