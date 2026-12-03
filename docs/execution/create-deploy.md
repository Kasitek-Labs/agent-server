# Create and deploy an agent

> Status: proposed v0.1. Validate against implementation as it evolves.

A client creates a draft with instructions, model and policy. The server validates ownership, configuration and capability references. Attach authorized tools and knowledge sources. Publishing freezes a version and creates or updates a deployment binding. A run pins the resolved version so subsequent draft edits do not change in-flight execution.

Candidate endpoints include `POST /agents`, capability configuration endpoints and `POST /agents/:id/deploy`. Use server-side authorization and request validation at each stage. Secret material should be referenced, not embedded in a published definition.

Test cross-tenant attachment, invalid references, concurrent publication and a run continuing on its original version after an update.

## Diagram

![Create and deploy an agent](../diagrams/04-create-deploy.svg)

[Editable Mermaid source](../diagrams/04-create-deploy.mmd) · [Documentation index](../README.md)
