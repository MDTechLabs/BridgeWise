import { Injectable, Logger } from '@nestjs/common';

/**
 * Supported chain configurations with detailed metadata
 */
export interface ChainConfig {
  chainId: number;
  name: string;
  symbol: string;
  isEVM: boolean;
  rpcUrl?: string;
  explorerUrl?: string;
  nativeCurrency: {
    name: string;
    symbol: string;
    decimals: number;
  };
}

/**
 * Bridge provider compatibility configuration
 */
export interface BridgeCompatibility {
  bridgeName: string;
  supportedPairs: Array<[number, number]>; // [fromChainId, toChainId]
  isAvailable: boolean;
  maintenanceMode?: boolean;
}

/**
 * Error thrown when an invalid chain pair is provided for bridging.
 */
export class InvalidChainPairError extends Error {
  constructor(
    fromChainId: number | string,
    toChainId: number | string,
    public reason?: string,
  ) {
    super(`Invalid chain pair: ${fromChainId} -> ${toChainId}${reason ? ` (${reason})` : ''}`);
    this.name = 'InvalidChainPairError';
  }
}

/**
 * Error thrown when a hop (chain/asset) fails registry validation.
 */
export class InvalidHopError extends Error {
  constructor(
    public hopIndex: number,
    public reason: string,
  ) {
    super(`Invalid hop at index ${hopIndex}: ${reason}`);
    this.name = 'InvalidHopError';
  }
}

/**
 * Normalized asset identifier. Native tokens are represented with the
 * sentinel address `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE` so that native
 * and wrapped-native representations of the same underlying asset can be
 * compared and validated consistently.
 */
export interface NormalizedAsset {
  chainId: number;
  /** Lowercased address, or the native sentinel for native tokens. */
  address: string;
  symbol: string;
  decimals: number;
  isNative: boolean;
  /** Address of the wrapped-native token on this chain, if known. */
  wrappedAddress?: string;
}

/**
 * A single hop in a route: a chain plus the asset being moved on that chain.
 */
export interface RouteHop {
  chainId: number | string;
  asset: string;
  symbol?: string;
  decimals?: number;
}

/**
 * Result of validating a route's hops against the registry.
 */
export interface HopValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  normalizedHops: NormalizedAsset[];
}

export const NATIVE_TOKEN_SENTINEL = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const NATIVE_ALIASES = new Set(['native', 'eth', 'ether', '0x0000000000000000000000000000000000000000', NATIVE_TOKEN_SENTINEL]);
const ADDRESS_REGEX = /^0x[0-9a-fA-F]{40}$/;

/**
 * Validation result with detailed error information
 */
export interface ChainValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  supportedBridges: string[];
  alternativeRoutes?: Array<{ from: number | string; to: number | string; bridge: string }>;
}

/**
 * A single hop in a multi-hop route.
 */
export interface RouteHop {
  fromChainId: number;
  toChainId: number;
  bridge?: string;
  /** Optional contract target (e.g. bridge router) that must be a valid address. */
  contractTarget?: string;
}

/**
 * Full route descriptor used for execution-time revalidation.
 */
export interface RouteDescriptor {
  sourceChainId: number;
  destinationChainId: number;
  hops: RouteHop[];
  /** Optional expected chain ID reported by the provider/RPC for revalidation. */
  expectedChainId?: number;
}

/**
 * Structured result of validating a full route (source, intermediaries, destination).
 */
export interface RouteValidationResult {
  isValid: boolean;
  errors: string[];
  warnings: string[];
  /** Per-hop validation results, aligned with the input hops. */
  hopResults: Array<{
    index: number;
    fromChainId: number;
    toChainId: number;
    isValid: boolean;
    errors: string[];
    supportedBridges: string[];
  }>;
  /** Unsupported intermediary chain IDs encountered in the route. */
  unsupportedIntermediaryChains: number[];
  /** Invalid contract targets encountered in the route. */
  invalidContractTargets: Array<{ index: number; target: string; reason: string }>;
}

const ADDRESS_REGEX = /^0x[a-fA-F0-9]{40}$/;

/**
 * Enhanced validator for chain pairs in cross-chain transfers.
 * Validates chain support, bridge compatibility, and provides alternative route suggestions.
 */
@Injectable()
export class ChainValidator {
  private readonly logger = new Logger(ChainValidator.name);

