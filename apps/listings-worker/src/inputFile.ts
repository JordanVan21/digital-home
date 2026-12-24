import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

/**
 * Resolve a CLI file argument. `pnpm listings ...` runs the worker in its package
 * directory, so a relative path is taken from INIT_CWD (where the user ran pnpm),
 * falling back to the process cwd.
 */
export function resolveInputPath(path: string): string {
  return resolve(process.env.INIT_CWD ?? process.cwd(), path);
}

export const readInputFile = (path: string): Promise<string> =>
  readFile(resolveInputPath(path), "utf8");
