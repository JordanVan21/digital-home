#!/usr/bin/env node
// PreToolUse hook for the unattended Chrome scrape (daily-scrape.sh wires it with
// --settings). The Claude-in-Chrome navigate and tab-create tools accept any URL and
// permission rules cannot restrict MCP tool arguments, so this allows only
// https://(www.)zillow.com and https://(www.)apartments.com and denies everything else
// (file:, chrome:, data:, javascript:, other hosts, history back/forward). Fails closed.
// The JavaScript tool (AGE-58) may run only a reviewed snippet from chrome-snippets/,
// byte for byte (the file, or the file without its final newline); any other code is
// denied, as is any argument the tool does not define. A missing or unreadable snippets
// folder allows no JavaScript. Every other tool routed here is denied.
// Allowed calls print nothing, so the normal permission rules still apply.

import { Buffer } from "node:buffer";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";

const HOSTS = new Set([
  "zillow.com",
  "www.zillow.com",
  "apartments.com",
  "www.apartments.com",
]);
const RULE =
  "the listings scrape may open only https:// (www.)zillow.com and (www.)apartments.com pages";
const NEW_TAB = "mcp__claude-in-chrome__tabs_create_mcp";
const JS_TOOL = "mcp__claude-in-chrome__javascript_tool";
/** The JavaScript tool's input schema: `action` must be "javascript_exec", `text` is the code. */
const JS_ARGS = new Set(["action", "text", "tabId"]);
const JS_RULE =
  "the JavaScript tool may run only the reviewed snippets in apps/listings-worker/scripts/chrome-snippets/, unchanged";

/** The exact code strings the JavaScript tool may run: each snippet file, with and without its final newline. */
function loadSnippets() {
  const dir = join(fileURLToPath(new URL(".", import.meta.url)), "chrome-snippets");
  const allowed = new Set();
  try {
    for (const name of readdirSync(dir).filter((n) => n.endsWith(".js"))) {
      const text = readFileSync(join(dir, name), "utf8");
      if (text.trim() === "") continue;
      allowed.add(text);
      if (text.endsWith("\n")) allowed.add(text.slice(0, -1));
    }
  } catch {
    // no snippets: no JavaScript
  }
  return allowed;
}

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

/** Why a JavaScript tool call is refused, or null if it runs an exact reviewed snippet. */
export function refuseScript(args, snippets = loadSnippets()) {
  const extra = Object.keys(args).filter((k) => !JS_ARGS.has(k));
  if (extra.length > 0) return `unexpected argument ${extra.join(", ")}`;
  if (args.action !== "javascript_exec") return "action must be javascript_exec";
  if (typeof args.text !== "string") return "no code given";
  if (!snippets.has(args.text)) return "the code is not a reviewed snippet";
  return null;
}

/** Decision for one hook call: null = pass through, else the deny reason. */
export function check(input) {
  const tool = input?.tool_name;
  const args = input?.tool_input ?? {};
  if (tool === JS_TOOL) {
    const why = typeof args === "object" && !Array.isArray(args) ? refuseScript(args) : "unreadable arguments";
    return why === null ? null : `Blocked: ${why}; ${JS_RULE}.`;
  }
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