  // Comprehensive chain registry with metadata
  private readonly chainRegistry: Map<number, ChainConfig> = new Map([
    [1, {
      chainId: 1,
      name: 'Ethereum',
      symbol: 'ETH',
      isEVM: true,
      explorerUrl: 'https://etherscan.io',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    }],
    [137, {
      chainId: 137,
      name: 'Polygon',
      symbol: 'MATIC',
      isEVM: true,
      explorerUrl: 'https://polygonscan.com',
      nativeCurrency: { name: 'MATIC', symbol: 'MATIC', decimals: 18 },
    }],
    [56, {
      chainId: 56,
      name: 'BNB Smart Chain',
      symbol: 'BNB',
      isEVM: true,
      explorerUrl: 'https://bscscan.com',
      nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
    }],
    [42161, {
      chainId: 42161,
      name: 'Arbitrum One',
      symbol: 'ARB',
      isEVM: true,
      explorerUrl: 'https://arbiscan.io',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    }],
    [10, {
      chainId: 10,
      name: 'Optimism',
      symbol: 'OP',
      isEVM: true,
      explorerUrl: 'https://optimistic.etherscan.io',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    }],
    [8453, {
      chainId: 8453,
      name: 'Base',
      symbol: 'BASE',
      isEVM: true,
      explorerUrl: 'https://basescan.org',
      nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    }],
    [43114, {
      chainId: 43114,
      name: 'Avalanche C-Chain',
      symbol: 'AVAX',
      isEVM: true,
      explorerUrl: 'https://snowtrace.io',
      nativeCurrency: { name: 'Avalanche', symbol: 'AVAX', decimals: 18 },
    }],
    [100, {
      chainId: 100,
      name: 'Gnosis Chain',
      symbol: 'xDAI',
      isEVM: true,
      explorerUrl: 'https://gnosisscan.io',
      nativeCurrency: { name: 'xDAI', symbol: 'xDAI', decimals: 18 },
    }],
  ]);

  // Supported asset registry: chainId -> (lowercased address -> asset metadata)
  private readonly assetRegistry: Map<number, Map<string, NormalizedAsset>> = new Map();

  // Bridge compatibility matrix
  private readonly bridgeCompatibilities: BridgeCompatibility[] = [
    {
      bridgeName: 'Stargate',
      supportedPairs: [
        [1, 137], [1, 56], [1, 42161], [1, 10], [1, 8453], [1, 43114],
        [137, 1], [137, 56], [137, 42161], [137, 10], [137, 8453],
        [56, 1], [56, 137], [56, 42161], [56, 10], [56, 43114],
        [42161, 1], [42161, 137], [42161, 10], [42161, 8453],
        [10, 1], [10, 137], [10, 42161], [10, 8453],
        [8453, 1], [8453, 42161], [8453, 10],
        [43114, 1], [43114, 56],
      ],
      isAvailable: true,
    },
    {
      bridgeName: 'Hop Protocol',
      supportedPairs: [
        [1, 137], [1, 42161], [1, 10], [1, 8453], [1, 100],
        [137, 1], [137, 42161], [137, 10], [137, 8453],
        [42161, 1], [42161, 137], [42161, 10], [42161, 8453],
        [10, 1], [10, 137], [10, 42161], [10, 8453],
        [8453, 1], [8453, 137], [8453, 42161], [8453, 10],
      ],
      isAvailable: true,
    },
    {
      bridgeName: 'Across Protocol',
      supportedPairs: [
        [1, 137], [1, 42161], [1, 10], [1, 8453],
        [137, 1], [137, 42161], [137, 10],
        [42161, 1], [42161, 137], [42161, 10], [42161, 8453],
        [10, 1], [10, 137], [10, 42161], [10, 8453],
        [8453, 1], [8453, 42161], [8453, 10],
      ],
      isAvailable: true,
    },
    {
      bridgeName: 'Synapse',
      supportedPairs: [
        [1, 137], [1, 56], [1, 42161], [1, 10], [1, 43114],
        [137, 1], [137, 56], [137, 42161], [137, 10], [137, 43114],
        [56, 1], [56, 137], [56, 42161], [56, 43114],
        [42161, 1], [42161, 137], [42161, 10],
        [10, 1], [10, 137], [10, 42161],
        [43114, 1], [43114, 137], [43114, 56],
      ],
      isAvailable: true,
    },
  ];

  constructor() {
    this.seedAssetRegistry();
  }

