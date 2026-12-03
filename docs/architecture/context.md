# System context

> Status: proposed v0.1. Validate against implementation as it evolves.

Agent Server is an API-first, headless, self-hostable agent management application. It is the open-source foundation on which the commercial KasiTek product builds. Its optional management UI and KasiTek both consume the public contract; neither needs direct access to engine storage or internal worker protocols.

The server owns generic management, capability configuration and run-facing APIs. Workers embed the TypeScript Agent Runtime and communicate with the independent Rust Execution Engine. The engine owns workload coordination and durable state. Business rules, subscriptions and business-specific tools remain in KasiTek.

The server should be deployable without KasiTek and should not require a particular business domain.

## Diagram

![System context](../diagrams/01-context.svg)

[Editable Mermaid source](../diagrams/01-context.mmd) · [Documentation index](../README.md)
