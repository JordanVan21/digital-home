import { mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PlanIR } from "@house/contracts";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { formatCompare, renderOverlay, resolveSqft, runComparison, scorePlan, summarise, type TruthPlan } from "./compare";
import type { ModelRun } from "./models";

const truth: TruthPlan = {
  id: "t1",
  file: "plans/p1/abcd.png",
  building: "B",
  label: "Studio",
  style: "2d",
  beds: 0,
  rooms: ["living", "kitchen", "bathroom"],
  adjacency: [
    ["living", "kitchen"],
    ["living", "bathroom"],
  ],
  doors: 2,
};

// 300 x 200 px: living 200x200 on the left, kitchen and bathroom stacked on the right.
const plan = (over: Partial<PlanIR> = {}): PlanIR => ({
  units: "plan_px",
  rooms: [
    { id: "l", type: "living", polygon: [[0, 0], [200, 0], [200, 200], [0, 200]] },
    { id: "k", type: "kitchen", polygon: [[200, 0], [300, 0], [300, 100], [200, 100]] },
    { id: "b", type: "bathroom", polygon: [[200, 100], [300, 100], [300, 200], [200, 200]] },
  ],
  openings: [
    { kind: "door", roomIds: ["l"], at: [100, 200], width_px: 30 },
    { kind: "door", roomIds: ["l", "b"], at: [200, 150], width_px: 25 },
    { kind: "window", roomIds: ["l"], at: [0, 100], width_px: 40 },
  ],
  edges: [
    { roomIds: ["l", "k"], kind: "open" },
    { roomIds: ["k", "b"], kind: "wall" },
  ],
  fixtures: [],
  confidence: 0.8,
  notes: [],
  ...over,
});

describe("scorePlan", () => {
  it("scores a good reading: counts, types, adjacency, area, doors and the bar", () => {
    const s = scorePlan(truth, 400, plan(), "t1");
    expect(s).toMatchObject({
      ok: true,
      rooms: 3,
      truthRooms: 3,
      roomDelta: 0,
      roomsExact: true,
      typeRecall: 1,
      adjacencyFound: 2,
      adjacencyTotal: 2,
      doors: 2,
      doorsWithin1: true,
      areaWithin15: true,
      areaBasis: "sqft",
      pass: true,
    });
    expect(s.areaSqft).toBeCloseTo(400, 0);
  });

  it("fails the area check when printed dimensions disagree with the listing by more than 15%", () => {
    const p = plan();
    // Living 200 px labelled 20 ft: 0.1 ft/px, so the plan is 30 x 20 ft = 600 sq ft (minus walls), listed 400.
    p.rooms[0] = { ...p.rooms[0], dims: { w_ft: 20, h_ft: 20 } };
    const s = scorePlan(truth, 400, p, "t1");
    expect(s.ok).toBe(true);
    expect(s.areaBasis).toBe("dimension_labels");
    expect(s.areaWithin15).toBe(false);
    expect(s.pass).toBe(false);
  });

  it("counts type recall as a multiset match and allows a room count off by one", () => {
    const t: TruthPlan = { ...truth, rooms: ["living", "kitchen", "bathroom", "closet"] };
    const s = scorePlan(t, 400, plan(), "t1");
    expect(s.typeRecall).toBeCloseTo(3 / 4);
    expect(s.roomDelta).toBe(-1);
    expect(s.roomsExact).toBe(false);
    expect(s.pass).toBe(true);
  });

  it("does not credit an adjacency that reconstruct inferred, and a failed build never passes", () => {
    const noDoor = plan({ openings: [{ kind: "door", roomIds: ["l"], at: [100, 200], width_px: 30 }] });
    const s = scorePlan(truth, 400, noDoor, "t1");
    expect(s.ok).toBe(true);
    expect(s.adjacencyFound).toBe(1); // living-kitchen (open); the bathroom door was inferred
    const overlapping = plan({
      rooms: [
        { id: "l", type: "living", polygon: [[0, 0], [200, 0], [150, 200]] },
        { id: "k", type: "kitchen", polygon: [[100, 0], [300, 0], [250, 200]] },
        { id: "b", type: "bathroom", polygon: [[200, 100], [300, 100], [300, 200], [200, 200]] },
      ],
    });
    const f = scorePlan(truth, 400, overlapping, "t1");
    expect(f.ok).toBe(false);
    expect(f.reason).toBeTruthy();
    expect(f.pass).toBe(false);
    expect(f.adjacencyFound).toBe(0);
  });

  it("scores a missing reading as a fail", () => {
    const s = scorePlan(truth, 400, null, "t1");
    expect(s).toMatchObject({ ok: false, rooms: 0, pass: false, typeRecall: 0 });
  });

  it("scores a kitchen traced inside the living room with and without the nested carve", () => {
    const nested = plan({
      rooms: [
        { id: "l", type: "living", polygon: [[0, 0], [300, 0], [300, 100], [0, 100]] },
        { id: "k", type: "kitchen", polygon: [[200, 0], [300, 0], [300, 100], [200, 100]] },
        { id: "b", type: "bathroom", polygon: [[0, 100], [300, 100], [300, 200], [0, 200]] },
      ],
      openings: [
        { kind: "door", roomIds: ["l"], at: [100, 0], width_px: 30 },
        { kind: "door", roomIds: ["l", "b"], at: [100, 100], width_px: 25 },
      ],
      edges: undefined,
    });
    const before = scorePlan(truth, 400, nested, "t1", { carveNested: false });
    expect(before).toMatchObject({ ok: false, pass: false });
    expect(before.reason).toMatch(/inside/);
    const after = scorePlan(truth, 400, nested, "t1");
    expect(after).toMatchObject({ ok: true, pass: true, adjacencyFound: 2 });
  });
});

