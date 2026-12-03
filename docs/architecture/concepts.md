# Concepts and public contracts

> Status: proposed v0.1. Validate against implementation as it evolves.

| Concept | Meaning |
|---|---|
| Agent | Editable logical definition |
| Version | Immutable published execution configuration |
| Deployment | Addressable binding to an agent version |
| Conversation | Application-owned message history |
| Run | One submitted invocation with public identity |
| Execution | Engine-owned workload linked to a run |
| Grant | Scoped authority for a capability |
| Provider | Configured model, tool, memory or knowledge integration |

Expose stable resource IDs, explicit tenant scope, request idempotency, typed errors and versioned API contracts. Candidate REST endpoints and SDK methods are illustrative until an OpenAPI specification and contract tests exist. Never expose engine storage or internal IDs as required client dependencies.

[Documentation index](../README.md)
