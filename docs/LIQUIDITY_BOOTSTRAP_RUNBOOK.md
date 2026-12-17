# Liquidity Bootstrap Runbook (#1686/#1685)

Pre-activation checks:
- reserve >= minReserve
- share accounting initialized
- imbalance thresholds configured
- withdrawal queue enabled

Monitoring:
- reserve level, utilization, queued withdrawals
- disable routes automatically when threshold breached; manual re-enable requires governance check.
