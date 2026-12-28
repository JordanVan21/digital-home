#!/usr/bin/env node
// PreToolUse hook for the recon Chrome runs (Apartment List shortlist and building-site
// floor plans). Wired by chromeRun.ts with --settings as
//   node guard.mjs --snippets <abs.js,abs.js,...> --hosts <host,host,...>
// Read-only by construction (spec §4.1a, plan Global Constraints):
// - the JavaScript tool runs only with action "javascript_exec", no extra keys, and text
//   byte-equal to one of the listed reviewed snippet files (a trailing newline ignored);
// - navigate / new tab only to https URLs whose host is a listed host or a subdomain of
//   one, with no credentials or port ("apartmentlist.com" covers www.; a building site is
//   passed as its exact host, so only that host and its subdomains pass);
// - every other tool routed here (computer, browser_batch, form_input...) is denied.
// Fails closed. Allowed calls print nothing, so the normal permission rules still apply.
// Ported from the spike's al-guard2.mjs and scripts/chrome-url-guard.mjs.

import { readFileSync } from "node:fs";
import { Buffer } from "node:buffer";
import process from "node:process";
import { URL, pathToFileURL } from "node:url";

const JS = "mcp__claude-in-chrome__javascript_tool";
const NAVIGATE = "mcp__claude-in-chrome__navigate";
const NEW_TAB = "mcp__claude-in-chrome__tabs_create_mcp";
const JS_KEYS = new Set(["text", "action", "tabId"]);

/** `--snippets a,b --hosts x,y` -> { snippets: string[] (texts), hosts: string[] }; unreadable snippet files throw. */
export function parseArgs(argv) {
  const list = (flag) => {
    const i = argv.indexOf(flag);
    return i >= 0 && argv[i + 1] ? argv[i + 1].split(",").map((s) => s.trim()).filter(Boolean) : [];
  };
  return {
    snippets: list("--snippets").map((p) => readFileSync(p, "utf8").replace(/\n$/, "")),
    hosts: list("--hosts").map((h) => h.toLowerCase()),
  };
}

/** Why a URL is refused, or null if it is allowed. */
export function refuseUrl(url, hosts) {
  if (typeof url !== "string" || url.trim() === "") return "no URL given";
  let u;
  try {
    u = new URL(url);
  } catch {
    return `not an absolute URL: ${JSON.stringify(url.slice(0, 200))}`;
  }
  if (u.protocol !== "https:") return `scheme ${u.protocol} is not allowed`;
  if (u.username || u.password) return "URLs with credentials are not allowed";
  if (u.port) return `port ${u.port} is not allowed`;
  const host = u.hostname.toLowerCase();
  if (!hosts.some((h) => host === h || host.endsWith(`.${h}`))) return `host ${host} is not allowed`;
  return null;
}

/** Decision for one hook call: null = pass through, else the deny reason. */
export function check(input, config) {
  const tool = input?.tool_name;
  const a = input?.tool_input ?? {};
  if (tool === JS) {
    const extra = Object.keys(a).filter((k) => !JS_KEYS.has(k));
    const ok =
      extra.length === 0 &&
      a.action === "javascript_exec" &&
      typeof a.text === "string" &&
      config.snippets.includes(a.text.replace(/\n$/, ""));
    return ok ? null : "Blocked: only the reviewed read-only snippets may run, copied exactly.";
  }
  if (tool === NEW_TAB && (a.url === undefined || a.url === "")) return null;
  if (tool !== NAVIGATE && tool !== NEW_TAB) return `${tool ?? "unknown tool"} is not allowed in the recon run`;
  const why = refuseUrl(a.url, config.hosts);
  return why === null ? null : `Blocked: ${why}; only https pages on ${config.hosts.join(", ") || "(no hosts)"}.`;
}

const deny = (reason) =>
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }),
  );

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  let reason;
  try {
    reason = check(JSON.parse(Buffer.concat(chunks).toString("utf8")), parseArgs(process.argv.slice(2)));
  } catch (err) {
    reason = `Blocked: guard could not decide (${String(err?.message ?? err).slice(0, 200)}).`;
  }
  if (reason !== null) deny(reason);
}
