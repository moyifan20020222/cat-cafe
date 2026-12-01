# Verification

Invariant definitions live in the implementation plan.

- INV-1 / INV-2: MCP recall-chain tests with mocked authorized HTTP results; API callback anchor tests; transcript validation and session query tests. Read a long event through successive exact continuation calls and compare reconstructed content with the original fixture.
- INV-3: Native Claude/Codex adapter tests and F302 tool extraction regressions, including an error followed by a successful retry and an unmatched result ID.
- INV-4: Eval usage mapping tests preserving distinct wall/API durations and missing observations.
- INV-5: Source-linked guide reviewed against actual tool schemas. No source data copied into documentation.

Regression mutations target the built modules actually imported by each test. Targeted tests run after package compilation. Full opted-in regression replay is required before a completion claim; report any environment or baseline blocker explicitly.

## Results — 2026-11-24

- API and MCP TypeScript compilation: passed.
- Targeted API suite (17 files): 522 tests passed, including provider transformations, callback projections, session pagination/permissions, run storage/backfill and tool receipts.
- MCP suite (4 files): 47 tests passed, including exact Unicode event reconstruction, bounded invocation/digest reads, document pointers and file-page continuation.
- Existing LlmCallDashboard component suite: 5 tests passed. The only UI change clarifies that latency covers an Agent execution including tools.
- Biome on all 21 touched code/test files: passed after formatting. No unsafe fixes applied.
- `node scripts/regression-corpus.mjs run --all`: all 7 registered case files passed after mutation probes restored their targets.
- Three mutation probes: removing result-ID protection, dropping chat event coordinates and removing truncated-event continuation each made the relevant test fail; all three mutations were killed with zero survived/unreached/invalid cases.

The initial new tests failed for the intended missing behavior before implementation. An existing evidence-tools assertion contained unescaped literal parentheses; its expected output was corrected without changing the coverage renderer.

Static self-review also removed a false file pointer for synthetic thread source paths. CLI error bodies remain in the transcript; the run projection gains only separate provider timing fields, not a second copy of tool output.

Validation ran in an isolated checkout containing a copy of the user's uncommitted baseline, using existing dependencies. No service restart or real provider invocation was performed. HTTP route tests use Fastify injection and MCP tests use fixture HTTP responses, so these results do not establish completeness of CLI-internal telemetry or behavior of an unobserved provider version.

Independent review was attempted, but child agents received a gateway placeholder instead of task text and produced no review. Those attempts are not counted as validation. This is an uncommitted source delivery, not a release or merge approval.
