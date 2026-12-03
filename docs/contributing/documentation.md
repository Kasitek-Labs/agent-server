# Contributor guide to the architecture

> Status: proposed v0.1. Validate against implementation as it evolves.

Begin with system context and components, then read the primary execution journey. Read the relevant lifecycle, security and dependency/data ownership pages before changing a module. Use diagrams as a map, not a substitute for tests or code.

## Documentation changes
- Keep one question per diagram and label arrows with their meaning.
- Update Markdown and diagram source in the same PR when a contract changes. SVG is a rendered presentation asset; Mermaid is an editable conceptual source and may have a different layout.
- Mark proposals and unresolved decisions explicitly. Link implementation and test evidence once available.
- Add or update an ADR for significant trade-offs. Include reproducible benchmark evidence for performance claims.

Setup commands, CI workflows, license, support policy and contribution requirements should be completed in the real repository; this starter pack does not invent working commands.

[Documentation index](../README.md)
