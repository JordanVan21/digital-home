import { homedir } from "node:os";
import { join } from "node:path";
import { EMBED_MODEL } from "@house/contracts";
import { createClient } from "@supabase/supabase-js";
import sharp from "sharp";
import { createFileFailureMemory, formatEmbed, parseEmbedArgs, runEmbedJob, type EmbedCounts } from "./embedJob";
import { createSupabaseRepository } from "./repository";

/** Photos that failed for good, so tomorrow's run does not fetch them again (AGE-50). */
export const FAILURES_FILE =
  process.env.EMBED_FAILURES_FILE ?? join(homedir(), ".cache", "digital-home", "embed-photo-failures.json");

/**
 * `pnpm listings embed [--limit N] [--deadline-minutes N]` (AGE-50): photo and text
 * vectors for units that miss them. Returns the exit code: 0 ok (photos that could not
 * be fetched are counted, not fatal), 1 stopped early (deadline, or downloads blocked),
 * 2 usage error.
 */
export async function runEmbed(
  argv: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number; counts?: EmbedCounts }> {
  let args;
  try {
    args = parseEmbedArgs(argv);
  } catch (e) {
    console.error((e as Error).message);
    return { exitCode: 2 };
  }
  if (!env.SUPABASE_URL || !env.SUPABASE_SERVICE_ROLE_KEY) {
    console.error("Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the repo-root .env");
    return { exitCode: 2 };
  }
  const db = createClient(env.SUPABASE_URL, env.SUPABASE_SERVICE_ROLE_KEY, { auth: { persistSession: false } });
  // Loaded only here: importing the model sets up transformers.js (weights load on first use).
  const { embedImages, embedTexts } = await import("./embed/model");
  const failures = await createFileFailureMemory(FAILURES_FILE);
  // A known-good image: if the model cannot embed even this, a failure is the model's.
  const probeImage = await sharp({
    create: { width: 64, height: 64, channels: 3, background: { r: 120, g: 160, b: 200 } },
  })
    .jpeg()
    .toBuffer();
  try {
    const counts = await runEmbedJob(
      createSupabaseRepository(db),
      { id: EMBED_MODEL, embedImages, embedTexts },
      { limit: args.limit, deadlineMinutes: args.deadlineMinutes, failures, probeImage },
    );
    console.log(formatEmbed(counts));
    return { exitCode: counts.stopped ? 1 : 0, counts };
  } finally {
    await failures.save();
    console.log(`photos remembered as failed (skipped for 30 days): ${failures.size()} in ${FAILURES_FILE}`);
  }
}
