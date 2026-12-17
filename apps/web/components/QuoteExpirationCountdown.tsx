import { useState, useEffect, useCallback } from "react";

export interface QuoteExpirationCountdownProps {
  expiresAt: string | number | Date; // ISO string, unix ms, or Date
  onExpire?: () => void;
  onRefresh?: () => void;
  /** Called whenever the quote's executability changes (e.g. becomes stale/expired). */
  onValidityChange?: (valid: boolean) => void;
  /** Maximum allowed validity window in seconds; quotes expiring beyond this are treated as stale. */
  maxValiditySeconds?: number;
  className?: string;
}

type Status = "healthy" | "warning" | "critical" | "expired" | "stale";

const DEFAULT_MAX_VALIDITY_SECONDS = 600;

function parseExpiry(expiresAt: string | number | Date): number {
  if (expiresAt instanceof Date) return expiresAt.getTime();
  if (typeof expiresAt === "number") return expiresAt;
  const parsed = new Date(expiresAt).getTime();
  return Number.isFinite(parsed) ? parsed : NaN;
}

function getStatus(secondsLeft: number, stale: boolean): Status {
  if (stale) return "stale";
  if (secondsLeft <= 0) return "expired";
  if (secondsLeft <= 10) return "critical";
  if (secondsLeft <= 30) return "warning";
  return "healthy";
}

function formatTime(seconds: number): string {
  if (seconds <= 0) return "00:00";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

export function QuoteExpirationCountdown({
  expiresAt,
  onExpire,
  onRefresh,
  onValidityChange,
  maxValiditySeconds = DEFAULT_MAX_VALIDITY_SECONDS,
  className = "",
}: QuoteExpirationCountdownProps) {
  const expiryMs = parseExpiry(expiresAt);
  const isStale = !Number.isFinite(expiryMs) || expiryMs - Date.now() > maxValiditySeconds * 1000;

  const getSecondsLeft = useCallback(() => {
    if (!Number.isFinite(expiryMs)) return 0;
    return Math.max(0, Math.floor((expiryMs - Date.now()) / 1000));
  }, [expiryMs]);

  const [secondsLeft, setSecondsLeft] = useState(getSecondsLeft);
  const status = getStatus(secondsLeft, isStale);
  const isExecutable = status === "healthy" || status === "warning" || status === "critical";

  useEffect(() => {
    onValidityChange?.(isExecutable);
  }, [isExecutable, onValidityChange]);

  useEffect(() => {
    setSecondsLeft(getSecondsLeft());
    if (!Number.isFinite(expiryMs)) {
      onExpire?.();
      return;
    }
    const interval = setInterval(() => {
      const s = getSecondsLeft();
      setSecondsLeft(s);
      if (s <= 0) {
        clearInterval(interval);
        onExpire?.();
      }
    }, 1000);
    return () => clearInterval(interval);
  }, [expiryMs, getSecondsLeft, onExpire]);
======

<<<<<<<< SEARCH
    expired: {
      label: "Quote expired",
      color: "bw-countdown--expired",
      icon: "✕",
    },
  };

  const cfg = statusConfig[status];
  const progress =
    status === "expired"
      ? 0
      : Math.min(1, secondsLeft / Math.max(1, getSecondsLeft() + 1));
=======
    expired: {
      label: "Quote expired",
      color: "bw-countdown--expired",
      icon: "✕",
    },
    stale: {
      label: "Quote stale",
      color: "bw-countdown--expired",
      icon: "✕",
    },
  };

  const cfg = statusConfig[status];
  const progress =
    status === "expired" || status === "stale"
      ? 0
      : Math.min(1, secondsLeft / Math.max(1, getSecondsLeft() + 1));
======

<<<<<<<< SEARCH
        {(status === "expired" || status === "critical") && onRefresh && (
          <button
            className="bw-countdown__refresh"
            onClick={onRefresh}
            title="Refresh quote"
            aria-label="Refresh quote"
          >
            ↺
          </button>
        )}
      </div>
=======
        {(status === "expired" || status === "stale" || status === "critical") && onRefresh && (
          <button
            className="bw-countdown__refresh"
            onClick={onRefresh}
            title="Refresh quote"
            aria-label="Refresh quote"
          >
            ↺
          </button>
        )}
      </div>
      {!isExecutable && (
        <span className="bw-countdown__blocked" role="alert">
          Execution blocked: refresh the quote before continuing.
        </span>
      )}
======

