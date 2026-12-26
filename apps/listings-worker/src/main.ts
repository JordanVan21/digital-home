// Listings worker CLI.
//   pnpm listings:once                          every active search x traditional source, once
//   pnpm listings:once --force                  ... even if a source already ran ok today
//   pnpm listings ingest <file.json> --source <src> [--complete]   (relative paths: from where pnpm ran)
//   pnpm listings ingest --skip <src> --reason "<text>"
//   pnpm listings ingest <gallery.json> --source <zillow|apartments_com> --gallery   photo galleries, no run row (AGE-58)
//   pnpm listings backfill-details [--limit N] [--source <src>]   re-read detail pages of postings without photos
//   pnpm listings backfill-details --recheck-counts [--limit N]   re-read pages whose beds/baths may be wrong, correct them (AGE-26)
//   pnpm listings fill-cities [--dry-run] [--limit N]              city from the map pin for units with none (AGE-26)
//   pnpm listings backfill-facts [--limit N]                      fill postings' own facts from stored data, no network (AGE-24)
//   pnpm listings dedupe [--dry-run] [--limit N]                  merge duplicate units (AGE-22)
//   pnpm listings classify [--dry-run]                            office/land/parking/room ads out of the apartments (AGE-27)
//   pnpm listings split [--dry-run] [--exclude-file <path>]                               split units holding unrelated ads (AGE-23)
//   pnpm listings places-match [--limit N] [--dry-run] [--refresh-days 30] [--audit]       Google place id per apartment unit (AGE-47)
//   pnpm listings backfill-details --descriptions [--dry-run] [--limit N]                  ad text of postings that have none (AGE-50)
//   pnpm listings embed [--limit N] [--deadline-minutes N]                                  photo/text vectors for vibe search (AGE-50)
//   pnpm listings tag-photos [--max-batches N] [--deadline-minutes N]                        Codex photo tags for vibe search (AGE-51)
// Runs on the Mac with the service-role key (never in a client). See README.md.
// Exit codes: 0 ok; 1 a run was recorded as failed; 2 usage error (nothing recorded);
// 3 crashed or hit the hard deadline (a run may not have been recorded).
import { homedir } from "node:os";
import { join } from "node:path";
import { createClient } from "@supabase/supabase-js";
import { formatBackfill } from "./backfill";
import { formatClassify } from "./classifyPostings";
import { formatFacts } from "./backfillFacts";
import { formatDedupe } from "./dedupe";
import { formatFillCities } from "./fillCities";
import { formatGallery } from "./gallery";
import { formatSplit } from "./split";
import { geocode, reverseGeocodeCity } from "./geocode";
import { acquireSourceLock } from "./lock";
import { stamp, trimLog } from "./logs";
import { readInputFile } from "./inputFile";
import { hashPhotoUrl } from "./photoHash";
import { EMBED_DEADLINE_MINUTES, parseEmbedArgs } from "./embedJob";
import { runEmbed } from "./embedMain";
import { runPlacesMatch } from "./placesMain";
import { TAG_DEADLINE_MINUTES, parseTagArgs } from "./tagJob";
import { runTagPhotos } from "./tagMain";
import { createSupabaseRepository } from "./repository";
import { UsageError, execute, formatTable, parseArgs } from "./run";
import { scrapeOwnerIdsFromEnv } from "./searchPolicy";
import { craigslistAdapter } from "./sources/craigslist";

const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  // Still bracketed by timestamped lines, so the launchd log shows when it failed (review minor 10).
  console.log(stamp(`listings start ${process.argv.slice(2).join(" ")}`));
  console.error(
    "Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the repo-root .env",
  );
  console.log(stamp("listings end exit=2 duration=0.0s"));
  process.exit(2);
}

// Keep the launchd logs bounded: they are append-only files that nothing else rotates.
const logDir = join(homedir(), "Library", "Logs", "digital-home");
await Promise.all(
  ["listings.log", "listings.err.log"].map((f) => trimLog(join(logDir, f))),
);

const started = Date.now();
const finish = (code: number): never => {
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  console.log(stamp(`listings end exit=${code} duration=${secs}s`));
  process.exit(code);
};

