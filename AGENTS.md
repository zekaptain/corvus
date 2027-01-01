# Working on corvus

`corvus` is the standalone TypeScript extension for omp (oh-my-pi), backed by the
`agent-memory` Python ledger (`mem`).

## Architectural boundaries

- **Ledger ownership stays in `agent-memory`.** Never duplicate redaction, deterministic
  `uuid5` IDs, append-only lifecycle rules, spool storage, or Quack auth in TypeScript.
- **Zero external runtime npm dependencies.** `package.json` must have no runtime
  `dependencies` (devDependencies for TypeScript, Biome, and types are fine).
- **Zero runtime imports of `@oh-my-pi/*`.** omp's embedded Bun runtime does not expose
  `@oh-my-pi/*` packages to loaded extensions; keep all omp types structural in `src/extension/omp.ts`.
- **Non-blocking capture.** Every omp hook handler must return synchronously (`undefined`)
  without waiting for `mem` or the ledger. Keep the `mem records` child process `unref()`'d,
  track in-flight pipe bytes via `stdin.write` callbacks (Bun leaves `writableLength` at 0),
  and report a missing, dead, or stalled `mem` process strictly once.
- **Safe installer ownership.** `corvus` owns only its managed extension directory
  (`<extensions-dir>/<MANAGED_EXTENSION_DIR_NAME>/`, marked by `manifest.json` with owner,
  version, and SHA-256 hashes of every managed file). Refuse foreign directories, unexpected
  user files, and user-modified managed files. Leave all other files in omp's folders untouched.
- **Isolated tests.** Always pass `--dir` pointing to temporary directories in tests. Never
  touch `~/.omp/` or any live `agent-memory` ledger.

## Repository layout

- `src/constants.ts`: Single source of truth for `CORVUS_VERSION`, `OWNER_MARKER`, and
  `MANAGED_EXTENSION_DIR_NAME`.
- `src/extension/`: Runtime extension files (`index.ts`, `omp.ts`, `mapper.ts`, `sink.ts`, `config.ts`,
  `bridge.ts`, `citations.ts`, `auto-capture.ts`, `tools.ts`, `session-start.ts`, `overlay.ts`,
  `commands.ts`) copied into omp's extensions
  directory by the installer. Must remain self-contained with only relative imports between
  those files and Node/Bun built-ins.
- `src/cli/`: Installer CLI (`install`, `status`, `uninstall`).
- `tests/`: Bun unit tests for event mapping, non-blocking sink, runtime guards, and installer CLI.

## Testing conventions

- Use `bun:test` (`describe`, `test`, `test.for`, `expect`, `expect.poll`, `expect.soft`). Do not import `node:assert` or call `it(`.
- Import `test` from `tests/helpers/fixtures.ts` whenever a test needs `tmpDir` or `cleanup` disposal; register every `BridgeClient`, `CaptureRuntime`, `RecordSink`, spawned PID, and timer in `cleanup`. Note that in `test.for(rows)(title, (row, { tmpDir, cleanup }) => ...)`, fixtures arrive in the second callback parameter.
- Reuse `FakePi` / `FakeSessionManager` (`tests/helpers/fake-omp.ts`) and `InMemoryBridge` (`tests/helpers/in-memory-bridge.ts`) instead of reimplementing test doubles.
- Group related cases in nested `describe` blocks, keep `test` names concise (<= 65 chars), use `test.for` for security/refusal matrices, fold pure-helper/formatting/non-security input tables into a single `test()` with labeled assertions (`expect(val, label)`), and prefer `expect.poll()` over fixed `setTimeout` sleeps.
- `bunfig.toml` preloads `tests/helpers/preload.ts` to scrub and restore `CORVUS_*` and `AGENT_MEMORY_*` env vars around every test.

## Commands

```sh
bun install
bun run typecheck
bun run check
bun test
bun run ci
```

Use Conventional Commits (for example `feat(capture): ...`, `fix(installer): ...`).
