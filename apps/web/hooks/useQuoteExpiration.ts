import { useState, useEffect, useCallback, useRef } from "react";

export interface UseQuoteExpirationOptions {
  expiresAt: string | number | Date | null;
  onExpire?: () => void;
  /** Poll interval in ms. Default 1000. */
  interval?: number;
}

export interface UseQuoteExpirationReturn {
  secondsLeft: number;
  isExpired: boolean;
  /** Alias of `isExpired`; true when the quote must not be executed. */
  isStale: boolean;
  /** True only while the quote has a valid, unexpired window. */
  isExecutable: boolean;
  isWarning: boolean;   // <= 30s
  isCritical: boolean;  // <= 10s
  formattedTime: string;
  reset: (newExpiresAt: string | number | Date) => void;
}

function toMs(val: string | number | Date): number {
  if (val instanceof Date) return val.getTime();
  if (typeof val === "number") {
    // Accept both epoch seconds and epoch milliseconds.
    return val < 1e12 ? val * 1000 : val;
  }
  const parsed = Date.parse(val);
  return Number.isNaN(parsed) ? NaN : parsed;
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
  onExpire,
  interval = 1000,
}: UseQuoteExpirationOptions): UseQuoteExpirationReturn {
  const [expiryMs, setExpiryMs] = useState<number | null>(() => {
    if (expiresAt === null || expiresAt === undefined) return null;
    const ms = toMs(expiresAt);
    return Number.isNaN(ms) ? null : ms;
  });

  const getSecondsLeft = useCallback((): number => {
    if (expiryMs === null || Number.isNaN(expiryMs)) return 0;
    return Math.max(0, Math.floor((expiryMs - Date.now()) / 1000));
  }, [expiryMs]);

  const [secondsLeft, setSecondsLeft] = useState(getSecondsLeft);
  const onExpireRef = useRef(onExpire);
  onExpireRef.current = onExpire;
  const hasFiredRef = useRef(false);

  // Sync when expiresAt prop changes (new quote fetched)
  useEffect(() => {
    if (expiresAt === null || expiresAt === undefined) {
      setExpiryMs(null);
      return;
    }
    const ms = toMs(expiresAt);
    setExpiryMs(Number.isNaN(ms) ? null : ms);
  }, [expiresAt]);

  useEffect(() => {
    hasFiredRef.current = false;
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
    const ms = toMs(newExpiresAt);
    hasFiredRef.current = false;
    setExpiryMs(Number.isNaN(ms) ? null : ms);
  }, []);

  // A quote without a valid expiry window is never considered executable.
  const hasValidWindow = expiryMs !== null && !Number.isNaN(expiryMs);
  const isExpired = !hasValidWindow || secondsLeft <= 0;
  const isStale = isExpired;

  return {
    secondsLeft,
    isExpired,
    isStale,
    isExecutable: !isExpired,
    isWarning: !isExpired && secondsLeft <= 30,
    isCritical: !isExpired && secondsLeft <= 10,
    formattedTime: formatTime(secondsLeft),
    reset,
  };
}