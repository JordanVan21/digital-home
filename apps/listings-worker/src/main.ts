// Listings worker CLI.
//   pnpm listings:once                          every active search x traditional source, once
//   pnpm listings:once --force                  ... even if a source already ran ok today
//   pnpm listings ingest <file.json> --source <src>
//   pnpm listings ingest --skip <src> --reason "<text>"
// Runs on the Mac with the service-role key (never in a client). See README.md.
import { readFile } from "node:fs/promises";
import { createClient } from "@supabase/supabase-js";
import { geocode } from "./geocode";
import { hashPhotoUrl } from "./photoHash";
import { createSupabaseRepository } from "./repository";
import { UsageError, execute, formatTable, parseArgs } from "./run";
import { craigslistAdapter } from "./sources/craigslist";

const url = process.env.SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !serviceKey) {
  console.error(
    "Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the repo-root .env",
  );
  process.exit(2);
}

try {
  const cmd = parseArgs(process.argv.slice(2));
  const db = createClient(url, serviceKey, { auth: { persistSession: false } });
  const { rows, exitCode } = await execute(cmd, {
    repo: createSupabaseRepository(db),
    adapters: [craigslistAdapter],
    geocode,
    hashPhoto: hashPhotoUrl,
    readFile: (p) => readFile(p, "utf8"),
  });
  console.log(rows.length ? formatTable(rows) : "No active searches.");
  process.exit(exitCode);
} catch (err) {
  console.error(err instanceof UsageError ? err.message : err);
  process.exit(err instanceof UsageError ? 2 : 1);
}
