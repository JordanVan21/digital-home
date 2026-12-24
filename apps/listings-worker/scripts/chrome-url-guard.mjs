#!/usr/bin/env node
// PreToolUse hook for the unattended Chrome scrape (daily-scrape.sh wires it with
// --settings). The Claude-in-Chrome navigate and tab-create tools accept any URL and
// permission rules cannot restrict MCP tool arguments, so this allows only
// https://(www.)zillow.com and https://(www.)apartments.com and denies everything else
// (file:, chrome:, data:, javascript:, other hosts, history back/forward). Fails closed.
// Allowed calls print nothing, so the normal permission rules still apply.

import { Buffer } from "node:buffer";
import process from "node:process";
import { URL } from "node:url";

const HOSTS = new Set([
  "zillow.com",
  "www.zillow.com",
  "apartments.com",
  "www.apartments.com",
]);
const RULE =
  "the listings scrape may open only https:// (www.)zillow.com and (www.)apartments.com pages";
const NEW_TAB = "mcp__claude-in-chrome__tabs_create_mcp";

/** Why a URL is refused, or null if it is allowed. */
export function refuse(url) {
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
  if (!HOSTS.has(u.hostname)) return `host ${u.hostname} is not allowed`;
  return null;
}

/** Decision for one hook call: null = pass through, else the deny reason. */
export function check(input) {
  const tool = input?.tool_name;
  const args = input?.tool_input ?? {};
  if (tool === NEW_TAB && (args.url === undefined || args.url === "")) return null;
  if (tool !== NEW_TAB && tool !== "mcp__claude-in-chrome__navigate")
    return `${tool ?? "unknown tool"} is not allowed in the listings scrape`;
  const why = refuse(args.url);
  return why === null ? null : `Blocked: ${why}; ${RULE}.`;
}

const chunks = [];
for await (const c of process.stdin) chunks.push(c);
let reason;
try {
  reason = check(JSON.parse(Buffer.concat(chunks).toString("utf8")));
} catch {
  reason = `Blocked: unreadable hook input; ${RULE}.`;
}
if (reason !== null)
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }),
  );
