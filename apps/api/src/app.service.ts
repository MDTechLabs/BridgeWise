import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from './config/config.service';

export interface SupportedAsset {
  chainId: number;
  symbol: string;
  address: string;
  decimals: number;
  minAmount?: string;
  maxAmount?: string;
}

export interface SupportedChain {
  chainId: number;
  name: string;
  rpcUrl?: string;
  enabled: boolean;
}

export interface AssetRegistry {
  chains: SupportedChain[];
  assets: SupportedAsset[];
}

export interface RouteHop {
  chainId: number;
  fromAsset: string;
  toAsset: string;
  bridge?: string;
  contractTarget?: string;
}

export interface RouteDefinition {
  id: string;
  hops: RouteHop[];
  validFrom?: number;
  validUntil?: number;
}

export interface HopValidationResult {
  hopIndex: number;
  valid: boolean;
  reasons: string[];
}

export interface RouteValidationResult {
  routeId: string;
  valid: boolean;
  reasons: string[];
  hops: HopValidationResult[];
}

export interface QuoteEstimate {
  principal: string;
  fees: string;
  gas: string;
  minimumReceived: string;
  currency: string;
}

export interface QuoteSnapshot {
  routeId: string;
  provider: string;
  capturedAt: number;
  validUntil: number;
  estimate: QuoteEstimate;
  slippageBps: number;
  chainId: number;
  inputAsset: string;
  outputAsset: string;
  inputAmount: string;
  routeFingerprint: string;
}

export interface ProviderTimeoutPolicy {
  timeoutMs: number;
  maxFallbackAttempts: number;
  allowFallback: boolean;
}

export interface ProviderAttemptOutcome {
  provider: string;
  status: 'success' | 'timeout' | 'error' | 'rejected';
  durationMs: number;
  reason?: string;
}

export interface BoundedFallbackResult<T> {
  selected?: T;
  provider?: string;
  attempts: ProviderAttemptOutcome[];
  fallbackUsed: boolean;
  failedClosed: boolean;
  reasons: string[];
}

export interface RouteDecisionTelemetry {
  routeId: string;
  chainId: number;
  inputAsset: string;
  outputAsset: string;
  inputAmount: string;
  valid: boolean;
  reasons: string[];
  provider?: string;
  fallbackUsed: boolean;
  failedClosed: boolean;
  timestamp: number;
}

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_FALLBACK_ATTEMPTS = 2;

@Injectable()
export class AppService {
  private readonly logger = new Logger(AppService.name);

  constructor(private readonly configService: ConfigService) {}

  getHello(): string {
    const env = this.configService.get('nodeEnv');
    const port = this.configService.get('server').port;
    return `BridgeWise is running in ${env} mode on port ${port}`;
  }

  getDatabaseInfo(): object {
    return {
      host: this.configService.get('database').host,
      database: this.configService.get('database').database,
      ssl: this.configService.get('database').ssl,
    };
  }

  getRpcUrls(): object {
    return this.configService.get('rpc');
  }

  /**
   * Returns the supported asset registry. External/provider data is never
   * trusted as a source of truth; only this registry defines what is routable.
   */
  getSupportedAssetRegistry(): AssetRegistry {
    const registry = this.configService.get('assetRegistry') as
      | Partial<AssetRegistry>
      | undefined;

    const chains: SupportedChain[] = Array.isArray(registry?.chains)
      ? registry!.chains
          .filter(
            (c): c is SupportedChain =>
              !!c &&
              typeof c.chainId === 'number' &&
              Number.isInteger(c.chainId) &&
              c.chainId > 0 &&
              typeof c.name === 'string' &&
              c.name.length > 0,
          )
          .map((c) => ({
            chainId: c.chainId,
            name: c.name,
            enabled: c.enabled !== false,
          }))
      : [];

    const assets: SupportedAsset[] = Array.isArray(registry?.assets)
      ? registry!.assets
          .filter(
            (a): a is SupportedAsset =>
              !!a &&
              typeof a.chainId === 'number' &&
              Number.isInteger(a.chainId) &&
              a.chainId > 0 &&
              typeof a.symbol === 'string' &&
              a.symbol.length > 0 &&
              typeof a.address === 'string' &&
              a.address.length > 0 &&
              typeof a.decimals === 'number' &&
              Number.isInteger(a.decimals) &&
              a.decimals >= 0,
          )
          .map((a) => ({
            chainId: a.chainId,
            symbol: a.symbol,
            address: a.address,
            decimals: a.decimals,
            minAmount: a.minAmount,
            maxAmount: a.maxAmount,
          }))
      : [];

    return { chains, assets };
  }

