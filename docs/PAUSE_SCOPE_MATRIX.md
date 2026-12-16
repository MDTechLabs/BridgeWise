# Pause Scope Matrix (#1692/#1693)

| Scope | Example key | Blocks | Must remain available |
|---|---|---|---|
| global | * | new bridge operations | refunds/settlement proofs as policy allows |
| chain | chainId | ops for chain | other chains |
| asset | token address/id | ops for asset | other assets |
| operation | mint/release | selected op | other ops |

Authorization: pause=PAUSER; unpause=RECOVERY (or governed timelock). All actions audited.
