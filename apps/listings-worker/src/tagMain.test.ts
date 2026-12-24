import { describe, expect, it } from "vitest";
import { CODEX_DISABLED_FEATURES, CODEX_TAG_MODEL, codexExecArgs } from "./tagMain";

describe("codexExecArgs", () => {
  const args = codexExecArgs({ dir: "/t/batch", out: "/t/last.txt", prompt: "PROMPT", images: ["/t/batch/1.jpg", "/t/batch/2.jpg"] });
  const pair = (flag: string, value: string) =>
    args.some((a, i) => a === flag && args[i + 1] === value);

  it("is the sandboxed read-only exec, prompt before -i and the images last", () => {
    expect(args.slice(0, 2)).toEqual(["exec", "--skip-git-repo-check"]);
    expect(pair("-s", "read-only")).toBe(true);
    expect(pair("-C", "/t/batch")).toBe(true);
    expect(pair("-c", "tools.web_search=false")).toBe(true);
    expect(pair("--output-last-message", "/t/last.txt")).toBe(true);
    expect(args.slice(-4)).toEqual(["PROMPT", "-i", "/t/batch/1.jpg", "/t/batch/2.jpg"]);
  });

  it("pins the model, low effort and no notify hook, and ignores the user's config (MCP servers, plugins)", () => {
    expect(CODEX_TAG_MODEL).toBe("gpt-6.2-sol");
    expect(pair("-m", "gpt-6.2-sol")).toBe(true);
    expect(pair("-c", 'model_reasoning_effort="low"')).toBe(true);
    expect(pair("-c", "notify=[]")).toBe(true);
    expect(args).toContain("--ignore-user-config");
  });

  it("disables every tool that could run a command or read a file", () => {
    for (const f of ["shell_tool", "unified_exec", "code_mode_host", "plugins", "apps", "computer_use", "browser_use"]) {
      expect(CODEX_DISABLED_FEATURES).toContain(f);
      expect(pair("--disable", f)).toBe(true);
    }
  });
});