  /**
   * Validates every hop of a route against the supported asset registry.
   * Fails closed: any unknown chain/asset or malformed hop invalidates the route.
   */
  validateRouteAgainstRegistry(route: RouteDefinition): RouteValidationResult {
    const registry = this.getSupportedAssetRegistry();
    const enabledChains = new Set(
      registry.chains.filter((c) => c.enabled).map((c) => c.chainId),
    );
    const assetKey = (chainId: number, symbol: string) =>
      `${chainId}:${symbol.toUpperCase()}`;
    const supportedAssets = new Set(
      registry.assets.map((a) => assetKey(a.chainId, a.symbol)),
    );

    const reasons: string[] = [];
    const hops: HopValidationResult[] = [];

    if (!route || typeof route.id !== 'string' || route.id.length === 0) {
      reasons.push('route id is missing or malformed');
    }
    if (!Array.isArray(route?.hops) || route.hops.length === 0) {
      reasons.push('route has no hops');
      return { routeId: route?.id ?? '', valid: false, reasons, hops };
    }

    const now = Date.now();
    if (typeof route.validFrom === 'number' && now < route.validFrom) {
      reasons.push('route is not yet valid');
    }
    if (typeof route.validUntil === 'number' && now > route.validUntil) {
      reasons.push('route validity window has expired');
    }

    route.hops.forEach((hop, index) => {
      const hopReasons: string[] = [];

      if (!hop || typeof hop !== 'object') {
        hopReasons.push('hop is malformed');
        hops.push({ hopIndex: index, valid: false, reasons: hopReasons });
        return;
      }

      if (
        typeof hop.chainId !== 'number' ||
        !Number.isInteger(hop.chainId) ||
        hop.chainId <= 0
      ) {
        hopReasons.push('hop chainId is missing or malformed');
      } else if (!enabledChains.has(hop.chainId)) {
        hopReasons.push(`chain ${hop.chainId} is not supported or disabled`);
      }

      if (typeof hop.fromAsset !== 'string' || hop.fromAsset.length === 0) {
        hopReasons.push('hop fromAsset is missing');
      } else if (
        typeof hop.chainId === 'number' &&
        !supportedAssets.has(assetKey(hop.chainId, hop.fromAsset))
      ) {
        hopReasons.push(
          `fromAsset ${hop.fromAsset} is not supported on chain ${hop.chainId}`,
        );
      }

      if (typeof hop.toAsset !== 'string' || hop.toAsset.length === 0) {
        hopReasons.push('hop toAsset is missing');
      } else if (
        typeof hop.chainId === 'number' &&
        !supportedAssets.has(assetKey(hop.chainId, hop.toAsset))
      ) {
        hopReasons.push(
          `toAsset ${hop.toAsset} is not supported on chain ${hop.chainId}`,
        );
      }

      if (
        hop.contractTarget !== undefined &&
        (typeof hop.contractTarget !== 'string' ||
          hop.contractTarget.length === 0)
      ) {
        hopReasons.push('hop contractTarget is malformed');
      }

      const valid = hopReasons.length === 0;
      if (!valid) {
        reasons.push(`hop ${index}: ${hopReasons.join('; ')}`);
      }
      hops.push({ hopIndex: index, valid, reasons: hopReasons });
    });

    return {
      routeId: route.id ?? '',
      valid: reasons.length === 0 && hops.every((h) => h.valid),
      reasons,
      hops,
    };
  }

  /**
   * Produces a deterministic, secret-free fingerprint for a route so quote
   * snapshots can be compared across regression runs.
   */
  computeRouteFingerprint(route: RouteDefinition): string {
    const parts = (route?.hops ?? []).map(
      (h) =>
        `${h.chainId}:${(h.fromAsset ?? '').toUpperCase()}>${(h.toAsset ?? '').toUpperCase()}:${h.bridge ?? ''}:${h.contractTarget ?? ''}`,
    );
    const payload = `${route?.id ?? ''}|${parts.join('|')}`;
    let hash = 0;
    for (let i = 0; i < payload.length; i += 1) {
      hash = (hash * 31 + payload.charCodeAt(i)) >>> 0;
    }
    return `route-${hash.toString(16).padStart(8, '0')}`;
  }

