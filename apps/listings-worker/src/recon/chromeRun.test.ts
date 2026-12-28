import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { SNIPPET_DIR, extractSnippetCalls, finalReply, usageLimit, hookCommand, parseToolValue, selfTestGuard, settingsJson, snippetText } from "./chromeRun";

const C = "mcp__claude-in-chrome__";
const ALL = readdirSync(SNIPPET_DIR).filter((f) => f.endsWith(".js")).sort();

describe("snippet files", () => {
  it("are all single expressions that parse, and each returns at most 950 characters by construction", () => {
    expect(ALL.length).toBeGreaterThan(10);
    for (const f of ALL) {
      const text = snippetText(f);
      expect(() => new Function(`return ${text}`), f).not.toThrow();
      expect(text.startsWith("(() => {"), f).toBe(true);
      expect(text.endsWith("})()"), f).toBe(true);
      // Read-only: no network, storage, cookie, navigation or DOM-writing APIs.
      expect(text, f).not.toMatch(/fetch\(|XMLHttpRequest|sendBeacon|WebSocket|document\.cookie|localStorage|sessionStorage|location\s*=|\.click\(|\.submit\(|innerHTML\s*=|\.value\s*=|window\.open|eval\(/);
    }
  });
});

describe("selfTestGuard (the exact wired hook command)", () => {
  it("passes for the real guard with every snippet", () => {
    const cmd = hookCommand(ALL, ["apartmentlist.com", "www.example-site.com"]);
    expect(selfTestGuard(cmd, ALL, "www.apartmentlist.com")).toEqual([]);
  }, 120_000); // ~6 hook spawns per snippet

  it("fails when the hook lets a changed snippet through", () => {
    const fails = selfTestGuard("true", ["al-shortlist.js"], "www.apartmentlist.com");
    expect(fails.some((f) => /changed at/.test(f))).toBe(true);
    expect(fails.some((f) => /file: URL/.test(f))).toBe(true);
  });

  it("fails when the hook is broken (errors are not allows)", () => {
    expect(selfTestGuard("exit 1", ["al-shortlist.js"], "www.apartmentlist.com").length).toBeGreaterThan(0);
  });

  it("writes a settings file whose matcher covers navigation, tabs, batch, JavaScript and computer", () => {
    const s = JSON.parse(settingsJson(["al-shortlist.js"], ["apartmentlist.com"]));
    const m: string = s.hooks.PreToolUse[0].matcher;
    for (const t of ["navigate", "tabs_create_mcp", "browser_batch", "javascript_tool", "computer"]) expect(m.split("|")).toContain(C + t);
  });
});

describe("transcript parsing", () => {
  const text = snippetText("al-shortlist.js");
  const lines = [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t1", name: C + "javascript_tool", input: { action: "javascript_exec", text, tabId: 1 } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: [{ type: "text", text: '{"kind":"shortlist","byState":{}}\n\nTab Context:\n- Executed on tabId: 1' }] }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "t2", name: C + "javascript_tool", input: { action: "javascript_exec", text: "1+1" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "t2", is_error: true, content: "Blocked: only the reviewed read-only snippets may run" }] } },
    { type: "result", result: "done" },
  ].map((l) => JSON.stringify(l));

  it("pairs each javascript_tool call with its result and names the snippet", () => {
    const calls = extractSnippetCalls(lines.join("\n"), ["al-shortlist.js"]);
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ snippet: "al-shortlist.js", ok: true, value: { kind: "shortlist", byState: {} } });
    expect(calls[1]).toMatchObject({ snippet: null, ok: false });
    expect(finalReply(lines.join("\n"))).toBe("done");
  });

  it("reads a JSON string, a quoted JSON string, and JSON followed by tab context", () => {
    expect(parseToolValue('{"a":1}')).toEqual({ a: 1 });
    expect(parseToolValue(JSON.stringify('{"a":1}'))).toEqual({ a: 1 });
    expect(parseToolValue('{"a":1}\n\nTab Context: {x}')).toEqual({ a: 1 });
    expect(parseToolValue("[BLOCKED: Cookie/query string data]")).toBeUndefined();
  });
});

describe("usageLimit", () => {
  it("spots Claude's usage-limit stop in the transcript", () => {
    const hit = JSON.stringify({ type: "result", is_error: true, api_error: "usage_limit_reached", result: "You've hit your session limit · resets 8:20pm" });
    expect(usageLimit(hit)).toMatch(/resets 8:20pm/);
    expect(usageLimit(JSON.stringify({ type: "result", result: "done" }))).toBeNull();
  });
});