describe("formatCompare", () => {
  it("adds a 'repair: nested carve' column and before/after totals", () => {
    const sqft = { sqft: 400, beds: 0, baths: 1, units: ["Studio"], how: "sqft+label", siteSqft: null, flags: [] };
    const good = scorePlan(truth, 400, plan(), "t1");
    const bad = { ...good, ok: false, reason: "Kitchen lies entirely inside Living.", pass: false };
    const md = formatCompare(
      [{ truth, sqft, model: "claude", run: null, failure: null, score: bad, repaired: good, overlay: "x.png" }],
      { promptVersion: "s1", stopped: {} },
    );
    expect(md).toMatch(/\| model \| overall \| 2D \| isometric \| after nested carve \|/);
    expect(md).toMatch(/\| claude \| 0\/1 \| 0\/1 \| 0\/0 \| 1\/1 \|/);
    expect(md).toMatch(/\| pass \| repair: nested carve \|/);
    expect(md).toMatch(/\| no \| ok, 3\/3 rooms, adjacency 2\/2, pass \|/);
  });
});

describe("resolveSqft", () => {
  const coverage = {
    rows: [
      {
        alId: "p1",
        images: [{ hash: "abcd1234", usedBy: ["A1"] }],
        matches: [
          { unit: { label: "A1 Renovated", beds: 1, baths: 1, sqftMin: 658, sqftMax: 658 }, plan: { name: "A1", sqft: 658 }, how: "sqft+partial label" },
          { unit: { label: "A1", beds: 1, baths: 1, sqftMin: 610, sqftMax: 658 }, plan: { name: "A1", sqft: 658 }, how: "sqft+label" },
          { unit: { label: "Other", beds: 1, baths: 1, sqftMin: 900, sqftMax: 900 }, plan: { name: "B", sqft: 900 }, how: "sqft+label" },
          { unit: { label: "No sqft", beds: 1, baths: 1, sqftMin: null, sqftMax: null }, plan: { name: "A1", sqft: 658 }, how: "closest sqft of 6" },
        ],
      },
    ],
  };

  it("uses the best-matched unit's sqft midpoint for the image's plan", () => {
    expect(resolveSqft(coverage, "plans/p1/abcd.png")).toMatchObject({ sqft: 634, units: ["A1"], baths: 1, siteSqft: 658 });
  });

  it("flags several candidate units and a wide range", () => {
    const c = {
      rows: [
        {
          alId: "p2",
          images: [{ hash: "ffff", usedBy: ["X"] }],
          matches: [
            { unit: { label: "U1", beds: 1, baths: 1, sqftMin: 500, sqftMax: 500 }, plan: { name: "X", sqft: null }, how: "closest sqft of 3" },
            { unit: { label: "U2", beds: 1, baths: 1, sqftMin: 300, sqftMax: 900 }, plan: { name: "X", sqft: null }, how: "closest sqft of 3" },
            { unit: { label: "U3", beds: 1, baths: 1, sqftMin: 800, sqftMax: 800 }, plan: { name: "X", sqft: null }, how: "closest sqft of 3" },
          ],
        },
      ],
    };
    const r = resolveSqft(c, "plans/p2/ffff.webp");
    expect(r.sqft).toBe(600);
    expect(r.flags.join(" ")).toMatch(/3 candidate units/);
  });

  it("throws when the image is not in the coverage", () => {
    expect(() => resolveSqft(coverage, "plans/p1/zzzz.png")).toThrow(/not in coverage/);
  });
});

