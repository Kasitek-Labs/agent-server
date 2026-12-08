# Security Policy

## Supported versions

Security fixes are provided for the current public release line.

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |

Older pre-release snapshots are not supported. Before 1.0, breaking changes may land in a minor release; security fixes land in the latest 0.x patch.

## Reporting a vulnerability

Use GitHub private vulnerability reporting:

https://github.com/Kasitek-Labs/agent-server/security/advisories/new

Do not open a public issue for a suspected vulnerability.

If private reporting is unavailable, email [contact@kasitek.co.za](mailto:contact@kasitek.co.za) or contact the maintainer [@iamenochchirima](https://github.com/iamenochchirima). Include:

- affected version or commit
- a description of the impact
- reproduction steps or a proof of concept
- any known mitigation

Please do not include live credentials or third-party personal data.

## What to expect

- We aim to acknowledge a report within 3 business days.
- We aim to provide an initial assessment within 7 business days.
- Remediation timing depends on severity and complexity.
- We will coordinate a disclosure date with you, typically within 90 days.

## Scope

- REST and SSE endpoints, UI sessions, API keys, tenant isolation, and approval flows.
- MCP OAuth, knowledge ingestion and retrieval, web search and SSRF-safe fetch.
- Secret handling, migrations, backup/restore, container images, and deployment configuration.

## Out of scope

- Vulnerabilities in third-party dependencies with no impact on this project. Report those upstream.
- Misconfiguration of a self-hosted deployment that is already covered by the deployment documentation.
- Issues that require an already-compromised host, shell access, or physical access.
- Social engineering and spam.

## Safe harbor

We will not pursue legal action against researchers who make a good-faith report, avoid privacy violations and service disruption, and give us reasonable time to fix the issue before disclosure.