  /**
   * Seed the asset registry with native and wrapped-native assets for each
   * supported chain. Wrapped-native addresses are canonical per chain.
   */
  private seedAssetRegistry(): void {
    const wrappedNative: Record<number, { address: string; symbol: string }> = {
      1: { address: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2', symbol: 'WETH' },
      137: { address: '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270', symbol: 'WMATIC' },
      56: { address: '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c', symbol: 'WBNB' },
      42161: { address: '0x82af49447d8a07e3bd95bd0d56f35241523fbab1', symbol: 'WETH' },
      10: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH' },
      8453: { address: '0x4200000000000000000000000000000000000006', symbol: 'WETH' },
      43114: { address: '0xb31f66aa3c1e785363f0875a1b74e27b85fd66c7', symbol: 'WAVAX' },
      100: { address: '0xe91d153e0b41518a2ce8dd3d7944fa863463a97d', symbol: 'WXDAI' },
    };

    for (const chain of this.chainRegistry.values()) {
      const assets = new Map<string, NormalizedAsset>();
      const wrapped = wrappedNative[chain.chainId];

      assets.set(NATIVE_TOKEN_SENTINEL, {
        chainId: chain.chainId,
        address: NATIVE_TOKEN_SENTINEL,
        symbol: chain.nativeCurrency.symbol,
        decimals: chain.nativeCurrency.decimals,
        isNative: true,
        wrappedAddress: wrapped?.address,
      });

      if (wrapped) {
        assets.set(wrapped.address, {
          chainId: chain.chainId,
          address: wrapped.address,
          symbol: wrapped.symbol,
          decimals: chain.nativeCurrency.decimals,
          isNative: false,
          wrappedAddress: wrapped.address,
        });
      }

      this.assetRegistry.set(chain.chainId, assets);
    }
  }

  /**
   * Register an additional supported asset on a chain.
   */
  registerAsset(chainId: number, asset: Omit<NormalizedAsset, 'chainId' | 'address'> & { address: string }): void {
    if (!this.chainRegistry.has(chainId)) {
      throw new Error(`Cannot register asset on unsupported chain ${chainId}`);
    }
    const address = asset.address.toLowerCase();
    if (!ADDRESS_REGEX.test(address)) {
      throw new Error(`Malformed asset address: ${asset.address}`);
    }
    const assets = this.assetRegistry.get(chainId)!;
    assets.set(address, { ...asset, chainId, address });
  }

  /**
   * Normalize a raw asset identifier (native alias, sentinel, or address) into
   * a canonical NormalizedAsset for the given chain. Returns undefined if the
   * identifier is malformed or not in the supported asset registry.
   */
  normalizeAsset(chainId: number, rawAsset: string): NormalizedAsset | undefined {
    if (typeof rawAsset !== 'string' || rawAsset.trim().length === 0) {
      return undefined;
    }
    const assets = this.assetRegistry.get(chainId);
    if (!assets) return undefined;

    const trimmed = rawAsset.trim();
    const lower = trimmed.toLowerCase();

    if (NATIVE_ALIASES.has(lower)) {
      return assets.get(NATIVE_TOKEN_SENTINEL);
    }

    if (!ADDRESS_REGEX.test(trimmed)) {
      return undefined;
    }

    return assets.get(lower);
  }

  /**
   * Validate every hop of a route against the supported chain/asset registry.
   * Rejects unsupported chains, malformed provider data, and unsupported assets.
   */
  validateRouteHops(hops: RouteHop[]): HopValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const normalizedHops: NormalizedAsset[] = [];

    if (!Array.isArray(hops) || hops.length === 0) {
      return {
        isValid: false,
        errors: ['Route must contain at least one hop'],
        warnings,
        normalizedHops,
      };
    }

    hops.forEach((hop, index) => {
      if (!hop || typeof hop !== 'object') {
        errors.push(`Hop ${index}: malformed hop data`);
        return;
      }

      const chainId = typeof hop.chainId === 'string' ? Number(hop.chainId) : hop.chainId;
      if (!Number.isInteger(chainId) || !this.chainRegistry.has(chainId)) {
        errors.push(`Hop ${index}: unsupported chain ID ${String(hop.chainId)}`);
        return;
      }

      if (typeof hop.asset !== 'string') {
        errors.push(`Hop ${index}: malformed asset identifier`);
        return;
      }

      const normalized = this.normalizeAsset(chainId, hop.asset);
      if (!normalized) {
        errors.push(`Hop ${index}: asset ${hop.asset} is not supported on chain ${chainId}`);
        return;
      }

      if (hop.symbol && hop.symbol.toUpperCase() !== normalized.symbol.toUpperCase()) {
        warnings.push(
          `Hop ${index}: provider symbol ${hop.symbol} differs from registry symbol ${normalized.symbol}`,
        );
      }

      if (hop.decimals !== undefined && hop.decimals !== normalized.decimals) {
        errors.push(
          `Hop ${index}: provider decimals ${hop.decimals} do not match registry decimals ${normalized.decimals}`,
        );
        return;
      }

      normalizedHops.push(normalized);
    });

    // Adjacent hops must not repeat the same chain (no self-loops).
    for (let i = 1; i < normalizedHops.length; i++) {
      if (normalizedHops[i].chainId === normalizedHops[i - 1].chainId) {
        errors.push(`Hop ${i}: consecutive hops on the same chain ${normalizedHops[i].chainId}`);
      }
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
      normalizedHops,
    };
  }