const okRun = (p: PlanIR): ModelRun => ({ ok: true, plan: p, attempts: [{ usage: { model: "m", costUsd: 0.1, turns: 2, tokens: 100, durationMs: 1 }, error: null }] });
const limitRun: ModelRun = { ok: false, stop: "usage_limit", why: "hit your session limit", attempts: [{ usage: { model: null, costUsd: null, turns: null, tokens: null, durationMs: 1 }, error: "limit" }] };

describe("runComparison", () => {
  it("resumes after limit: a usage limit stops that model cleanly and a rerun skips finished pairs", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "compare-cache-"));
    const items = ["a", "b", "c"].map((id) => ({ id, images: ["/img.png"], prompt: "P" }));
    const calls: string[] = [];
    const first = await runComparison(
      items,
      {
        claude: async () => {
          calls.push(`claude:${calls.filter((c) => c.startsWith("claude")).length}`);
          return calls.filter((c) => c.startsWith("claude")).length === 2 ? limitRun : okRun(plan());
        },
        codex: async () => {
          calls.push("codex");
          return okRun(plan());
        },
      },
      { cacheDir, promptVersion: "s1" },
    );
    expect(first.stopped.claude).toMatch(/limit/);
    expect(first.stopped.codex).toBeNull();
    expect(first.results.claude.a?.ok).toBe(true);
    expect(first.results.claude.b).toBeNull();
    expect(first.results.claude.c).toBeNull();
    expect(calls.filter((c) => c.startsWith("claude"))).toHaveLength(2); // c never tried after the limit
    expect(calls.filter((c) => c === "codex")).toHaveLength(3);
    expect(readdirSync(cacheDir).sort()).toEqual(["a.claude.s1.json", "a.codex.s1.json", "b.codex.s1.json", "c.codex.s1.json"]);

    const again: string[] = [];
    const second = await runComparison(
      items,
      {
        claude: async () => {
          again.push("claude");
          return okRun(plan());
        },
        codex: async () => {
          again.push("codex");
          return okRun(plan());
        },
      },
      { cacheDir, promptVersion: "s1" },
    );
    expect(again).toEqual(["claude", "claude"]);
    expect(second.stopped.claude).toBeNull();
    expect(Object.values(second.results.claude).every((r) => r?.ok)).toBe(true);
    expect(second.cached).toEqual({ claude: 1, codex: 3 });
  });

  it("caches an invalid reply as a finished result, and a new prompt version starts afresh", async () => {
    const cacheDir = mkdtempSync(join(tmpdir(), "compare-cache-"));
    const items = [{ id: "a", images: ["/img.png"], prompt: "P" }];
    const invalid: ModelRun = { ok: false, stop: "invalid", why: "bad", attempts: [] };
    let n = 0;
    const runner = async () => {
      n++;
      return invalid;
    };
    await runComparison(items, { claude: runner }, { cacheDir, promptVersion: "s1" });
    await runComparison(items, { claude: runner }, { cacheDir, promptVersion: "s1" });
    expect(n).toBe(1);
    await runComparison(items, { claude: runner }, { cacheDir, promptVersion: "s2" });
    expect(n).toBe(2);
  });
});

describe("summarise", () => {
  it("totals passes overall and by style", () => {
    const s = scorePlan(truth, 400, plan(), "t1");
    const f = scorePlan(truth, 400, null, "t1");
    const t = summarise([
      { style: "2d", score: s },
      { style: "isometric", score: f },
      { style: "isometric", score: s },
    ]);
    expect(t).toEqual({ overall: { passes: 2, of: 3 }, "2d": { passes: 1, of: 1 }, isometric: { passes: 1, of: 2 } });
  });
});

describe("renderOverlay", () => {
  it("writes a PNG with the image beside the plan drawn over it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "overlay-"));
    const img = join(dir, "in.png");
    writeFileSync(img, await sharp({ create: { width: 320, height: 220, channels: 3, background: "#fff" } }).png().toBuffer());
    const out = join(dir, "out.png");
    await renderOverlay(img, plan(), out, "Claude: pass");
    const meta = await sharp(out).metadata();
    expect(meta.format).toBe("png");
    expect(meta.width).toBe(640);
  });
});
