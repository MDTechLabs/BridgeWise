export {
  StellarRouteValidator,
  InvalidRouteError,
  stellarRouteValidator,
} from '../../../src/bridges/stellar/routes/stellar-route-validator';
export type {
  StellarRoute,
  RouteValidationResult,
  StellarRouteValidatorOptions,
} from '../../../src/bridges/stellar/routes/stellar-route-validator';

export interface StellarRouteHop {
  chain: string;
  token: string;
}

export type SupportedAsset = StellarRouteHop;
export type SupportedAssetRegistry = readonly SupportedAsset[];
export type RouteRejectionReason =
  | 'unsupported-intermediary-token'
  | 'invalid-price-impact'
  | 'price-impact-exceeded'
  | 'invalid-quote-window'
  | 'expired-quote';
export type RouteValidationFailureCode = RouteRejectionReason;
export type RouteValidationIssueCode = RouteRejectionReason;
export interface RouteValidationIssue {
  code: RouteValidationIssueCode;
  hopIndex?: number;
}
export type RouteRejection = RouteValidationIssue;
export interface RouteRegistryValidation {
  valid: boolean;
  issues: RouteValidationIssue[];
}
export type IntermediaryTokenValidationResult = RouteRegistryValidation;
export type PriceImpactPolicyResult = RouteRegistryValidation;
export type QuoteValidityResult = RouteRegistryValidation;
export interface RouteValidityWindow {
  issuedAt: number;
  expiresAt: number;
}
export type RouteQuoteValidity = RouteValidityWindow;
export type QuoteValidityWindow = RouteValidityWindow;
export interface PriceImpactPolicyOptions {
  maxPriceImpactBps?: number;
}
export type RoutePriceImpactPolicy = PriceImpactPolicyOptions;
export interface QuoteValidityOptions {
  now?: number;
  maxAgeMs?: number;
}
export interface RoutePolicyOptions extends PriceImpactPolicyOptions, QuoteValidityOptions {
  registry: SupportedAssetRegistry;
}

export const DEFAULT_MAX_PRICE_IMPACT_BPS = 100;
export const DEFAULT_QUOTE_VALIDITY_WINDOW_MS = 30_000;

export function validateIntermediaryTokens(
  hops: readonly StellarRouteHop[],
  registry: SupportedAssetRegistry,
): IntermediaryTokenValidationResult {
  const issues: RouteValidationIssue[] = [];
  const normalize = (value: string) => typeof value === 'string' ? value.trim().toLowerCase() : '';
  hops.forEach((hop, hopIndex) => {
    const chain = normalize(hop?.chain);
    const token = normalize(hop?.token);
    if (!chain || !token || !registry.some(asset =>
      normalize(asset.chain) === chain && normalize(asset.token) === token
    )) {
      issues.push({ code: 'unsupported-intermediary-token', hopIndex });
    }
  });
  return { valid: issues.length === 0, issues };
}

export function validatePriceImpactPolicy(
  impactBps: number,
  { maxPriceImpactBps = DEFAULT_MAX_PRICE_IMPACT_BPS }: PriceImpactPolicyOptions = {},
): PriceImpactPolicyResult {
  if (![impactBps, maxPriceImpactBps].every(n => Number.isFinite(n) && n >= 0 && n <= 10000)) {
    return { valid: false, issues: [{ code: 'invalid-price-impact' }] };
  }
  return impactBps > maxPriceImpactBps
    ? { valid: false, issues: [{ code: 'price-impact-exceeded' }] }
    : { valid: true, issues: [] };
}

export function validateQuoteValidity(
  { issuedAt, expiresAt }: RouteValidityWindow,
  { now = Date.now(), maxAgeMs = DEFAULT_QUOTE_VALIDITY_WINDOW_MS }: QuoteValidityOptions = {},
): QuoteValidityResult {
  if (![issuedAt, expiresAt, now, maxAgeMs].every(Number.isFinite) ||
      maxAgeMs <= 0 || issuedAt > now || expiresAt <= issuedAt) {
    return { valid: false, issues: [{ code: 'invalid-quote-window' }] };
  }
  return now >= expiresAt || now - issuedAt >= maxAgeMs
    ? { valid: false, issues: [{ code: 'expired-quote' }] }
    : { valid: true, issues: [] };
}
