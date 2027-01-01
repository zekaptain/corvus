/**
 * Progressive TUI helpers for `corvus setup`.
 *
 * Uses `charmbracelet/gum` when installed on PATH and running interactively
 * without `--yes`. Falls back cleanly to zero-dependency readline/ANSI output
 * when `gum` is absent, stdout/stdin is not a TTY, or `--yes` is passed.
 */

import { spawnSync } from "node:child_process";
import { createInterface } from "node:readline/promises";
import { findExecutableOnPath } from "./installer.ts";

export interface UiCommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

export interface UiDeps {
  isTTY: boolean;
  yes: boolean;
  findExecutable: (command: string) => string | undefined;
  runGumCapture: (gumPath: string, args: string[]) => UiCommandResult;
  runGumInteractive: (gumPath: string, args: string[]) => UiCommandResult;
  promptLine: (question: string) => Promise<string>;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface SetupUI {
  readonly useGum: boolean;
  readonly gumPath: string | null;
  banner(title: string, subtitle?: string): void;
  step(index: number, total: number, title: string): void;
  info(message: string): void;
  success(message: string): void;
  warn(message: string): void;
  error(message: string): void;
  confirm(message: string, defaultValue?: boolean): Promise<boolean>;
  choose<T extends string>(message: string, choices: readonly T[], defaultChoice?: T): Promise<T>;
  runWithSpinner(
    title: string,
    command: string,
    args: string[],
    runDirect: () => UiCommandResult,
  ): UiCommandResult;
}

export function defaultUiDeps(
  io: { stdout: (line: string) => void; stderr: (line: string) => void },
  options: { isTTY?: boolean; yes?: boolean } = {},
): UiDeps {
  const isTTY = options.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);
  const yes = Boolean(options.yes);

  return {
    isTTY,
    yes,
    findExecutable: findExecutableOnPath,
    runGumCapture: (gumPath, args) => {
      const result = spawnSync(gumPath, args, {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      return {
        exitCode: result.status,
        stdout: result.stdout ?? "",
        stderr: result.stderr ?? "",
        ...(result.error ? { error: result.error.message } : {}),
      };
    },
    runGumInteractive: (gumPath, args) => {
      const result = spawnSync(gumPath, args, {
        stdio: ["inherit", "inherit", "inherit"],
      });
      return {
        exitCode: result.status,
        stdout: "",
        stderr: "",
        ...(result.error ? { error: result.error.message } : {}),
      };
    },
    promptLine: async (question) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return await rl.question(question);
      } finally {
        rl.close();
      }
    },
    stdout: io.stdout,
    stderr: io.stderr,
  };
}

export function createSetupUI(deps: UiDeps): SetupUI {
  const gumPath = deps.isTTY && !deps.yes ? (deps.findExecutable("gum") ?? null) : null;
  const useGum = gumPath !== null;

  const styledLine = (text: string, gumFlags: string[]): string | null => {
    if (!useGum || !gumPath) return null;
    const res = deps.runGumCapture(gumPath, ["style", ...gumFlags, text]);
    if (res.exitCode !== 0 || !res.stdout) return null;
    return res.stdout.replace(/\n$/, "");
  };

  return {
    useGum,
    gumPath,

    banner(title, subtitle) {
      if (useGum && gumPath) {
        const content = subtitle ? `${title}\n${subtitle}` : title;
        const styled = styledLine(content, ["--border", "rounded", "--padding", "0 1", "--bold"]);
        if (styled !== null) {
          deps.stdout(styled);
          return;
        }
      }
      deps.stdout(title);
      if (subtitle) {
        deps.stdout(subtitle);
      }
    },

    step(index, total, title) {
      const label = `[${index}/${total}] ${title}`;
      const styled = styledLine(label, ["--bold"]);
      deps.stdout(styled ?? `\n${label}`);
    },

    info(message) {
      deps.stdout(`  ${message}`);
    },

    success(message) {
      const styled = styledLine(`OK  ${message}`, ["--foreground", "2"]);
      deps.stdout(`  ${styled ?? `OK  ${message}`}`);
    },

    warn(message) {
      const styled = styledLine(`WARN  ${message}`, ["--foreground", "3"]);
      deps.stderr(`  ${styled ?? `WARN  ${message}`}`);
    },

    error(message) {
      const styled = styledLine(`FAIL  ${message}`, ["--foreground", "1"]);
      deps.stderr(`  ${styled ?? `FAIL  ${message}`}`);
    },

    async confirm(message, defaultValue = true) {
      if (deps.yes) {
        return true;
      }
      if (!deps.isTTY) {
        return false;
      }
      if (useGum && gumPath) {
        const args = defaultValue ? ["confirm", message] : ["confirm", "--default=false", message];
        const res = deps.runGumInteractive(gumPath, args);
        return res.exitCode === 0;
      }
      const hint = defaultValue ? "[Y/n]" : "[y/N]";
      const answer = (await deps.promptLine(`  ${message} ${hint} `)).trim().toLowerCase();
      if (!answer) {
        return defaultValue;
      }
      if (answer === "y" || answer === "yes") {
        return true;
      }
      if (answer === "n" || answer === "no") {
        return false;
      }
      return defaultValue;
    },

    async choose<T extends string>(
      message: string,
      choices: readonly T[],
      defaultChoice?: T,
    ): Promise<T> {
      const fallback = defaultChoice ?? choices[0];
      if (deps.yes || !deps.isTTY || choices.length === 0) {
        return fallback;
      }
      if (useGum && gumPath) {
        const res = deps.runGumCapture(gumPath, ["choose", "--header", message, ...choices]);
        if (res.exitCode === 0) {
          const picked = res.stdout.trim();
          if ((choices as readonly string[]).includes(picked)) {
            return picked as T;
          }
        }
        return fallback;
      }
      deps.stdout(`  ${message}`);
      choices.forEach((choice, idx) => {
        const marker = choice === fallback ? " (default)" : "";
        deps.stdout(`    ${idx + 1}. ${choice}${marker}`);
      });
      const answer = (await deps.promptLine(`  Choose [1-${choices.length}]: `)).trim();
      if (!answer) return fallback;
      const num = Number(answer);
      if (Number.isInteger(num) && num >= 1 && num <= choices.length) {
        return choices[num - 1];
      }
      if ((choices as readonly string[]).includes(answer)) {
        return answer as T;
      }
      return fallback;
    },

    runWithSpinner(title, command, args, runDirect) {
      if (useGum && gumPath) {
        const res = deps.runGumInteractive(gumPath, [
          "spin",
          "--spinner",
          "dot",
          "--title",
          title,
          "--show-error",
          "--",
          command,
          ...args,
        ]);
        if (res.exitCode !== null && res.error === undefined) {
          return res;
        }
      }
      deps.stdout(`  ${title}...`);
      return runDirect();
    },
  };
}
