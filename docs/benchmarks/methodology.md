# Benchmark methodology

> Status: proposed v0.1. Validate against implementation as it evolves.

Measure API acceptance latency, end-to-end latency, time to first token, SSE delivery lag, webhook retry behavior, reconciliation lag, CPU/RSS of the whole stack, throughput and cost per successful run. Include agent creation, publishing, concurrent runs and restart scenarios. Separate scripted-provider overhead from real-model latency; verify that public state converges after failure.

## Reproducibility
Pin commits, runtime versions, hardware, deployment settings, dataset and random seeds where relevant. Warm up, repeat trials, report sample counts and distributions, and retain raw machine-readable results. Avoid comparing different guarantees or hiding error rates. Use a dedicated measurement environment for release claims; CI smoke checks are not authoritative performance measurements. Record results under `benchmarks/` only after an actual experiment.

[Documentation index](../README.md)
