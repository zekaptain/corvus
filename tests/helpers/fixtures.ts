import { test as base, expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type CleanupFn = () => void | Promise<void>;

export interface CleanupRegistry {
  add(fn: CleanupFn): void;
  track<T>(resource: T, dispose: (resource: T) => void | Promise<void>): T;
}

export function mustDefine<T>(value: T | null | undefined, label = "value"): T {
  expect(value, `expected ${label} to be defined`).toBeDefined();
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

export const test = base.extend<{
  tmpDir: string;
  cleanup: CleanupRegistry;
}>({
  // Bun inspects fixture parameter destructuring to detect fixture dependencies.
  // biome-ignore lint/correctness/noEmptyPattern: Bun test.extend requires an object destructuring pattern
  tmpDir: async ({}, use) => {
    const dir = mkdtempSync(join(tmpdir(), "corvus-test-"));
    try {
      await use(dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
  // biome-ignore lint/correctness/noEmptyPattern: Bun test.extend requires an object destructuring pattern
  cleanup: async ({}, use) => {
    const fns: CleanupFn[] = [];
    const registry: CleanupRegistry = {
      add(fn) {
        fns.push(fn);
      },
      track(resource, dispose) {
        fns.push(() => dispose(resource));
        return resource;
      },
    };
    try {
      await use(registry);
    } finally {
      for (const fn of fns.reverse()) {
        try {
          await fn();
        } catch {
          // Best-effort cleanup so one failure never skips remaining teardowns.
        }
      }
    }
  },
});
