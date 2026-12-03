# KasiTek integration

> Status: proposed v0.1. Validate against implementation as it evolves.

KasiTek builds directly on the Agent Server public API and client SDK. Its backend manages business users, billing, domain-specific workflows and tools; the server manages generic agents and executions. The management UI is another API consumer, not a required runtime dependency.

## Contract surface
- Versioned REST API and TypeScript SDK for agents, deployments, conversations and runs.
- SSE for live responses and run events; signed webhooks for asynchronous notifications.
- Scoped custom tool endpoints for inventory, bookings, campaigns and other business operations.
- Tenant/service identity mapping and explicit grants; no direct database access by KasiTek.

Use a mock KasiTek client in integration tests. Pin a compatible server version and run consumer contract tests before releases. A minimal self-hosted reference deployment should work independently of the commercial application.

## Diagram

![KasiTek integration](../diagrams/09-integration.svg)

[Editable Mermaid source](../diagrams/09-integration.mmd) · [Documentation index](../README.md)
