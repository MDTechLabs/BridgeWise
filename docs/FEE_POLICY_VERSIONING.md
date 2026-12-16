# Fee Policy Versioning (#1676/#1678)

```json
{
  "version": 3,
  "effectiveAt": "2026-01-01T00:00:00Z",
  "bps": 30,
  "recipient": "0x...",
  "timelockEta": null
}
```

Rules:
- in-flight transfer => `feePolicyVersion` fixed
- recipient rotation => timelock + event + audit
- accounting => collected/withdrawable reconciled by version
