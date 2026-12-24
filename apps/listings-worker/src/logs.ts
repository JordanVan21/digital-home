import { readFile, writeFile } from "node:fs/promises";

export const MAX_LOG_LINES = 5000;

/** Keep only the last `max` lines of a log file. A missing file is fine. Writes in place so launchd's open handle stays valid. */
export async function trimLog(
  path: string,
  max = MAX_LOG_LINES,
): Promise<void> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return;
  }
  const lines = text.split("\n");
  // A trailing newline yields an empty last element; it does not count as a line.
  const body = lines.at(-1) === "" ? lines.slice(0, -1) : lines;
  if (body.length <= max) return;
  await writeFile(path, body.slice(-max).join("\n") + "\n");
}

/** One ISO-timestamped log line. */
export const stamp = (msg: string, now: Date = new Date()): string =>
  `${now.toISOString()} ${msg}`;
