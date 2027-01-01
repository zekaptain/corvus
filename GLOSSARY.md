# Corvus

The standalone omp (oh-my-pi) memory extension that captures session activity, exposes native memory tools, injects bounded active and per-turn memories, records inline citations, and triggers background memory extraction backed by the `nucifraga` Ledger (formerly `agent-memory`).

## Language

### Runtime

**Ledger**:
The append-only `nucifraga` store that owns redaction, deterministic identities, memory lifecycle rules, spool storage, and authentication.
_Avoid_: database, memory store, backend

**Capture Record**:
A single normalized session event produced from an omp hook for persistence in the Ledger.
_Avoid_: log entry, telemetry event, transcript line

**Capture Sink**:
The non-blocking, one-way stream that delivers Capture Records to `mem records` without delaying omp hooks.
_Avoid_: writer, logger, recorder

**Bridge**:
The persistent request-response channel to `mem bridge` serving the 4 consolidated native memory tools (`memory_search`, `memory_inspect`, `memory_write`, `memory_review`), session-start and per-turn context, inline citation persistence, and background extraction triggers.
_Avoid_: RPC client, memory server, transport

**Session-Start Injection**:
The opt-in delivery of `# Corvus Memory` rules and bounded active memories (filtered to the current project, detected workspace `stack:<name>` scopes, and `global`) into an omp session before agent execution, at most once per session and Compaction Epoch.
_Avoid_: prompt injection, context preload

**Per-Turn Auto-Recall**:
The opt-in, gated `prompt_context` lookup on subsequent main-session turns that injects compact relevant memories (including cross-stack `stack:*` matches when relevant to the prompt) not yet shown in the current Compaction Epoch within a tight fail-open timeout.
_Avoid_: prompt stuffing, continuous retrieval

**Inline Auto-Citation**:
The `[[mem:<8-char-id>]]` and `[[ev:<8-char-id>]]` tags emitted by the agent when relying on shown memories or past events, hidden during streaming, stripped before persistence, and recorded asynchronously via `cite` on turn completion.
_Avoid_: manual citation, footnote tag

**Auto-Capture**:
The opt-in, strictly non-blocking dispatch of `extract_turn` on eligible main-session user messages and `checkpoint_compact` on compaction so `nucifraga` extracts durable memories in the background.
_Avoid_: synchronous extraction, transcript scraping

**Compaction Epoch**:
The active conversation segment starting at session root or immediately after the latest compaction entry on the active branch.
_Avoid_: turn window, branch generation

**Extension Config**:
The canonical settings specifying the `mem` executable, Ledger home and port, spool-only mode, tool timeout, Session-Start Injection, Per-Turn Auto-Recall, and Auto-Capture options.
_Avoid_: sink config, stored config, installer options

**omp Host**:
The structural runtime surface exposed by omp—hooks, session manager, tool/command registration, assistant text renderer, and UI feedback—shielded behind a single adapter so host quirks and defensive checks do not leak across Corvus.
_Avoid_: pi runtime, host context, UI helper

### Installation

**Managed Extension Directory**:
The single subdirectory under omp's extensions folder owned by Corvus and verified by an ownership manifest of file hashes.
_Avoid_: plugin folder, install target

**Sibling Conflict**:
A legacy `agent-memory` extension directory sitting beside the Managed Extension Directory that causes omp to load both and duplicate session capture.
_Avoid_: duplicate install, folder collision
