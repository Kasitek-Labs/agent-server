# Versioning policy

- The server stays `0.0.0` and private until the first end-to-end V1 release.
- After V1, use semantic versioning for the server package and API.
- Public API changes follow additive-first rules; breaking changes require a major version.
- Database migrations are forward-only in V1; rollback is restore-from-backup unless a reversible migration is explicitly documented.
- Client SDK versions track the server API major version.
