// Runs the real PreToolUse hook as Claude Code would: hook JSON on stdin, decision on stdout.
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const GUARD = join(dirname(fileURLToPath(import.meta.url)), "..", "chrome-url-guard.mjs");
const NAVIGATE = "mcp__claude-in-chrome__navigate";
const TAB = "mcp__claude-in-chrome__tabs_create_mcp";

function decide(stdin: string) {
  const r = spawnSync(process.execPath, [GUARD], { input: stdin, encoding: "utf8" });
  expect(r.status).toBe(0);
  if (!r.stdout.trim()) return { decision: "pass" as const, reason: "" };
  const out = JSON.parse(r.stdout).hookSpecificOutput;
  expect(out.hookEventName).toBe("PreToolUse");
  return { decision: out.permissionDecision as string, reason: out.permissionDecisionReason as string };
}
const call = (tool_name: string, tool_input: Record<string, unknown>) =>
  decide(JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input }));

describe("chrome-url-guard", () => {
  it.each([
    "https://www.zillow.com/fremont-ca/rentals/",
    "https://zillow.com/homedetails/1_zpid/",
    "https://www.apartments.com/fremont-ca/2/",
    "https://apartments.com/",
    "https://WWW.ZILLOW.COM/fremont-ca/rentals/?searchQueryState=%7B%7D",
  ])("lets %s through (to the normal permission rules)", (url) => {
    expect(call(NAVIGATE, { url, tabId: 1 }).decision).toBe("pass");
    expect(call(TAB, { url }).decision).toBe("pass");
  });

  it.each([
    "https://zillow.com.attacker.io/",
    "https://attacker.io/?u=zillow.com",
    "https://attacker.io/zillow.com",
    "https://www.zillow.com@attacker.io/",
    "https://evilzillow.com/",
    "https://maps.zillow.com/",
    "https://www.zillow.com:8443/",
    "http://www.zillow.com/",
    "file:///Users/me/repo/.env",
    "chrome://settings/",
    "chrome-extension://abc/options.html",
    "data:text/html,<script>1</script>",
    "javascript:alert(1)",
    "about:blank",
    "back",
    "forward",
    "zillow.com",
    "",
  ])("denies %j", (url) => {
    const r = call(NAVIGATE, { url, tabId: 1 });
    expect(r.decision).toBe("deny");
    expect(r.reason).toMatch(/only https:\/\/ \(www\.\)zillow\.com/);
  });

  it("denies navigate with no url, but allows a blank new tab", () => {
    expect(call(NAVIGATE, { tabId: 1 }).decision).toBe("deny");
    expect(call(TAB, {}).decision).toBe("pass");
    expect(call(TAB, { url: "file:///etc/passwd" }).decision).toBe("deny");
  });

  it("fails closed on input it cannot read", () => {
    expect(decide("not json").decision).toBe("deny");
    expect(decide(JSON.stringify({ tool_name: NAVIGATE, tool_input: { url: 42 } })).decision).toBe("deny");
  });

  it("denies other Chrome tools that can reach a URL if they are ever routed here", () => {
    expect(call("mcp__claude-in-chrome__browser_batch", { actions: [] }).decision).toBe("deny");
  });
});