  /**
   * Builds a quote comparison snapshot with explicit principal, fees, gas and
   * minimum received amounts. Rejects snapshots that are malformed or stale.
   */
  buildQuoteSnapshot(input: {
    route: RouteDefinition;
    provider: string;
    estimate: QuoteEstimate;
    slippageBps: number;
    chainId: number;
    inputAsset: string;
    outputAsset: string;
    inputAmount: string;
    validUntil: number;
    capturedAt?: number;
  }): QuoteSnapshot {
    const capturedAt = input.capturedAt ?? Date.now();
    const routeValidation = this.validateRouteAgainstRegistry(input.route);
    if (!routeValidation.valid) {
      throw new Error(
        `Cannot build quote snapshot for invalid route: ${routeValidation.reasons.join('; ')}`,
      );
    }
    if (
      !input.estimate ||
      typeof input.estimate.principal !== 'string' ||
      typeof input.estimate.fees !== 'string' ||
      typeof input.estimate.gas !== 'string' ||
      typeof input.estimate.minimumReceived !== 'string'
    ) {
      throw new Error('Quote estimate is malformed');
    }
    if (
      typeof input.validUntil !== 'number' ||
      !Number.isFinite(input.validUntil) ||
      input.validUntil <= capturedAt
    ) {
      throw new Error('Quote validity window is invalid or already expired');
    }
    if (
      typeof input.slippageBps !== 'number' ||
      !Number.isFinite(input.slippageBps) ||
      input.slippageBps < 0 ||
      input.slippageBps > 10_000
    ) {
      throw new Error('Slippage is out of bounds');
    }

    return {
      routeId: input.route.id,
      provider: input.provider,
      capturedAt,
      validUntil: input.validUntil,
      estimate: {
        principal: input.estimate.principal,
        fees: input.estimate.fees,
        gas: input.estimate.gas,
        minimumReceived: input.estimate.minimumReceived,
        currency: input.estimate.currency,
      },
      slippageBps: input.slippageBps,
      chainId: input.chainId,
      inputAsset: input.inputAsset,
      outputAsset: input.outputAsset,
      inputAmount: input.inputAmount,
      routeFingerprint: this.computeRouteFingerprint(input.route),
    };
  }

  /**
   * Compares two quote snapshots for regression testing. Returns a structured
   * diff without leaking provider credentials or raw responses.
   */
  compareQuoteSnapshots(
    baseline: QuoteSnapshot,
    candidate: QuoteSnapshot,
  ): {
    equivalent: boolean;
    differences: string[];
  } {
    const differences: string[] = [];
    if (baseline.routeFingerprint !== candidate.routeFingerprint) {
      differences.push('routeFingerprint');
    }
    if (baseline.chainId !== candidate.chainId) {
      differences.push('chainId');
    }
    if (baseline.inputAsset !== candidate.inputAsset) {
      differences.push('inputAsset');
    }
    if (baseline.outputAsset !== candidate.outputAsset) {
      differences.push('outputAsset');
    }
    if (baseline.inputAmount !== candidate.inputAmount) {
      differences.push('inputAmount');
    }
    if (baseline.slippageBps !== candidate.slippageBps) {
      differences.push('slippageBps');
    }
    if (baseline.estimate.principal !== candidate.estimate.principal) {
      differences.push('estimate.principal');
    }
    if (baseline.estimate.fees !== candidate.estimate.fees) {
      differences.push('estimate.fees');
    }
    if (baseline.estimate.gas !== candidate.estimate.gas) {
      differences.push('estimate.gas');
    }
    if (
      baseline.estimate.minimumReceived !== candidate.estimate.minimumReceived
    ) {
      differences.push('estimate.minimumReceived');
    }
    return { equivalent: differences.length === 0, differences };
  }

  /**
   * Returns the bounded provider timeout policy. Timeouts are clamped to a
   * safe range and fallback is disabled unless explicitly configured.
   */
  getProviderTimeoutPolicy(): ProviderTimeoutPolicy {
    const configured = this.configService.get('quoteProvider') as
      | Partial<ProviderTimeoutPolicy>
      | undefined;

    const rawTimeout = configured?.timeoutMs;
    const timeoutMs =
      typeof rawTimeout === 'number' &&
      Number.isFinite(rawTimeout) &&
      rawTimeout > 0
        ? Math.min(Math.max(rawTimeout, 100), MAX_TIMEOUT_MS)
        : DEFAULT_TIMEOUT_MS;

    const rawAttempts = configured?.maxFallbackAttempts;
    const maxFallbackAttempts =
      typeof rawAttempts === 'number' &&
      Number.isInteger(rawAttempts) &&
      rawAttempts >= 0
        ? Math.min(rawAttempts, 5)
        : DEFAULT_MAX_FALLBACK_ATTEMPTS;

    return {
      timeoutMs,
      maxFallbackAttempts,
      allowFallback: configured?.allowFallback === true,
    };
  }

