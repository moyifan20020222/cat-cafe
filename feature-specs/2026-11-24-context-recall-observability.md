# Context recall and CLI observations

**Feature:** F301 / F302 / F303 extensions.
**Goal:** Recover original messages, documents and execution events through bounded previews with executable continuation pointers, while preserving provider-reported tool failures and timing semantics.
**Architecture cell:** identity-session, memory, transport.
**Map delta:** none — projections over existing records; no new store or graph.
**Frontend:** no changes.

## Acceptance criteria and invariants

- INV-1: Every truncated transcript event has a bounded, lossless continuation using its session ID, event number and character offset. Pages preserve event and invocation identity.
- INV-2: Messages point to their thread and explicit reply target; session and invocation reads carry executable next hops. No guessed relationships or hidden-content previews.
- INV-3: Provider-native command/MCP failures survive normalization and transcript pairing; an unmatched native result ID cannot close a different tool call.
- INV-4: Run duration remains end-to-end Agent execution time; provider-reported API duration is kept separately and absent values remain absent.
- INV-5: Workspace documents, durable memory and raw execution records remain authoritative in their existing locations. A reader guide connects their existing retrieval entrances without copying private data into a new index.

## Implementation

1. Add regression tests for native Codex failures, Claude tool results and unmatched result IDs; observe failures before changing adapters/extraction.
2. Preserve structured results and CLI/API timing through the existing event and usage contracts.
3. Add bounded transcript preview/continuation support to existing MCP session tools, with source coordinates and next-hop calls; retain API access checks.
4. Add message/thread navigation pointers in existing authorized callback projections; preserve full-mode behavior.
5. Document the three source families, locality strategy, error visibility limits and runnable examples. Run targeted builds/tests and independent review.

## State and risk

All new navigation is a pure projection. Existing stores own lifecycle, deletion and access control. No cached graph, migrations, credentials, runtime configuration, service restart or production data changes are needed. Test oversized events, interleaved tool calls, duplicate/unknown IDs, absent statuses, Unicode continuation, empty pages and authorization selectors. The isolated checkout includes the user's uncommitted baseline; only this task's edits are delivered back.
