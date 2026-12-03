# Security and trust boundaries

> Status: proposed v0.1. Validate against implementation as it evolves.

A client or host application authenticates as a service principal or delegates a verified user identity. Agent Server resolves tenant and policy; do not trust a tenant ID supplied in the body alone. Workers receive scoped run authority and resolve only permitted secrets and tools. The model cannot grant itself additional access.

Separate public API access from internal worker and engine networks. Authenticate service-to-service calls and enforce authorization at capability boundaries. Webhook signing, replay protection, event access control and secret redaction are required candidate safeguards. Use scoped credentials for independent storage owners.

Test cross-tenant runs and queries, unauthorized tools, forged webhook requests, revoked grants, prompt injection and malicious documents. Document remaining assumptions, particularly sandboxing and provider trust.

## Diagram

![Security and trust boundaries](../diagrams/07-security.svg)

[Editable Mermaid source](../diagrams/07-security.mmd) · [Documentation index](../README.md)