  /**
   * Executes provider quote fetches with bounded timeouts and bounded fallback.
   * Fails closed: if no provider succeeds within policy, no route is selected.
   */
  async fetchQuoteWithBoundedFallback<T>(
    providers: Array<{
      name: string;
      fetch: (timeoutMs: number) => Promise<T>;
      validate?: (result: T) => boolean;
    }>,
    policyOverride?: Partial<ProviderTimeoutPolicy>,
  ): Promise<BoundedFallbackResult<T>> {
    const basePolicy = this.getProviderTimeoutPolicy();
    const policy: ProviderTimeoutPolicy = {
      timeoutMs:
        typeof policyOverride?.timeoutMs === 'number' &&
        Number.isFinite(policyOverride.timeoutMs) &&
        policyOverride.timeoutMs > 0
          ? Math.min(Math.max(policyOverride.timeoutMs, 100), MAX_TIMEOUT_MS)
          : basePolicy.timeoutMs,
      maxFallbackAttempts:
        typeof policyOverride?.maxFallbackAttempts === 'number' &&
        Number.isInteger(policyOverride.maxFallbackAttempts) &&
        policyOverride.maxFallbackAttempts >= 0
          ? Math.min(policyOverride.maxFallbackAttempts, 5)
          : basePolicy.maxFallbackAttempts,
      allowFallback:
        policyOverride?.allowFallback !== undefined
          ? policyOverride.allowFallback
          : basePolicy.allowFallback,
    };

    const attempts: ProviderAttemptOutcome[] = [];
    const reasons: string[] = [];

    if (!Array.isArray(providers) || providers.length === 0) {
      reasons.push('no quote providers configured');
      return {
        attempts,
        fallbackUsed: false,
        failedClosed: true,
        reasons,
      };
    }

    const maxProviders = policy.allowFallback
      ? Math.min(providers.length, 1 + policy.maxFallbackAttempts)
      : 1;

    for (let i = 0; i < maxProviders; i += 1) {
      const provider = providers[i];
      const startedAt = Date.now();
      try {
        const result = await this.withTimeout(
          provider.fetch(policy.timeoutMs),
          policy.timeoutMs,
        );
        const durationMs = Date.now() - startedAt;

        if (provider.validate && !provider.validate(result)) {
          attempts.push({
            provider: provider.name,
            status: 'rejected',
            durationMs,
            reason: 'provider response failed validation',
          });
          reasons.push(`${provider.name}: response failed validation`);
          continue;
        }

        attempts.push({
          provider: provider.name,
          status: 'success',
          durationMs,
        });

        return {
          selected: result,
          provider: provider.name,
          attempts,
          fallbackUsed: i > 0,
          failedClosed: false,
          reasons,
        };
      } catch (error) {
        const durationMs = Date.now() - startedAt;
        const isTimeout =
          error instanceof Error && error.message === 'PROVIDER_TIMEOUT';
        attempts.push({
          provider: provider.name,
          status: isTimeout ? 'timeout' : 'error',
          durationMs,
          reason: isTimeout ? 'timeout' : 'provider error',
        });
        reasons.push(
          `${provider.name}: ${isTimeout ? 'timeout' : 'provider error'}`,
        );
      }
    }

    reasons.push('all quote providers failed within bounded policy');
    return {
      attempts,
      fallbackUsed: maxProviders > 1,
      failedClosed: true,
      reasons,
    };
  }

  /**
   * Records route decision telemetry without exposing secrets or raw provider
   * payloads. Only identifiers, amounts and outcome flags are logged.
   */
  recordRouteDecisionTelemetry(
    telemetry: RouteDecisionTelemetry,
  ): RouteDecisionTelemetry {
    const sanitized: RouteDecisionTelemetry = {
      routeId: telemetry.routeId,
      chainId: telemetry.chainId,
      inputAsset: telemetry.inputAsset,
      outputAsset: telemetry.outputAsset,
      inputAmount: telemetry.inputAmount,
      valid: telemetry.valid,
      reasons: telemetry.reasons,
      provider: telemetry.provider,
      fallbackUsed: telemetry.fallbackUsed,
      failedClosed: telemetry.failedClosed,
      timestamp: telemetry.timestamp,
    };
    this.logger.log(
      `route-decision ${JSON.stringify({
        routeId: sanitized.routeId,
        chainId: sanitized.chainId,
        inputAsset: sanitized.inputAsset,
        outputAsset: sanitized.outputAsset,
        inputAmount: sanitized.inputAmount,
        valid: sanitized.valid,
        provider: sanitized.provider,
        fallbackUsed: sanitized.fallbackUsed,
        failedClosed: sanitized.failedClosed,
        timestamp: sanitized.timestamp,
      })}`,
    );
    return sanitized;
  }

  private withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('PROVIDER_TIMEOUT')), timeoutMs);
    });
    return Promise.race([promise, timeout]).finally(() => {
      if (timer) {
        clearTimeout(timer);
      }
    });
  }
}