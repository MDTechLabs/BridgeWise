/**
 * Stellar fee estimation.
 *
 * Provides structured, end-to-end fee breakdowns for Stellar routes:
 * principal, protocol/route fees, network (gas) fees expressed in the
 * source and destination native units, and the minimum received amount.
 *
 * All external inputs are treated as untrusted: malformed, negative,
 * non-finite or non-numeric values are rejected or safely normalised so
 * that callers (e.g. CostCalculator) never receive NaN/Infinity values.
 */

/** Default route/protocol fee percentage applied to the principal. */
const ROUTE_FEE_PERCENT = 0.005;

/** Stellar base fee per operation, in stroops (1 XLM = 10_000_000 stroops). */
const STROOPS_PER_XLM = 10_000_000;

/** Default base fee per operation in stroops (100 stroops = 0.00001 XLM). */
const DEFAULT_BASE_FEE_STROOPS = 100;

/** Default number of operations assumed for a simple payment path. */
const DEFAULT_OPERATION_COUNT = 1;

/** Default slippage tolerance (0.5%) used to derive the minimum received amount. */
const DEFAULT_SLIPPAGE_PERCENT = 0.005;

/** Upper bound for any percentage-like input (100%). */
const MAX_PERCENT = 1;

/** Native asset identifiers supported for gas/native-unit reporting. */
export type NativeAsset = "XLM" | string;

/** Structured, end-to-end fee breakdown for a Stellar route. */
export interface StellarFeeEstimate {
    /** Principal amount being transferred, in source asset units. */
    principal: number;
    /** Route/protocol fee, in source asset units. */
    routeFee: number;
    /** Total fees (route fee + any additional fees), in source asset units. */
    fees: number;
    /** Network (gas) fee expressed in the source native unit (XLM). */
    gasSource: number;
    /** Network (gas) fee expressed in the destination native unit. */
    gasDestination: number;
    /** Native asset used for source gas reporting. */
    sourceNativeAsset: NativeAsset;
    /** Native asset used for destination gas reporting. */
    destinationNativeAsset: NativeAsset;
    /** Slippage tolerance applied, as a fraction (e.g. 0.005 = 0.5%). */
    slippage: number;
    /** Minimum amount the recipient is guaranteed to receive, in destination units. */
    minimumReceived: number;
    /** Total cost to the sender: principal + fees + source gas. */
    totalCost: number;
    /** Whether the estimate is valid (false when inputs were malformed). */
    valid: boolean;
    /** Human-readable reason when the estimate is not valid. */
    reason?: string;
}

/** Optional parameters for {@link estimateStellarFees}. */
export interface StellarFeeOptions {
    /** Base fee per operation in stroops. Defaults to 100 stroops. */
    baseFeeStroops?: number;
    /** Number of operations in the transaction. Defaults to 1. */
    operationCount?: number;
    /** Slippage tolerance as a fraction (0..1). Defaults to 0.5%. */
    slippage?: number;
    /** Source native asset symbol. Defaults to "XLM". */
    sourceNativeAsset?: NativeAsset;
    /** Destination native asset symbol. Defaults to "XLM". */
    destinationNativeAsset?: NativeAsset;
    /**
     * Conversion rate from source native unit to destination native unit.
     * Used to express the same network fee in destination native units.
     * Defaults to 1 (same native asset on both sides).
     */
    nativeUnitRate?: number;
    /**
     * Optional additional flat fee (in source asset units) applied on top of
     * the percentage route fee (e.g. relayer or bridge fee).
     */
    additionalFee?: number;
}

/** Safely coerce an unknown value to a finite, non-negative number. */
function toSafeNumber(value: unknown, fallback = 0): number {
    if (typeof value === "number") {
        return Number.isFinite(value) && value >= 0 ? value : fallback;
    }
    if (typeof value === "string" && value.trim() !== "") {
        const parsed = Number(value);
        return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
    }
    return fallback;
}

/** Clamp a fraction to the [0, 1] range. */
function clampFraction(value: unknown, fallback: number): number {
    const n = toSafeNumber(value, fallback);
    return Math.min(Math.max(n, 0), MAX_PERCENT);
}

/** Round to a fixed number of decimal places to avoid floating-point noise. */
function round(value: number, decimals = 8): number {
    if (!Number.isFinite(value)) return 0;
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}

/**
 * Backwards-compatible helper: estimate only the route/protocol fee.
 * Malformed inputs yield 0 rather than NaN.
 */
export function estimateRouteFee(amount: number): number {
    const safeAmount = toSafeNumber(amount, 0);
    return round(safeAmount * ROUTE_FEE_PERCENT);
}

/**
 * Estimate end-to-end fees for a Stellar route.
 *
 * Returns a structured breakdown distinguishing principal, fees, gas
 * (in source and destination native units) and the minimum received
 * amount. Malformed inputs produce a `valid: false` result with zeroed
 * numeric fields so downstream aggregation stays safe.
 */
export function estimateStellarFees(
    amount: number,
    options: StellarFeeOptions = {},
): StellarFeeEstimate {
    const sourceNativeAsset = options.sourceNativeAsset ?? "XLM";
    const destinationNativeAsset = options.destinationNativeAsset ?? "XLM";
    const slippage = clampFraction(options.slippage, DEFAULT_SLIPPAGE_PERCENT);

    const principal = toSafeNumber(amount, 0);

    // Reject clearly malformed principal inputs (negative, NaN, Infinity).
    const rawAmount = amount as unknown;
    const principalIsValid =
        (typeof rawAmount === "number" && Number.isFinite(rawAmount) && rawAmount >= 0) ||
        (typeof rawAmount === "string" && rawAmount.trim() !== "" && Number.isFinite(Number(rawAmount)) && Number(rawAmount) >= 0);

    if (!principalIsValid) {
        return {
            principal: 0,
            routeFee: 0,
            fees: 0,
            gasSource: 0,
            gasDestination: 0,
            sourceNativeAsset,
            destinationNativeAsset,
            slippage,
            minimumReceived: 0,
            totalCost: 0,
            valid: false,
            reason: "Invalid principal amount",
        };
    }

    const baseFeeStroops = toSafeNumber(options.baseFeeStroops, DEFAULT_BASE_FEE_STROOPS);
    const operationCount = Math.max(1, Math.floor(toSafeNumber(options.operationCount, DEFAULT_OPERATION_COUNT)));
    const nativeUnitRate = toSafeNumber(options.nativeUnitRate, 1) || 1;
    const additionalFee = toSafeNumber(options.additionalFee, 0);

    // Route/protocol fee in source asset units.
    const routeFee = round(principal * ROUTE_FEE_PERCENT);

    // Total fees = percentage route fee + any additional flat fee.
    const fees = round(routeFee + additionalFee);

    // Network (gas) fee in XLM, derived from stroops and operation count.
    const gasSource = round((baseFeeStroops * operationCount) / STROOPS_PER_XLM);

    // Express the same network fee in destination native units.
    const gasDestination = round(gasSource * nativeUnitRate);

    // Amount reaching the destination before slippage, in destination units.
    const netAmount = Math.max(0, principal - fees);

    // Minimum received after applying slippage tolerance.
    const minimumReceived = round(netAmount * (1 - slippage));

    // Total cost to the sender: principal + fees + source-side gas.
    const totalCost = round(principal + fees + gasSource);

    return {
        principal: round(principal),
        routeFee,
        fees,
        gasSource,
        gasDestination,
        sourceNativeAsset,
        destinationNativeAsset,
        slippage,
        minimumReceived,
        totalCost,
        valid: true,
    };
}

export default estimateStellarFees;