import { describe, expect, it } from "vitest";
import type { SnippetCall } from "./chromeRun";
import { AL_SNIPPETS, assembleBuildings, photoUrl, savedIds, shortlistPrompt } from "./shortlist";

// Synthetic snippet results in the shapes the al-* snippets return (not real shortlist data).
const call = (value: unknown, snippet = "x.js"): SnippetCall => ({ snippet, ok: true, raw: JSON.stringify(value), value });
const shortlist = call({
  kind: "shortlist",
  byState: { strong_interest: ["p1", "p2"], mild_interest: ["p3"], no_interest: ["p9"], "strong_interest:archived": ["p8"] },
});
const facts = (id: string, extra: Record<string, unknown> = {}) =>
  call({
    kind: "facts",
    id,
    name: `Building ${id}`,
    street: "1 Main St",
    city: "San Jose",
    state: "CA",
    zip: "95110",
    website: `https://www.${id}.example/`,
    lat: 37.3,
    lon: -121.9,
    nUnits: 2,
    nPhotos: 3,
    sampleImg: "https://res.cloudinary.com/apartmentlist/image/upload/f_auto,q_auto,t_web-base/aaa.jpg",
    ...extra,
  });

describe("savedIds", () => {
  it("imports Love (strong) and Like (mild) saves, never passes or archived ones", () => {
    const { ids, interest } = savedIds([shortlist]);
    expect(ids).toEqual(["p1", "p2", "p3"]);
    expect(interest.get("p1")).toBe("Love");
    expect(interest.get("p3")).toBe("Like");
  });
});

describe("assembleBuildings", () => {
  it("joins facts, paged photos and paged units by rental id", () => {
    const calls = [
      shortlist,
      facts("p1"),
      call({ kind: "photos", id: "p1", page: 0, total: 3, ids: ["aaa", "bbb"] }),
      call({ kind: "photos", id: "p1", page: 1, total: 3, ids: ["ccc"] }),
      call({ kind: "units", id: "p1", page: 0, total: 2, rows: [["S1", 0, 1, 450, 450, 2100, 2300, 2]] }),
      call({ kind: "units", id: "p1", page: 1, total: 2, rows: [["A1", 1, 1, 600, 650, 0, 0, 0]] }),
    ];
    const [b] = assembleBuildings(calls);
    expect(b).toMatchObject({ alId: "p1", name: "Building p1", address: "1 Main St, San Jose, CA 95110", website: "https://www.p1.example/", interest: "Love", problems: [] });
    expect(b!.photos).toEqual([
      "https://res.cloudinary.com/apartmentlist/image/upload/f_auto,q_auto,t_web-base/aaa.jpg",
      "https://res.cloudinary.com/apartmentlist/image/upload/f_auto,q_auto,t_web-base/bbb.jpg",
      "https://res.cloudinary.com/apartmentlist/image/upload/f_auto,q_auto,t_web-base/ccc.jpg",
    ]);
    expect(b!.units).toEqual([
      { label: "S1", beds: 0, baths: 1, sqftMin: 450, sqftMax: 450, rentMin: 2100, planImages: [], planSource: null },
      { label: "A1", beds: 1, baths: 1, sqftMin: 600, sqftMax: 650, rentMin: null, planImages: [], planSource: null },
    ]);
  });

  it("keeps a building whose page was not read, and flags what is missing", () => {
    const calls = [shortlist, facts("p1", { nUnits: 3 }), call({ kind: "units", id: "p1", page: 0, total: 3, rows: [["A1", null, 1, null, null, null, null, 0]] })];
    const all = assembleBuildings(calls);
    expect(all.map((b) => b.alId)).toEqual(["p1", "p2", "p3"]);
    expect(all[0]!.problems).toEqual(expect.arrayContaining(["photos not read", "units: 1 of 3 read", "a unit type has no bed count"]));
    expect(all[1]).toMatchObject({ alId: "p2", name: "p2", website: null, units: [], problems: ["building page not read"] });
  });

  it("drops a website that is not http(s)", () => {
    const [b] = assembleBuildings([shortlist, facts("p1", { website: "javascript:alert(1)" })]);
    expect(b!.website).toBeNull();
  });
});

describe("photoUrl", () => {
  it("reuses the page's Cloudinary transform, else a plain upload URL", () => {
    expect(photoUrl("zzz", "https://res.cloudinary.com/apartmentlist/image/upload/t_web-base/aaa.jpg", ["aaa"])).toBe("https://res.cloudinary.com/apartmentlist/image/upload/t_web-base/zzz.jpg");
    expect(photoUrl("zzz", null, ["aaa"])).toBe("https://res.cloudinary.com/apartmentlist/image/upload/zzz");
  });
});

describe("shortlistPrompt", () => {
  it("embeds every snippet between markers and forbids clicks", () => {
    const p = shortlistPrompt();
    for (const s of AL_SNIPPETS) expect(p).toContain(`SNIPPET ${s}`);
    expect(p).toMatch(/never click/);
    expect(p).toContain("https://www.apartmentlist.com/shortlist");
  });
});
