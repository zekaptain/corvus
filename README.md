# corvus

Standalone TypeScript memory extension for [omp](https://omp.sh) backed by `agent-memory` (`mem`).

## What is included

- **Session capture extension** (`src/extension/`): Maps omp lifecycle, message, tool, compaction,
  subagent, switch, fork, and branch hook events to `agent-memory` schema v1 capture records and
  streams them non-blockingly to `mem records`.
- **Consolidated 4-tool memory surface** (`src/extension/`): Registers `memory_search`,
  `memory_inspect`, `memory_write`, and `memory_review` over `mem bridge` (approval remains
  human-only via `mem review`).
- **Session-start injection, gated per-turn auto-recall, and inline auto-citations**:
  - Opt-in Session-Start Injection delivers `# Corvus Memory` rules and bounded active memories
    filtered to the current project, detected workspace `stack:<name>` scopes, and `global`, with
    8-char `[mem:<8-char>]` IDs once per `(sessionId, compactionEpoch)`.
  - Opt-in gated per-turn recall (`prompt_context`) injects compact relevant memories (including
    cross-stack `stack:*` matches when the prompt mentions them) on subsequent main-session prompts
    (`>= 16` chars, non-slash, non-revive) while deduplicating IDs already shown in the current
    compaction epoch.
  - Inline `[[mem:<8-char-id>]]` and `[[ev:<8-char-id>]]` citations are hidden during streaming
    (`registerAssistantTextRenderer`), stripped before persistence (`assistant_message`), and
    auto-recorded via non-blocking `cite` on `turn_end` bound to the answer event.
- **Non-blocking background auto-capture and `/corvus` commands**:
  - Opt-in background capture dispatches `extract_turn` on main-session user messages and
    `checkpoint_compact` on compaction (`session_before_compact` / `session.compacting`) without
    blocking omp hooks.
  - Registers `/corvus status`, `/corvus inject [status|on|off|show|preview [query]]`,
    `/corvus capture [status|on|off]`, and `/corvus help`, plus a quiet footer status pill and
    dismissible `Alt+Shift+M` modal overlay to inspect hidden session-start and per-turn
    injections without cluttering the chat transcript.
- **Installer CLI** (`src/cli/`): Safely installs, checks status of, and uninstalls the managed
  extension directory under omp's extensions folder (`~/.omp/agent/extensions/corvus` by default,
  or `--dir <path>`), verifying ownership and file SHA-256 hashes via `manifest.json`.

## Requirements

- [Bun](https://bun.sh) (for development, typechecking, linting, and running tests/CLI)
- An initialized `agent-memory` installation providing the `mem` CLI

## Development

```sh
bun install
bun run typecheck
bun run check
bun test
bun run ci
```

## CLI usage

```sh
bun run src/cli/index.ts install [--dir PATH] [--mem PATH] [--home PATH] [--port PORT] [--spool-only] \
  [--preset full|capture-only] \
  [--[no-]session-start-injection] [--session-start-max-chars N] [--session-start-max-items N] [--session-start-timeout-ms N] \
  [--[no-]per-turn-recall] [--per-turn-recall-max-chars N] [--per-turn-recall-max-items N] [--per-turn-recall-timeout-ms N] \
  [--[no-]auto-capture]
bun run src/cli/index.ts status [--dir PATH] [--preset full|capture-only] [--json]
bun run src/cli/index.ts doctor [--dir PATH] [--mem PATH] [--home PATH] [--port PORT] [--json]
bun run src/cli/index.ts uninstall [--dir PATH]
```

Presets on `corvus install` (and `corvus status` comparison):
- `--preset full` enables `sessionStartInjection`, `perTurnRecall`, and `autoCapture`.
- `--preset capture-only` disables all three.
- Omitting `--preset` on `corvus install` keeps the existing all-off defaults.
- Explicit `--[no-]*` flags always override `--preset` regardless of argument order.

`corvus doctor` checks `omp`, `mem`, ledger initialization, DuckDB extensions (`fts`, `quack`),
`mem service` status (when supported by `mem`), `mem serve` reachability (`mem smoke --live`),
spool queue counts (`mem spool status`), Corvus extension manifest integrity, and legacy
`agent-memory` sibling conflicts. It prints exact remediation commands for every warning or
failure, supports `--json`, and exits `0` when no check fails (`1` if any check fails).

## License

Corvus is licensed under the [Apache License, Version 2.0](LICENSE) (`Apache-2.0`).
This license grants no rights to the memories or session data you store with Corvus.