// places-match reads no listing site and takes no source lock: its own entry (AGE-47).
if (process.argv[2] === "places-match") {
  console.log(stamp(`listings start ${process.argv.slice(2).join(" ")}`));
  try {
    finish((await runPlacesMatch(process.argv.slice(3), process.env)).exitCode);
  } catch (err) {
    console.error(stamp(String((err as Error)?.stack ?? err)));
    finish(3);
  }
}

// embed reads only photo hosts (politely) and takes no source lock: its own entry (AGE-50).
if (process.argv[2] === "embed") {
  console.log(stamp(`listings start ${process.argv.slice(2).join(" ")}`));
  // Backstop for a hang the job's own deadline (checked between units) cannot interrupt.
  let minutes = EMBED_DEADLINE_MINUTES;
  try {
    minutes = parseEmbedArgs(process.argv.slice(3)).deadlineMinutes;
  } catch {
    // runEmbed reports the usage error
  }
  setTimeout(() => {
    console.error(stamp("hard deadline exceeded; exiting"));
    finish(3);
  }, minutes * 60_000 + 5 * 60_000);
  try {
    finish((await runEmbed(process.argv.slice(3), process.env)).exitCode);
  } catch (err) {
    console.error(stamp(String((err as Error)?.stack ?? err)));
    finish(3);
  }
}

// tag-photos reads only photo hosts (politely) and Codex; no source lock (AGE-51).
if (process.argv[2] === "tag-photos") {
  console.log(stamp(`listings start ${process.argv.slice(2).join(" ")}`));
  // Backstop past the job's own deadline (checked between batches) and one Codex timeout.
  let minutes = TAG_DEADLINE_MINUTES;
  try {
    minutes = parseTagArgs(process.argv.slice(3)).deadlineMinutes;
  } catch {
    // runTagPhotos reports the usage error
  }
  setTimeout(() => {
    console.error(stamp("hard deadline exceeded; exiting"));
    finish(3);
  }, minutes * 60_000 + 15 * 60_000);
  try {
    finish((await runTagPhotos(process.argv.slice(3), process.env)).exitCode);
  } catch (err) {
    console.error(stamp(String((err as Error)?.stack ?? err)));
    finish(3);
  }
}

try {
  const cmd = parseArgs(process.argv.slice(2));
  console.log(stamp(`listings start ${process.argv.slice(2).join(" ")}`));
  if (cmd.kind !== "skip") {
    // Backstop for a hang the in-run deadline cannot interrupt (e.g. a stuck database call).
    setTimeout(
      () => {
        console.error(stamp("hard deadline exceeded; exiting"));
        finish(3);
      },
      cmd.deadlineMinutes * 60_000 + 60_000,
    );
  }
  const db = createClient(url, serviceKey, { auth: { persistSession: false } });
  const repo = createSupabaseRepository(db);
  const scrapeOwnerIds = scrapeOwnerIdsFromEnv(process.env);
  const { rows, exitCode, staleClosed, backfill, facts, dedupe, split, cities, classified, gallery } = await execute(cmd, {
    repo,
    adapters: [craigslistAdapter],
    geocode,
    reverseGeocodeCity,
    hashPhoto: hashPhotoUrl,
    readFile: readInputFile,
    lock: (source, command) => acquireSourceLock(source, command),
    // Only these owners' searches are scraped (AGE-32); unset: every account's.
    ...(scrapeOwnerIds ? { scrapeOwnerIds } : {}),
  });
  if (staleClosed) console.log(`closed ${staleClosed} interrupted run(s) left running`);
  if (backfill) console.log(formatBackfill(backfill));
  else if (facts) console.log(formatFacts(facts));
  else if (dedupe) console.log(formatDedupe(dedupe));
  else if (split) console.log(formatSplit(split));
  else if (cities) console.log(formatFillCities(cities));
  else if (classified) console.log(formatClassify(classified));
  else if (gallery) console.log(formatGallery(gallery));
  else console.log(rows.length ? formatTable(rows) : "No active searches.");
  // A unit whose recomputed fingerprint another unit holds kept its old one (AGE-26).
  const taken = repo.fingerprintConflicts();
  if (taken.length > 0)
    console.log(`dedupe candidates (fingerprint taken by another unit): ${taken.join(", ")}`);
  finish(exitCode);
} catch (err) {
  console.error(
    stamp(
      String(
        err instanceof UsageError
          ? err.message
          : ((err as Error)?.stack ?? err),
      ),
    ),
  );
  finish(err instanceof UsageError ? 2 : 3);
}
