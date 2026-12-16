# Config Change History API

Operational contract for #1701/#1700.

## Endpoint
`GET /api/v1/config/history`

### Query
- `domain` (chainId:contract)
- `field` (asset_allowlist|verifier|limit|fee|role)
- `actor`
- `from`, `to` (ISO timestamps)
- `cursor`, `limit` (default 50, max 200)

### Response
```json
{
  "items": [
    {
      "changeId": "123",
      "timestamp": "2026-01-01T00:00:00Z",
      "actor": "0x...",
      "domain": "1:0x...",
      "field": "asset_allowlist",
      "oldValue": "USDC:enabled",
      "newValue": "USDC:removal_scheduled@1700000000",
      "reason": "risk review"
    }
  ],
  "nextCursor": "..."
}
```

## Auditability
- Backed by append-only change log table/index on `(domain, timestamp, changeId)`.
- Includes config mutations emitted by contracts/services; no silent admin mutation path.
