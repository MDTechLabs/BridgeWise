import { useState, useEffect, useCallback, useRef } from "react";

export interface UseQuoteExpirationOptions {
  expiresAt: string | number | Date | null | undefined;
  /** Optional issuance timestamp used to derive the validity window. */
  issuedAt?: string | number | Date | null;
  onExpire?: () => void;
  /** Poll interval in ms. Default 1000. */
  interval?: number;
}

export interface UseQuoteExpirationReturn {
  secondsLeft: number;
  isExpired: boolean;
  isWarning: boolean;   // <= 30s
  isCritical: boolean;  // <= 10s
  /** True only when the quote has a valid, non-expired expiry timestamp. */
  isValid: boolean;
  isStale: boolean;
  /** True when the expiry value is missing or unparseable. */
  isInvalid: boolean;
  /** True when the quote is valid and safe to execute. */
  isExecutable: boolean;
  formattedTime: string;
  reset: (newExpiresAt: string | number | Date) => void;
}

function toMs(val: string | number | Date | null | undefined): number | null {
  if (val === null || val === undefined) return null;
  const ms = typeof val === "number" && val < 1e12 ? val * 1000 : new Date(val).getTime();
  return Number.isFinite(ms) ? ms : null;
}

function formatTime(seconds: number): string {
  if (seconds <= 0) return "00:00";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/**
 * useQuoteExpiration
 *
 * Tracks the remaining time for a quote and fires `onExpire` when time runs out.
 * Designed to integrate with BridgeWise quote API responses that include an
 * `expiresAt` field.
 *
 * @example
 * const { formattedTime, isCritical, isExpired } = useQuoteExpiration({
 *   expiresAt: quote.expiresAt,
 *   onExpire: () => refetchQuote(),
 * });
 */
export function useQuoteExpiration({
  expiresAt,
  issuedAt,
  onExpire,
  interval = 1000,
}: UseQuoteExpirationOptions): UseQuoteExpirationReturn {
  const [expiryMs, setExpiryMs] = useState<number | null>(() =>
    toMs(expiresAt)
  );

  const issuedMs = toMs(issuedAt);
  const isInvalid = expiryMs === null || (issuedMs !== null && expiryMs <= issuedMs);

  const getSecondsLeft = useCallback((): number => {
    if (expiryMs === null) return 0;
    return Math.max(0, Math.floor((expiryMs - Date.now()) / 1000));
  }, [expiryMs]);

  const [secondsLeft, setSecondsLeft] = useState(getSecondsLeft);
  const onExpireRef = useRef(onExpire);
  onExpireRef.current = onExpire;
  const hasFiredRef = useRef(false);

  // Sync when expiresAt prop changes (new quote fetched)
  useEffect(() => {
    const next = toMs(expiresAt);
    setExpiryMs(next);
    hasFiredRef.current = false;
  }, [expiresAt]);

  useEffect(() => {
    if (expiryMs === null) {
      setSecondsLeft(0);
      return;
    }

    const s = getSecondsLeft();
    setSecondsLeft(s);
    if (s <= 0) {
      if (!hasFiredRef.current) {
        hasFiredRef.current = true;
        onExpireRef.current?.();
      }
      return;
    }

    const id = setInterval(() => {
      const remaining = getSecondsLeft();
      setSecondsLeft(remaining);
      if (remaining <= 0) {
        clearInterval(id);
        if (!hasFiredRef.current) {
          hasFiredRef.current = true;
          onExpireRef.current?.();
        }
      }
    }, interval);

    return () => clearInterval(id);
  }, [expiryMs, getSecondsLeft, interval]);

  const reset = useCallback((newExpiresAt: string | number | Date) => {
    hasFiredRef.current = false;
    setExpiryMs(toMs(newExpiresAt));
  }, []);

  const isExpired = expiryMs === null || secondsLeft <= 0;
  const isValid = !isInvalid && !isExpired;

  return {
    secondsLeft,
    isExpired,
    isWarning: isValid && secondsLeft <= 30,
    isCritical: isValid && secondsLeft <= 10,
    isValid,
    isStale: !isValid,
    isInvalid,
    isExecutable: isValid,
    formattedTime: formatTime(secondsLeft),
    reset,
  };
}