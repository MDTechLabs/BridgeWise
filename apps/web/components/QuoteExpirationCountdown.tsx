import { useState, useEffect, useCallback } from "react";

export interface QuoteExpirationCountdownProps {
  expiresAt: string | number | Date | null | undefined; // ISO string, unix ms, or Date
  issuedAt?: string | number | Date | null; // optional validity window start
  onExpire?: () => void;
  onRefresh?: () => void;
  onValidityChange?: (valid: boolean) => void;
  maxValiditySeconds?: number;
  className?: string;
}

type Status = "healthy" | "warning" | "critical" | "expired" | "invalid";

function getStatus(secondsLeft: number): Status {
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

/**
 * Parse an expiry timestamp into unix ms. Returns null for missing,
 * malformed, or non-finite values so callers never treat an invalid
 * quote as executable.
 */
function parseTimestamp(value: string | number | Date | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const t = value.getTime();
    return Number.isFinite(t) ? t : null;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const t = new Date(trimmed).getTime();
    return Number.isFinite(t) ? t : null;
  }
  return null;
}

export function QuoteExpirationCountdown({
  expiresAt,
  issuedAt,
  onExpire,
  onRefresh,
  onValidityChange,
  maxValiditySeconds = 600,
  className = "",
}: QuoteExpirationCountdownProps) {
  const expiryMs = parseTimestamp(expiresAt);
  const issuedMs = parseTimestamp(issuedAt);
  const windowMs =
    expiryMs !== null && issuedMs !== null && expiryMs > issuedMs
      ? expiryMs - issuedMs
      : null;

  const getSecondsLeft = useCallback(() => {
    if (expiryMs === null) return 0;
    return Math.max(0, Math.floor((expiryMs - Date.now()) / 1000));
  }, [expiryMs]);

  const [secondsLeft, setSecondsLeft] = useState(getSecondsLeft);
  const invalid =
    expiryMs === null ||
    (issuedAt != null && (issuedMs === null || windowMs === null)) ||
    (windowMs ?? expiryMs - Date.now()) > maxValiditySeconds * 1000;
  const status: Status = invalid ? "invalid" : getStatus(secondsLeft);
  const isExecutable = status !== "invalid" && status !== "expired";

  useEffect(() => {
    onValidityChange?.(isExecutable);
  }, [isExecutable, onValidityChange]);

  useEffect(() => {
    setSecondsLeft(getSecondsLeft());
    if (expiryMs === null) return;
    if (getSecondsLeft() <= 0) {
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
    invalid: {
      label: "Quote invalid",
      color: "bw-countdown--expired",
      icon: "?",
    },
  };

  const cfg = statusConfig[status];
  const progress =
    status === "expired" || status === "invalid"
      ? 0
      : windowMs !== null
        ? Math.min(1, Math.max(0, (secondsLeft * 1000) / windowMs))
        : Math.min(1, secondsLeft / Math.max(1, getSecondsLeft() + 1));
  const nonExecutable = status === "expired" || status === "invalid";
  const displayTime = status === "invalid" ? "--:--" : formatTime(secondsLeft);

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
        .bw-countdown__nonexec {
          font-weight: 600;
          opacity: 0.9;
        }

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
      <div
        className={`bw-countdown ${cfg.color} ${className}`}
        role="timer"
        aria-live="polite"
        aria-label={`${cfg.label}: ${displayTime}${nonExecutable ? " — not executable" : ""}`}
        data-status={status}
        data-executable={nonExecutable ? "false" : "true"}
      >
        <div
          className="bw-countdown__progress"
          style={{ transform: `scaleX(${progress})` }}
          aria-hidden="true"
        />
        <span className="bw-countdown__icon" aria-hidden="true">{cfg.icon}</span>
        <span className="bw-countdown__time">{displayTime}</span>
        <span className="bw-countdown__label">
          {cfg.label}
          {nonExecutable && (
            <span className="bw-countdown__nonexec" aria-hidden="true"> · not executable</span>
          )}
        </span>
        {(nonExecutable || status === "critical") && onRefresh && (
          <button
            className="bw-countdown__refresh"
            onClick={onRefresh}
            title={nonExecutable ? "Refresh expired quote" : "Refresh quote"}
            aria-label={nonExecutable ? "Refresh expired quote" : "Refresh quote"}
          >
            ↺
          </button>
        )}
      </div>
    </>
  );
}

export default QuoteExpirationCountdown;
