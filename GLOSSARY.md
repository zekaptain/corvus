# Corvus

The standalone omp (oh-my-pi) memory extension that captures session activity, exposes native memory tools, and optionally injects bounded active memories backed by the `agent-memory` Ledger.

## Language

### Runtime

**Ledger**:
The append-only `agent-memory` store that owns redaction, deterministic identities, memory lifecycle rules, spool storage, and authentication.
_Avoid_: database, memory store, backend

**Capture Record**:
A single normalized session event produced from an omp hook for persistence in the Ledger.
_Avoid_: log entry, telemetry event, transcript line

**Capture Sink**:
The non-blocking, one-way stream that delivers Capture Records to `mem records` without delaying omp hooks.
_Avoid_: writer, logger, recorder

**Bridge**:
The persistent request-response channel to `mem bridge` serving memory recall, storage, citations, review, status, and session-start context.
_Avoid_: RPC client, memory server, transport

**Session-Start Injection**:
The opt-in delivery of bounded active memories into an omp session before agent execution, at most once per session and Compaction Epoch.
_Avoid_: prompt injection, context preload

**Compaction Epoch**:
The active conversation segment starting at session root or immediately after the latest compaction entry on the active branch.
_Avoid_: turn window, branch generation

**Extension Config**:
The canonical settings specifying the `mem` executable, Ledger home and port, spool-only mode, tool timeout, and Session-Start Injection limits.
_Avoid_: sink config, stored config, installer options

**omp Host**:
The structural runtime surface exposed by omp—hooks, session manager, tool/command registration, and UI feedback—shielded behind a single adapter so host quirks and defensive checks do not leak across Corvus.
_Avoid_: pi runtime, host context, UI helper

### Installation

**Managed Extension Directory**:
The single subdirectory under omp's extensions folder owned by Corvus and verified by an ownership manifest of file hashes.
_Avoid_: plugin folder, install target

**Sibling Conflict**:
A legacy `agent-memory` extension directory sitting beside the Managed Extension Directory that causes omp to load both and duplicate session capture.
_Avoid_: duplicate install, folder collision
