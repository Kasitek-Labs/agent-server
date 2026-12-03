# Agent Server documentation

> Proposed architecture v0.1 — design baseline, not an implementation or benchmark claim.

Start with system context and component architecture, then the execution flow and lifecycle. The diagrams are supporting views; these pages document responsibilities, invariants, trade-offs and validation.


## Architecture

- [System context](architecture/context.md)
- [Component architecture](architecture/components.md)
- [Deployment topology](architecture/containers.md)
- [Concepts and public contracts](architecture/concepts.md)
- [Data ownership](architecture/data-ownership.md)
- [Security and trust boundaries](architecture/security.md)

## Execution

- [Create and deploy an agent](execution/create-deploy.md)
- [End-to-end execution](execution/execution-flow.md)
- [Run lifecycle](execution/lifecycle.md)

## Integration

- [Application integration](integration/application-integration.md)
- [Example integration: KasiTek Platform](integration/kasitek.md)

## Research

- [Research plan](research/plan.md)

## Benchmarks

- [Benchmark methodology](benchmarks/methodology.md)

## Verification

- [Verification and roadmap](verification/test-strategy.md)

## Decisions

- [Architecture decisions](decisions/README.md)

## Contributing

- [Contributor guide to the architecture](contributing/documentation.md)

## Diagram sources

SVG and Mermaid source pairs live in `diagrams/`. The HTML atlas is an offline convenience view. Markdown is the editable documentation source.
