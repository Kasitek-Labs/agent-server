# Example integration: KasiTek Platform

> Status: proposed v0.1. Illustrative example of a host application consuming the generic [Application integration contract](application-integration.md).

KasiTek Platform is one example of a commercial host application built on Agent Server. It uses the exact same public API, TypeScript SDK, SSE/webhook streams and custom tool provider contract available to any third-party adopter—with no privileged integration path and no direct access to Agent Server or Execution Engine databases.

## How KasiTek maps onto the public contract
- **Identity & tenancy**: KasiTek's backend authenticates as a service principal (or delegates verified business-user identity); Agent Server resolves tenant boundaries and capability grants server-side.
- **Agent lifecycle**: KasiTek creates drafts, attaches scoped tool/knowledge references and publishes immutable versions via the public Management API.
- **Runs & streaming**: KasiTek submits runs with scoped idempotency keys via the Run API and consumes live provisional responses over SSE plus signed webhooks for asynchronous updates.
- **Domain tools**: KasiTek exposes scoped custom tool endpoints (inventory, bookings, campaigns) that Agent Server workers invoke only when authorized by the run's grants.

[Application integration contract](application-integration.md) · [Documentation index](../README.md)
