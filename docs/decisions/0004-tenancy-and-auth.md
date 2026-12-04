# ADR 0004: Server-side tenant and principal resolution

> Status: accepted · 4 December 2026

## Context

Clients must never be trusted to select a tenant through request bodies.

## Decision

- API keys are hashed at rest and resolved to tenant/principal server-side.
- Every repository query is tenant-scoped.
- Grants live on the principal and flow into runtime identity.
- API key create/list/revoke endpoints are tenant-scoped.

## Consequences

Cross-tenant access is rejected at the query/auth boundary. Key rotation does not require changing agent definitions.

## Verification

Cross-tenant tests, revoked-key tests, and grant propagation tests.
