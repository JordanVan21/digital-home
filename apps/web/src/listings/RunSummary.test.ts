import { describe, expect, it } from "vitest";
import { describeRun, headerStatus, neverRan } from "./RunSummary";
import { makeRun } from "./testCards";

// 10:00 Pacific on Tue Dec 22, 2026.
const now = new Date("2026-12-22T18:00:00Z");
// 07:00 Pacific the same day (before the 8 AM check).
const early = new Date("2026-12-22T15:00:00Z");

describe("describeRun", () => {
  it("ok: new count, counts line and problems", () => {
    const d = describeRun(makeRun(), now);
    expect(d.line).toBe("Ran this morning: 42 new");
    expect(d.tone).toBe("neutral");
    expect(d.countLine).toBe(
      "4,612 ads checked · 37 updated · 9 matched to apartments already here · 120 didn't fit your search",
    );
    expect(d.problems).toEqual(["12 ads couldn't be read"]);
    expect(d.stale).toBeNull();
  });
  it("ok with nothing new, yesterday and older days", () => {
    const counts = { ...makeRun().counts!, new: 0, parseFailures: 1 };
    expect(describeRun(makeRun({ counts }), now).line).toBe("Ran this morning: nothing new");
    expect(describeRun(makeRun({ counts }), now).problems).toEqual(["1 ad couldn't be read"]);
    expect(describeRun(makeRun({ runDate: "2026-12-21" }), early).line).toBe(
      "Ran yesterday: 42 new",
    );
    expect(describeRun(makeRun({ runDate: "2026-12-19" }), early).line).toBe(
      "Ran on Sat, Dec 19: 42 new",
    );
  });
  it("a run that started in the evening says today, not this morning", () => {
    expect(
      describeRun(makeRun({ startedAt: "2026-12-23T03:00:00Z" }), new Date("2026-12-23T05:00:00Z"))
        .line,
    ).toBe("Ran today: 42 new");
  });
  it("skipped: the reason in lower case without a trailing period", () => {
    const d = describeRun(
      makeRun({ status: "skipped", counts: null, error: "Blocked by captcha." }),
      now,
    );
    expect(d.line).toBe("Skipped this morning: blocked by captcha");
    expect(d.tone).toBe("caution");
    expect(describeRun(makeRun({ status: "skipped", counts: null }), now).line).toBe(
      "Skipped this morning: no reason given",
    );
  });
  it("failed: plain reasons, raw text kept for Details", () => {
    const d = describeRun(
      makeRun({ status: "failed", error: "suspiciously few results: 3 < 400" }),
      now,
    );
    expect(d.line).toBe(
      "Didn't finish this morning: it found far fewer ads than usual. Your apartments weren't changed.",
    );
    expect(d.details).toBe("suspiciously few results: 3 < 400");
    expect(describeRun(makeRun({ status: "failed", error: "deadline exceeded" }), now).line).toContain(
      "it took too long and was stopped",
    );
    expect(describeRun(makeRun({ status: "failed", error: "TypeError: x" }), now).line).toContain(
      "something went wrong",
    );
  });
  it("not run today: after 9 AM a missing run is called out", () => {
    const run = makeRun({ runDate: "2026-12-21" });
    expect(describeRun(run, now).stale).toBe(
      "Hasn't run today. The Mac may have been asleep or off.",
    );
    expect(describeRun(run, early).stale).toBeNull();
  });
  it("running", () => {
    expect(describeRun(makeRun({ status: "running" }), now).line).toBe("Checking now…");
  });
});

describe("headerStatus", () => {
  it("picks the worst status", () => {
    expect(headerStatus([makeRun()], now).text).toBe("Updated this morning");
    expect(headerStatus([makeRun(), makeRun({ source: "zillow", status: "skipped" })], now).text).toBe(
      "Partly updated this morning",
    );
    expect(headerStatus([makeRun({ runDate: "2026-12-21" })], now)).toEqual({
      tone: "caution",
      text: "Not updated today",
    });
    expect(headerStatus([makeRun({ status: "failed" })], now).text).toBe("Last check had a problem");
    expect(headerStatus([makeRun({ status: "running" })], now).text).toBe("Checking now…");
    expect(headerStatus([], now)).toEqual({ tone: "none", text: "Not run yet" });
    expect(headerStatus(null, now, true)).toEqual({ tone: "none", text: "Status unavailable" });
  });
  it("first check copy", () => {
    expect(neverRan(now)).toBe("Hasn't run yet. First check: tomorrow at 8 AM.");
    expect(neverRan(early)).toBe("Hasn't run yet. First check: today at 8 AM.");
  });
});