  /**
   * Validate route hops and throw InvalidHopError on the first failure.
   */
  validateRouteHopsOrThrow(hops: RouteHop[]): NormalizedAsset[] {
    const result = this.validateRouteHops(hops);
    if (!result.isValid) {
      const firstError = result.errors[0] ?? 'Unknown hop validation error';
      const match = /^Hop (\d+):/.exec(firstError);
      const hopIndex = match ? Number(match[1]) : -1;
      throw new InvalidHopError(hopIndex, result.errors.join('; '));
    }
    return result.normalizedHops;
  }

  /**
   * Validate chain pair and return comprehensive validation result
   */
  validateChainPairComprehensive(
    fromChainId: number | string,
    toChainId: number | string,
  ): ChainValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];

    // Convert string chain IDs to numbers if needed
    const fromId = typeof fromChainId === 'string' ? Number(fromChainId) : fromChainId;
    const toId = typeof toChainId === 'string' ? Number(toChainId) : toChainId;

    if (!Number.isInteger(fromId) || !Number.isInteger(toId)) {
      errors.push('Chain IDs must be valid integers');
      return {
        isValid: false,
        errors,
        warnings,
        supportedBridges: [],
      };
    }

    // Check if chains exist in registry
    const fromChain = this.chainRegistry.get(fromId);
    const toChain = this.chainRegistry.get(toId);

    if (!fromChain) {
      errors.push(`Source chain ID ${fromChainId} is not supported`);
    }

    if (!toChain) {
      errors.push(`Destination chain ID ${toChainId} is not supported`);
    }

    // Check for same-chain transfer
    if (fromId === toId) {
      errors.push('Source and destination chains must be different');
    }

    // Find bridges that support this pair
    const supportedBridges = this.getSupportedBridgesForPair(fromId, toId);

    if (supportedBridges.length === 0 && errors.length === 0) {
      errors.push(`No bridge supports the route ${fromChain?.name || fromId} → ${toChain?.name || toId}`);
      
      // Suggest alternative routes
      const alternatives = this.findAlternativeRoutes(fromId, toId);
      if (alternatives.length > 0) {
        warnings.push('Consider these alternative routes');
      }

      return {
        isValid: false,
        errors,
        warnings,
        supportedBridges,
        alternativeRoutes: alternatives,
      };
    }

    // Check for bridge maintenance
    const maintenanceBridges = supportedBridges.filter(bridge => {
      const compat = this.bridgeCompatibilities.find(b => b.bridgeName === bridge);
      return compat?.maintenanceMode;
    });

    if (maintenanceBridges.length > 0) {
      warnings.push(`These bridges are in maintenance mode: ${maintenanceBridges.join(', ')}`);
    }

    // Log successful validation
    if (errors.length === 0) {
      this.logger.debug(
        `Chain pair validated: ${fromChain?.name} (${fromId}) → ${toChain?.name} (${toId}), ` +
        `Available bridges: ${supportedBridges.join(', ')}`,
      );
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
      supportedBridges,
    };
  }

  /**
   * Get all bridges supporting a specific chain pair
   */
  getSupportedBridgesForPair(fromChainId: number, toChainId: number): string[] {
    return this.bridgeCompatibilities
      .filter(bridge => {
        if (!bridge.isAvailable) return false;
        return bridge.supportedPairs.some(
          ([from, to]) => from === fromChainId && to === toChainId,
        );
      })
      .map(bridge => bridge.bridgeName);
  }

  /**
   * Find alternative routes when direct route is not available
   */
  private findAlternativeRoutes(
    fromChainId: number,
    toChainId: number,
  ): Array<{ from: number; to: number; bridge: string }> {
    const alternatives: Array<{ from: number; to: number; bridge: string }> = [];

    // Check reverse route
    this.bridgeCompatibilities.forEach(bridge => {
      if (!bridge.isAvailable) return;

      const hasReverse = bridge.supportedPairs.some(
        ([from, to]) => from === toChainId && to === fromChainId,
      );

      if (hasReverse) {
        alternatives.push({
          from: toChainId,
          to: fromChainId,
          bridge: bridge.bridgeName,
        });
      }
    });

    return alternatives.slice(0, 3); // Return max 3 alternatives
  }

  /**
   * Validates that the given chain pair is supported for bridging.
   * @param fromChainId - The source chain ID
   * @param toChainId - The destination chain ID
   * @throws InvalidChainPairError if the chain pair is not supported
   */
  validateChainPair(fromChainId: number, toChainId: number): void {
    const result = this.validateChainPairComprehensive(fromChainId, toChainId);

    if (!result.isValid) {
      const reason = result.errors.join('; ');
      throw new InvalidChainPairError(fromChainId, toChainId, reason);
    }
  }

  /**
   * Checks if a chain ID is supported.
   * @param chainId - The chain ID to check
   * @returns true if the chain is supported, false otherwise
   */
  isChainSupported(chainId: number): boolean {
    return this.chainRegistry.has(chainId);
  }

  /**
   * Checks if an asset is supported on a chain (native aliases and
   * wrapped-native identifiers are normalized before lookup).
   */
  isAssetSupported(chainId: number, asset: string): boolean {
    return this.normalizeAsset(chainId, asset) !== undefined;
  }

  /**
   * Returns the wrapped-native address for a chain, if known.
   */
  getWrappedNativeAddress(chainId: number): string | undefined {
    return this.assetRegistry.get(chainId)?.get(NATIVE_TOKEN_SENTINEL)?.wrappedAddress;
  }

  /**
   * Gets the list of supported chain IDs.
   * @returns An array of supported chain IDs
   */
  getSupportedChains(): number[] {
    return Array.from(this.chainRegistry.keys());
  }

  /**
   * Get chain configuration by ID
   */
  getChainConfig(chainId: number): ChainConfig | undefined {
    return this.chainRegistry.get(chainId);
  }

  /**
   * Get all available bridge providers
   */
  getAvailableBridges(): string[] {
    return this.bridgeCompatibilities
      .filter(b => b.isAvailable)
      .map(b => b.bridgeName);
  }

  /**
   * Update bridge availability status
   */
  setBridgeAvailability(bridgeName: string, isAvailable: boolean): void {
    const bridge = this.bridgeCompatibilities.find(b => b.bridgeName === bridgeName);
    if (bridge) {
      bridge.isAvailable = isAvailable;
      this.logger.log(`Bridge ${bridgeName} availability updated: ${isAvailable}`);
    }
  }

  /**
   * Set bridge maintenance mode
   */
  setBridgeMaintenance(bridgeName: string, maintenanceMode: boolean): void {
    const bridge = this.bridgeCompatibilities.find(b => b.bridgeName === bridgeName);
    if (bridge) {
      bridge.maintenanceMode = maintenanceMode;
      this.logger.log(`Bridge ${bridgeName} maintenance mode: ${maintenanceMode}`);
    }
  }

  /**
   * Validate a full route (source, intermediaries, destination) for execution-time
   * revalidation. Verifies that every chain in the route is supported, that each hop
   * has bridge compatibility, and that any contract targets are well-formed addresses.
   *
   * @param route - The route descriptor to validate
   * @returns Structured validation result with per-hop errors
   */
  validateRoute(route: RouteDescriptor): RouteValidationResult {
    const errors: string[] = [];
    const warnings: string[] = [];
    const hopResults: RouteValidationResult['hopResults'] = [];
    const unsupportedIntermediaryChains: number[] = [];
    const invalidContractTargets: RouteValidationResult['invalidContractTargets'] = [];

    // Revalidate expected chain ID if provided by the provider/RPC.
    if (route.expectedChainId !== undefined && route.expectedChainId !== route.sourceChainId) {
      errors.push(
        `Chain ID mismatch: expected ${route.sourceChainId} but provider reported ${route.expectedChainId}`,
      );
    }

    // Validate source and destination chains.
    if (!this.isChainSupported(route.sourceChainId)) {
      errors.push(`Source chain ID ${route.sourceChainId} is not supported`);
    }
    if (!this.isChainSupported(route.destinationChainId)) {
      errors.push(`Destination chain ID ${route.destinationChainId} is not supported`);
    }
    if (route.sourceChainId === route.destinationChainId) {
      errors.push('Source and destination chains must be different');
    }

    if (!Array.isArray(route.hops) || route.hops.length === 0) {
      errors.push('Route must contain at least one hop');
      return {
        isValid: false,
        errors,
        warnings,
        hopResults,
        unsupportedIntermediaryChains,
        invalidContractTargets,
      };
    }

    // Validate hop continuity: first hop must start at source, last must end at destination,
    // and each hop must chain into the next.
    const firstHop = route.hops[0];
    const lastHop = route.hops[route.hops.length - 1];
    if (firstHop.fromChainId !== route.sourceChainId) {
      errors.push(
        `First hop starts at chain ${firstHop.fromChainId} but source chain is ${route.sourceChainId}`,
      );
    }
    if (lastHop.toChainId !== route.destinationChainId) {
      errors.push(
        `Last hop ends at chain ${lastHop.toChainId} but destination chain is ${route.destinationChainId}`,
      );
    }

    route.hops.forEach((hop, index) => {
      const hopErrors: string[] = [];

      // Continuity check between consecutive hops.
      if (index > 0) {
        const prevHop = route.hops[index - 1];
        if (prevHop.toChainId !== hop.fromChainId) {
          hopErrors.push(
            `Hop ${index} starts at chain ${hop.fromChainId} but previous hop ended at ${prevHop.toChainId}`,
          );
        }
      }

      // Every hop chain must be supported.
      if (!this.isChainSupported(hop.fromChainId)) {
        hopErrors.push(`Hop ${index} source chain ID ${hop.fromChainId} is not supported`);
        if (index > 0 && index < route.hops.length - 1) {
          unsupportedIntermediaryChains.push(hop.fromChainId);
        }
      }
      if (!this.isChainSupported(hop.toChainId)) {
        hopErrors.push(`Hop ${index} destination chain ID ${hop.toChainId} is not supported`);
        if (index < route.hops.length - 1) {
          unsupportedIntermediaryChains.push(hop.toChainId);
        }
      }

      // Same-chain hop is invalid.
      if (hop.fromChainId === hop.toChainId) {
        hopErrors.push(`Hop ${index} has identical source and destination chain ${hop.fromChainId}`);
      }

      // Bridge compatibility for the hop pair.
      const supportedBridges = this.getSupportedBridgesForPair(hop.fromChainId, hop.toChainId);
      if (supportedBridges.length === 0) {
        hopErrors.push(
          `No bridge supports hop ${index}: ${hop.fromChainId} → ${hop.toChainId}`,
        );
      } else if (hop.bridge && !supportedBridges.includes(hop.bridge)) {
        hopErrors.push(
          `Bridge ${hop.bridge} does not support hop ${index}: ${hop.fromChainId} → ${hop.toChainId}`,
        );
      }

      // Contract target validation (if provided).
      if (hop.contractTarget !== undefined) {
        if (typeof hop.contractTarget !== 'string' || !ADDRESS_REGEX.test(hop.contractTarget)) {
          const reason = 'Contract target is not a valid EVM address';
          hopErrors.push(`Hop ${index}: ${reason}`);
          invalidContractTargets.push({ index, target: String(hop.contractTarget), reason });
        }
      }

      hopResults.push({
        index,
        fromChainId: hop.fromChainId,
        toChainId: hop.toChainId,
        isValid: hopErrors.length === 0,
        errors: hopErrors,
        supportedBridges,
      });

      errors.push(...hopErrors);
    });

    // Deduplicate unsupported intermediary chains.
    const uniqueUnsupported = Array.from(new Set(unsupportedIntermediaryChains));

    if (errors.length === 0) {
      this.logger.debug(
        `Route validated: ${route.sourceChainId} → ${route.destinationChainId} ` +
        `(${route.hops.length} hop(s))`,
      );
    }

    return {
      isValid: errors.length === 0,
      errors,
      warnings,
      hopResults,
      unsupportedIntermediaryChains: uniqueUnsupported,
      invalidContractTargets,
    };
  }

  /**
   * Throws InvalidChainPairError if the full route fails validation.
   */
  validateRouteOrThrow(route: RouteDescriptor): void {
    const result = this.validateRoute(route);
    if (!result.isValid) {
      throw new InvalidChainPairError(
        route.sourceChainId,
        route.destinationChainId,
        result.errors.join('; '),
      );
    }
  }
}