<<<<<<<< SEARCH
        @keyframes bw-pulse {
          from { border-color: #dc262644; }
          to   { border-color: #dc2626cc; }
        }
=======
        .bw-countdown__blocked {
          display: inline-block;
          margin-left: 8px;
          font-family: system-ui, sans-serif;
          font-size: 11px;
          font-weight: 600;
          color: #dc2626;
        }

        @keyframes bw-pulse {
          from { border-color: #dc262644; }
          to   { border-color: #dc2626cc; }
        }

  const statusConfig = {
    healthy: {
      label: "Quote valid",
      color: "bw-countdown--healthy",
      icon: "✓",
    },
    warning: {
      label: "Expiring soon",
      color: "bw-countdown--warning",
      icon: "⚠",
    },
    critical: {
      label: "Expiring now",
      color: "bw-countdown--critical",
      icon: "!",
    },
    expired: {
      label: "Quote expired",
      color: "bw-countdown--expired",
      icon: "✕",
    },
  };

  const cfg = statusConfig[status];
  const progress =
    status === "expired"
      ? 0
      : Math.min(1, secondsLeft / Math.max(1, getSecondsLeft() + 1));

  return (
    <>
      <style>{`
        .bw-countdown {
          display: inline-flex;
          align-items: center;
          gap: 10px;
          padding: 8px 14px;
          border-radius: 10px;
          border: 1.5px solid currentColor;
          font-family: 'JetBrains Mono', 'Fira Code', monospace;
          font-size: 13px;
          font-weight: 600;
          letter-spacing: 0.01em;
          transition: all 0.3s ease;
          position: relative;
          overflow: hidden;
          background: transparent;
        }
        .bw-countdown__progress {
          position: absolute;
          inset: 0;
          transform-origin: left;
          opacity: 0.08;
          transition: transform 1s linear, background 0.3s;
        }
        .bw-countdown__icon {
          font-style: normal;
          font-size: 11px;
          width: 18px;
          height: 18px;
          border-radius: 50%;
          display: flex;
          align-items: center;
          justify-content: center;
          border: 1.5px solid currentColor;
          flex-shrink: 0;
        }
        .bw-countdown__time {
          font-size: 15px;
          font-variant-numeric: tabular-nums;
          min-width: 42px;
        }
        .bw-countdown__label {
          font-family: system-ui, sans-serif;
          font-size: 11px;
          font-weight: 500;
          opacity: 0.75;
          letter-spacing: 0.03em;
          text-transform: uppercase;
        }
        .bw-countdown__refresh {
          background: none;
          border: none;
          cursor: pointer;
          padding: 2px 6px;
          border-radius: 5px;
          font-size: 13px;
          opacity: 0.6;
          transition: opacity 0.2s;
          color: inherit;
          margin-left: 2px;
        }
        .bw-countdown__refresh:hover { opacity: 1; }

        /* Status colours */
        .bw-countdown--healthy {
          color: #16a34a;
          border-color: #16a34a44;
        }
        .bw-countdown--healthy .bw-countdown__progress { background: #16a34a; }

        .bw-countdown--warning {
          color: #d97706;
          border-color: #d9770644;
        }
        .bw-countdown--warning .bw-countdown__progress { background: #d97706; }

        .bw-countdown--critical {
          color: #dc2626;
          border-color: #dc262644;
          animation: bw-pulse 0.8s ease-in-out infinite alternate;
        }
        .bw-countdown--critical .bw-countdown__progress { background: #dc2626; }

        .bw-countdown--expired {
          color: #6b7280;
          border-color: #6b728044;
        }
        .bw-countdown--expired .bw-countdown__progress { background: #6b7280; }

        @keyframes bw-pulse {
          from { border-color: #dc262644; }
          to   { border-color: #dc2626cc; }
        }
      `}</style>
      <div className={`bw-countdown ${cfg.color} ${className}`} role="timer" aria-live="polite" aria-label={`${cfg.label}: ${formatTime(secondsLeft)}`}>
        <div
          className="bw-countdown__progress"
          style={{ transform: `scaleX(${progress})` }}
          aria-hidden="true"
        />
        <span className="bw-countdown__icon" aria-hidden="true">{cfg.icon}</span>
        <span className="bw-countdown__time">{formatTime(secondsLeft)}</span>
        <span className="bw-countdown__label">{cfg.label}</span>
        {(status === "expired" || status === "critical") && onRefresh && (
          <button
            className="bw-countdown__refresh"
            onClick={onRefresh}
            title="Refresh quote"
            aria-label="Refresh quote"
          >
            ↺
          </button>
        )}
      </div>
    </>
  );
}

export default QuoteExpirationCountdown;