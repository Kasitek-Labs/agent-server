# System context

> Status: proposed v0.1. Validate against implementation as it evolves.

Agent Server is an open-source, API-first, headless, self-hostable agent management application built by KasiTek Labs for any host or client application. Both its optional management UI and integrating host applications (such as KasiTek Platform or third-party SaaS apps) consume the same public contract; none require privileged paths, direct database access or internal worker protocols.

The server owns generic agent management, capability configuration and run-facing APIs. Workers embed the TypeScript Agent Runtime and communicate with the independent Rust Execution Engine. The engine owns workload coordination and durable state. Domain logic, billing and application-specific tools remain in the consuming host application.

The server is designed to be adopted and deployed standalone without requiring any specific business domain or external platform.

## Diagram

![System context](../diagrams/01-context.svg)

[Editable Mermaid source](../diagrams/01-context.mmd) · [Documentation index](../README.md)
