// Recon CLI (Apartment List -> 3D proof of concept, Task 1).
//   pnpm recon probe <url...>      discovery: run the al-probe-* snippets on Apartment List pages
//   pnpm recon import              shortlist import only -> .cache/recon/shortlist.json
//   pnpm recon site <url> [--no-chrome]   one building site (HTTP, then Chrome)
//   pnpm recon sweep [--skip-import] [--resume] [--no-chrome] [--no-db] [--only <alId,...>]
//                                  shortlist import + floor-plan coverage; --resume reuses today's
//                                  Chrome site results (after a Claude usage limit)
//   pnpm recon compare [--dry-run] [--rescore] [--only <id,...>] [--models claude,codex]
//                                  structure pass, Claude vs Codex, scored against truth.json (Task 3);
//                                  cached per plan/model/prompt version, so a rerun resumes
//   pnpm recon build [<unitId|planId> ...] [--all] [--model claude|codex] [--user <email>] [--dry-run] [--delete]
//                                  houses + rooms for the editor from the cached readings (Task 4)
//   pnpm recon design [<planId> ...] [--models claude,codex] [--user <email>] [--offline] [--resume] [--dry-run] [--delete]
//                                  realism pass: finishes + furniture, one "· Claude design" and one
//                                  "· Codex design" clone of each whole-apartment room (Task 5)
//   pnpm recon house-designs [--user <email>] [--dry-run] [--delete]
//                                  per-room design rows for the house view (AGE-63); seconds, no models
// Needs the Mac on AC power (Chrome runs are long), except house-designs. Read-only browsing only.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CACHE_DIR, SNIPPET_DIR, rulesPreamble, runChrome } from "./chromeRun";

const [cmd, ...rest] = process.argv.slice(2);

function onAcPower(): boolean {
  try {
    return /AC Power/.test(execFileSync("pmset", ["-g", "batt"], { encoding: "utf8" }));
  } catch {
    return false;
  }
}

// house-designs is a few seconds of database writes (no Chrome, no models).
if (cmd !== "house-designs" && !onAcPower()) {
  console.error("Not on AC power: plug the Mac in before a recon run.");
  process.exit(2);
}

if (cmd === "probe") {
  const urls = rest.filter((u) => u.startsWith("https://"));
  const snippets = readdirSync(SNIPPET_DIR).filter((f) => f.startsWith("al-probe-")).sort();
  const prompt = `${rulesPreamble(snippets)}

For each URL below: navigate to it, wait for it to settle (read_page once), then run each snippet once, in order: ${snippets.join(", ")}.
URLs:
${urls.map((u) => `- ${u}`).join("\n")}
Then close your tab and reply with one line per URL saying whether the page loaded.`;
  const r = await runChrome({ prompt, snippets, hosts: ["apartmentlist.com"], timeoutMs: 15 * 60_000, label: "probe" });
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(join(CACHE_DIR, "probe.json"), JSON.stringify(r, null, 2));
  console.log(JSON.stringify({ exitCode: r.exitCode, timedOut: r.timedOut, guardFailures: r.guardFailures, calls: r.calls.length, transcript: r.transcriptPath }, null, 2));
  console.log(r.reply);
} else if (cmd === "import") {
  const { importShortlist } = await import("./shortlist");
  const { buildings, run } = await importShortlist();
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(join(CACHE_DIR, "shortlist.json"), JSON.stringify({ at: new Date().toISOString(), buildings, run }, null, 2));
  console.log(JSON.stringify({ exitCode: run.exitCode, timedOut: run.timedOut, guardFailures: run.guardFailures, calls: run.calls.length, buildings: buildings.length }));
  console.log(run.reply);
} else if (cmd === "site") {
  // One building site: plain HTTP, then (unless --no-chrome) the Chrome fallback.
  const { fetchSiteFloorplans } = await import("./siteFloorplans");
  const { chromeSiteFloorplans } = await import("./sweep");
  const url = rest.find((u) => /^https?:\/\//.test(u))!;
  const http = await fetchSiteFloorplans(url);
  const chrome = rest.includes("--no-chrome") ? null : await chromeSiteFloorplans(url);
  for (const r of [http, chrome]) if (r) console.log(r.source, r.failure ?? "", r.plans.map((p) => `${p.name}:${p.beds}:${p.sqft}:${p.images[0]}`).join("\n  "));
} else if (cmd === "sweep") {
  const { runSweepCli } = await import("./sweep");
  process.exit(await runSweepCli(rest));
} else if (cmd === "compare") {
  const { runCompareCli } = await import("./compare");
  process.exit(await runCompareCli(rest));
} else if (cmd === "build") {
  const { runBuildCli } = await import("./build");
  process.exit(await runBuildCli(rest));
} else if (cmd === "design") {
  const { runDesignCli } = await import("./realism");
  process.exit(await runDesignCli(rest));
} else if (cmd === "house-designs") {
  const { runHouseDesignsCli } = await import("./houseDesigns");
  process.exit(await runHouseDesignsCli(rest));
} else {
  console.error("usage: pnpm recon probe <url...> | pnpm recon sweep | pnpm recon compare | pnpm recon build | pnpm recon design | pnpm recon house-designs");
  process.exit(2);
}
