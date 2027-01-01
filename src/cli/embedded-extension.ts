/**
 * Registry for extension source files embedded into standalone binaries compiled
 * with `bun build --compile`.
 *
 * Remains `null` when running from source so the installer reads directly from
 * `src/extension/` with zero duplication. The build script registers exact
 * `Buffer` contents before invoking `runCliAsync`.
 */

let embeddedFiles: Readonly<Record<string, Buffer>> | null = null;

export function registerEmbeddedExtensionFiles(files: Record<string, Buffer>): void {
  embeddedFiles = files;
}

export function getEmbeddedExtensionFiles(): Readonly<Record<string, Buffer>> | null {
  return embeddedFiles;
}
