# Research plan

> Status: proposed v0.1. Validate against implementation as it evolves.

Study self-hostable agent platforms such as Dify, Flowise and n8n as integration and deployment references, not as feature parity targets. Study OpenAI Agents SDK + Temporal as an independent reference stack. Verify license and version constraints before borrowing implementation ideas.

| Hypothesis | Experiment |
|---|---|
| Thin API minimizes integration complexity | Implement a mock host application client using only public contracts |
| Separate workers improve isolation | Compare API tail latency under saturated execution load |
| Reliable submission closes cross-store gaps | Inject crashes around outbox and result projection |
| Optional infrastructure reduces deployment cost | Compare minimal deployment with caching enabled under equal workloads |

## Research workflow
Record a question, competing designs, hypothesis, baseline, workload, acceptance criterion and result. Publish failures and limitations alongside improvements. No performance claim is accepted without reproducible measurements.

[Documentation index](../README.md)
