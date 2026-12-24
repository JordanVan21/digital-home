import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SEARCH, type RawListing } from "@house/contracts";
import { normalizeRaw } from "@house/listings";
import * as http from "../http.js";
import { DetailError, type SourceGap } from "./types.js";
import {
  craigslistAdapter,
  apiUrl,
  parseApiResults,
  parseDetailPage,
  parseSearchPage,
  parseSiteTotal,
  searchUrl,
} from "./craigslist.js";

vi.mock("../http.js", () => ({ politeFetch: vi.fn() }));

const fixture = (name: string) =>
  readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8");
const searchHtml = fixture("craigslist-search.html");
const detailHtml = fixture("craigslist-detail.html");

describe("searchUrl", () => {
  it("encodes price cap, centre and 25-mile radius (radius= is the canonical param)", () => {
    const u = new URL(searchUrl(DEFAULT_SEARCH));
    expect(u.origin + u.pathname).toBe(
      "https://www.craigslist.org/search/city/fremont-ca",
    );
    expect(u.searchParams.get("cat")).toBe("apa");
    expect(u.searchParams.get("max_price")).toBe("3000");
    expect(u.searchParams.get("lat")).toBe("37.5485");
    expect(u.searchParams.get("lon")).toBe("-121.9886");
    expect(u.searchParams.get("radius")).toBe("25");
    expect(u.searchParams.has("min_price")).toBe(false);
  });

  it("narrows by price band and bed/bath minimums", () => {
    const u = new URL(
      searchUrl(
        { ...DEFAULT_SEARCH, minBeds: 2, minBaths: 1.5 },
        { min: 2000, max: 2100 },
      ),
    );
    expect(u.searchParams.get("min_price")).toBe("2000");
    expect(u.searchParams.get("max_price")).toBe("2100");
    expect(u.searchParams.get("min_bedrooms")).toBe("2");
    expect(u.searchParams.get("min_bathrooms")).toBe("1.5");
  });
});

describe("parseSearchPage", () => {
  const { listings, total } = parseSearchPage(searchHtml);

  it("extracts every static result", () => {
    expect(listings.length).toBeGreaterThanOrEqual(300);
    expect(total).toBeNull(); // the HTML page does not report a total
  });

  it("fills url, title, price, coordinates, beds and city for the first result", () => {
    const first = listings[0]!;
    expect(first.source).toBe("craigslist");
    expect(first.url).toMatch(/^https:\/\/www\.craigslist\.org\/view\//);
    expect(first.title.length).toBeGreaterThan(0);
    expect(first.priceText).toMatch(/^\$/);
    expect(typeof first.lat).toBe("number");
    expect(typeof first.lon).toBe("number");
    expect(first.beds).toBe(2);
    expect(first.address?.city).toBe("Livermore");
    expect(first.sourceListingId).toBe(first.url.split("/").pop());
  });

  it("has unique ids and aligned coordinates for every result", () => {
    expect(new Set(listings.map((l) => l.sourceListingId)).size).toBe(
      listings.length,
    );
    expect(listings.filter((l) => l.lat == null || l.lon == null)).toHaveLength(
      0,
    );
  });

  it("returns nothing for a page without results", () => {
    expect(
      parseSearchPage(
        "<html><body><ol class='cl-static-search-results'></ol></body></html>",
      ),
    ).toEqual({ listings: [], total: null, skipped: 0 });
  });

  it("resolves a relative href against the search origin", () => {
    const html = `<ol><li class="cl-static-search-result" title="T"><a href="/view/d/x/abc123"><div class="title">T</div></a></li></ol>`;
    expect(parseSearchPage(html).listings[0]).toMatchObject({
      url: "https://www.craigslist.org/view/d/x/abc123",
      sourceListingId: "abc123",
    });
  });

  it("counts a result that fails schema validation", () => {
    const ld = JSON.stringify({
      itemListElement: [
        { position: "0", item: { name: "T", numberOfBedrooms: { bad: 1 } } },
      ],
    });
    const html = `<script id="ld_searchpage_results">${ld}</script><ol><li class="cl-static-search-result" title="T"><a href="https://www.craigslist.org/view/d/x/abc"><div class="title">T</div></a></li></ol>`;
    const out = parseSearchPage(html);
    expect(out.listings).toHaveLength(0);
    expect(out.skipped).toBe(1);
  });

  it("keeps JSON-LD baths only when exact: 2+ may be a rounded-up half bath (AGE-26)", () => {
    const ld = JSON.stringify({
      itemListElement: [
        { position: "0", item: { name: "A", numberOfBathroomsTotal: 1 } },
        { position: "1", item: { name: "B", numberOfBathroomsTotal: 2 } },
      ],
    });
    const li = (t: string) =>
      `<li class="cl-static-search-result" title="${t}"><a href="https://www.craigslist.org/view/d/x/${t}"><div class="title">${t}</div></a></li>`;
    const out = parseSearchPage(`<script id="ld_searchpage_results">${ld}</script><ol>${li("A")}${li("B")}</ol>`).listings;
    expect(out[0]).toMatchObject({ baths: 1 });
    expect(out[1]!.baths).toBeNull();
    expect(out[1]!.raw).toMatchObject({ ldBaths: 2 });
  });

  it("keeps a result whose JSON-LD is missing, without coordinates", () => {
    const html = `<ol><li class="cl-static-search-result" title="T"><a href="https://www.craigslist.org/view/d/x/abc123"><div class="title">T</div><div class="details"><div class="price">$1,000</div><div class="location">here</div></div></a></li></ol>`;
    const out = parseSearchPage(html).listings;
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      sourceListingId: "abc123",
      priceText: "$1,000",
      lat: null,
    });
  });
});

describe("parseApiResults", () => {
  const json = JSON.stringify({
    data: {
      totalResultCount: 137,
      items: [
        [
          466479,
          17620,
          1,
          2070,
          "1:28:20~37.7685~-121.9713",
          "0jA0d7",
          [13, "bn2EZ4oF4XjRvqQBpZvqHQ"],
          [4, "3:01212_99lb8eOBOIo_0jA0d7"],
          [10, "$2,070"],
          "Furnished Studio",
          [5, 1, 0],
        ],
        [
          15260118,
          2536350,
          1,
          2099,
          "1:4:3~37.5359~-121.9337",
          "0jA0d7",
          [13, "v6bhbzvdgkAJfoYLBTN2PV"],
          [6, "fremont-modern-studio"],
          [10, "$2,099"],
          "Modern Studio",
          [5, 2, 600],
        ],
        [1, 2, 1, 5, "1:1:1~1~2", [6, "no-id"], "No id"],
      ],
    },
  });

  it("decodes tagged entries into raw listings and skips items without an id", () => {
    const { listings, total } = parseApiResults(json);
    expect(total).toBe(137);
    expect(listings).toHaveLength(2);
    expect(listings[0]).toMatchObject({
      sourceListingId: "bn2EZ4oF4XjRvqQBpZvqHQ",
      url: "https://www.craigslist.org/view/d/post/bn2EZ4oF4XjRvqQBpZvqHQ",
      title: "Furnished Studio",
      priceText: "$2,070",
      beds: 1,
      sqft: null,
      lat: 37.7685,
      lon: -121.9713,
      photos: [
        "https://images.craigslist.org/01212_99lb8eOBOIo_0jA0d7_1200x900.jpg",
      ],
    });
    expect(listings[1]).toMatchObject({
      url: "https://www.craigslist.org/view/d/fremont-modern-studio/v6bhbzvdgkAJfoYLBTN2PV",
      sqft: 600,
    });
  });

  it("counts items it cannot turn into listings", () => {
    const bad = JSON.stringify({
      data: {
        items: [
          [1, 2, 1, 5, "1:1:1~1~2", [13, "ok"], [5, { weird: true }, 1], "T"],
          [1, 2, 1, 5, "1:1:1~1~2", [6, "no-id"], "No id"],
          "not an array",
        ],
      },
    });
    const out = parseApiResults(bad);
    expect(out.listings).toHaveLength(0);
    expect(out.skipped).toBe(3);
  });

  it("is empty for garbage", () => {
    expect(parseApiResults("nope")).toEqual({
      listings: [],
      total: null,
      skipped: 0,
    });
  });

  it("apiUrl carries the same search", () => {
    const u = new URL(apiUrl(DEFAULT_SEARCH, { min: 2000, max: 2100 }));
    expect(u.searchParams.get("search_distance")).toBe("25");
    expect(u.searchParams.get("min_price")).toBe("2000");
    expect(u.searchParams.get("max_price")).toBe("2100");
    expect(u.searchParams.get("searchPath")).toBe("apa");
  });
});

describe("parseSiteTotal", () => {
  it("reads totalResultCount from the JSON search API", () => {
    expect(
      parseSiteTotal(JSON.stringify({ data: { totalResultCount: 4592 } })),
    ).toBe(4592);
  });
  it("is null for anything unexpected", () => {
    expect(parseSiteTotal("<html>")).toBeNull();
    expect(parseSiteTotal("{}")).toBeNull();
  });
});

describe("parseDetailPage", () => {
  const base: RawListing = {
    source: "craigslist",
    sourceListingId: "cpRKUsqZUiJhxTkkSzm917",
    url: "https://www.craigslist.org/view/d/pleasanton-swimming-pool-fitness-center/cpRKUsqZUiJhxTkkSzm917",
    title: "Swimming Pool",
    priceText: "$2,255",
    photos: [],
  };

  it("collects full-size photos, sqft, street, postal and posted time", () => {
    const out = parseDetailPage(detailHtml, base);
    expect(out.photos.length).toBeGreaterThanOrEqual(1);
    expect(out.photos.every((p) => p.includes("_1200x900.jpg"))).toBe(true);
    expect(out.sqft).toBe(583);
    expect(out.address?.street).toBe("5000 Owens Dr");
    expect(out.address?.postal).toBe("94588");
    expect(out.postedAt).toBe("2026-12-02T20:10:17.000Z");
    expect(out.lat).toBeCloseTo(37.692534, 5);
    expect(out.title).toBe("Swimming Pool");
  });

  // AGE-50: the ad's body, as plain text for vibe search.
  it("returns the #postingbody text without the QR line, whitespace collapsed, capped", () => {
    const d = parseDetailPage(detailHtml, base).description!;
    expect(d.startsWith("5000 Owens Dr, Pleasanton, CA 94588 Meet Hacienda Commons, your fresh, new address")).toBe(true);
    expect(d).toContain("Amenities Include: Energy Efficient Appliances High-Speed Internet Access Walk In Closets");
    expect(d).toContain("1 & 2 bedroom apartment home");
    expect(d.endsWith("for the most up-to-date information!")).toBe(true);
    expect(d).not.toMatch(/QR Code Link/);
    expect(d).not.toMatch(/show contact info/);
    expect(d).not.toMatch(/\s{2}|\n/);
    const long = detailHtml.replaceAll("Meet Hacienda Commons", "word ".repeat(1200));
    expect([...parseDetailPage(long, base).description!]).toHaveLength(4000);
  });

  it("returns the base unchanged for an empty page", () => {
    expect(parseDetailPage("<html></html>", base)).toEqual(base);
  });

  // AGE-26: JSON-LD rounds half baths up ("2BR / 1.5Ba" has numberOfBathroomsTotal 2)
  // and leaves numberOfBedrooms out for a studio ("0BR / 1Ba"). The "NBR / NBa" line is exact.
  it("reads half baths from the BR/Ba line, over a rounded JSON-LD or search-page value", () => {
    const html = fixture("craigslist-detail-half-bath.html");
    expect(parseDetailPage(html, base)).toMatchObject({ beds: 2, baths: 1.5 });
    expect(parseDetailPage(html, { ...base, beds: 2, baths: 2 })).toMatchObject({ beds: 2, baths: 1.5 });
  });

  it("records which counts the page itself states exactly (raw.exactCounts)", () => {
    const html = fixture("craigslist-detail-half-bath.html");
    expect(parseDetailPage(html, base).raw).toMatchObject({ exactCounts: { beds: 2, baths: 1.5 } });
    // Without the "NBR / NBa" line, JSON-LD beds are exact but its baths 2 may be rounded,
    // and the search page's value kept on the listing is not the page's word.
    const noLine = html.replace("2BR / 1.5Ba", "");
    const out = parseDetailPage(noLine, { ...base, baths: 2 });
    expect(out.baths).toBe(2);
    expect(out.raw).toMatchObject({ exactCounts: { beds: 2 } });
    expect((out.raw as { exactCounts: object }).exactCounts).not.toHaveProperty("baths");
  });

  // AGE-27: the page's housing-type attribute says whether the ad is a home at all.
  it("records the housing type attribute (raw.housingType)", () => {
    expect(parseDetailPage(fixture("craigslist-detail.html"), base).raw).toMatchObject({ housingType: "apartment" });
    expect(parseDetailPage(fixture("craigslist-detail-half-bath.html"), base).raw).toMatchObject({ housingType: "condo" });
    const land = fixture("craigslist-detail.html").replace(">apartment</a>", ">land</a>");
    expect(parseDetailPage(land, base).raw).toMatchObject({ housingType: "land" });
    // No attribute, no key; the search-page raw survives either way.
    const none = fixture("craigslist-detail.html").replace(/housing_type=1/g, "x=1");
    expect(parseDetailPage(none, { ...base, raw: { location: "San Jose" } }).raw).not.toHaveProperty("housingType");
  });

  it("reads a studio (0BR) as 0 bedrooms", () => {
    const out = parseDetailPage(fixture("craigslist-detail-studio.html"), base);
    expect(out).toMatchObject({ beds: 0, baths: 1, sqft: 540 });
  });

  // AGE-38: The Claridge #212, an SRO: "0BR / sharedBa". A shared bath is no bath count.
  it("reads '0BR / sharedBa' as a studio with baths unknown", () => {
    const out = parseDetailPage(fixture("craigslist-detail-shared-bath.html"), base);
    expect(out.beds).toBe(0);
    expect(out.baths ?? null).toBeNull();
    expect(out.raw).toMatchObject({ exactCounts: { beds: 0 }, housingType: "apartment" });
    expect((out.raw as { exactCounts: object }).exactCounts).not.toHaveProperty("baths");
    // A search-page bath count is not overwritten by "shared" either.
    expect(parseDetailPage(fixture("craigslist-detail-shared-bath.html"), { ...base, baths: 1 }).baths).toBe(1);
    const p = normalizeRaw(out);
    expect(p).toMatchObject({ beds: 0, baths: null });
    expect(p.flags).toContain("baths_unknown");
    expect(p.flags).not.toContain("beds_unknown");
  });

  it("takes the city and region from the page when the listing has none", () => {
    const html = fixture("craigslist-detail-city.html");
    expect(parseDetailPage(html, base).address).toMatchObject({
      street: "755 E. Capitol Ave.",
      city: "San Jose",
      region: "CA",
      postal: "95131",
    });
    const named = { ...base, address: { city: "Milpitas" } };
    expect(parseDetailPage(html, named).address?.city).toBe("Milpitas");
  });
});

describe("craigslistAdapter", () => {
  const cell = (id: string, price: string) =>
    `<li class="cl-static-search-result" title="${id}"><a href="https://www.craigslist.org/view/d/s/${id}"><div class="title">${id}</div><div class="details"><div class="price">${price}</div></div></a></li>`;
  const page = (ids: string[]) =>
    `<ol>${ids.map((i) => cell(i, "$1")).join("")}</ol>`;

  beforeEach(() => {
    vi.mocked(http.politeFetch).mockReset();
  });

  const collect = async () => {
    const out: RawListing[] = [];
    for await (const l of craigslistAdapter.search(DEFAULT_SEARCH)) out.push(l);
    return out;
  };

  const apiPage = (ids: string[]) =>
    JSON.stringify({
      data: {
        totalResultCount: ids.length,
        items: ids.map((id) => [
          1,
          2,
          1,
          5,
          "1:1:1~37.5~-121.9",
          "x",
          [13, id],
          [10, "$1"],
          id,
        ]),
      },
    });
  const route =
    (
      html: (p: URLSearchParams) => string[],
      api: (p: URLSearchParams) => string[],
    ) =>
    async (url: string) => {
      const u = new URL(url);
      const isApi = u.host.startsWith("sapi.");
      const ids = (isApi ? api : html)(u.searchParams);
      return { status: 200, text: isApi ? apiPage(ids) : page(ids), url };
    };
  const calls = (host: string) =>
    vi
      .mocked(http.politeFetch)
      .mock.calls.map(([u]) => new URL(u))
      .filter((u) => u.host.startsWith(host));

  it("takes one page request (plus one API gap-fill) when the first page is not full", async () => {
    vi.mocked(http.politeFetch).mockImplementation(
      route(
        () => ["a", "b"],
        () => ["a", "b"],
      ),
    );
    expect((await collect()).map((l) => l.sourceListingId)).toEqual(["a", "b"]);
    expect(calls("www")).toHaveLength(1);
    expect(calls("sapi")).toHaveLength(1);
  });

  it("adds postings only the API knows about", async () => {
    vi.mocked(http.politeFetch).mockImplementation(
      route(
        () => ["a", "b"],
        () => ["a", "b", "hidden"],
      ),
    );
    const out = await collect();
    expect(out.map((l) => l.sourceListingId)).toEqual(["a", "b", "hidden"]);
  });

  it("reports supplement_failed when the API host is exhausted, still yielding HTML listings", async () => {
    vi.mocked(http.politeFetch).mockImplementation(async (url) =>
      url.includes("sapi.")
        ? { status: 429, text: "", url }
        : { status: 200, text: page(["a", "b"]), url },
    );
    const gaps: SourceGap[] = [];
    const out: RawListing[] = [];
    for await (const l of craigslistAdapter.search(DEFAULT_SEARCH, (g) =>
      gaps.push(g),
    ))
      out.push(l);
    expect(out.map((l) => l.sourceListingId)).toEqual(["a", "b"]);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toMatchObject({ kind: "supplement_failed", count: 1 });
    expect(gaps[0]!.detail).toContain("429");
  });

  it("reports parse_failure for a schema-failing API item", async () => {
    const badApi = JSON.stringify({
      data: { items: [[1, 2, 1, 5, "1:1:1~1~2", [13, "z"], [5, {}, 1], "T"]] },
    });
    vi.mocked(http.politeFetch).mockImplementation(async (url) =>
      url.includes("sapi.")
        ? { status: 200, text: badApi, url }
        : { status: 200, text: page(["a"]), url },
    );
    const gaps: SourceGap[] = [];
    for await (const _ of craigslistAdapter.search(DEFAULT_SEARCH, (g) =>
      gaps.push(g),
    ))
      void _;
    expect(gaps).toEqual([
      { kind: "parse_failure", detail: expect.any(String), count: 1 },
    ]);
  });

  it("a throwing onGap for API parse failures propagates, never relabelled supplement_failed (review minor 9)", async () => {
    const badApi = JSON.stringify({
      data: { items: [[1, 2, 1, 5, "1:1:1~1~2", [13, "z"], [5, {}, 1], "T"]] },
    });
    vi.mocked(http.politeFetch).mockImplementation(async (url) =>
      url.includes("sapi.")
        ? { status: 200, text: badApi, url }
        : { status: 200, text: page(["a"]), url },
    );
    const kinds: string[] = [];
    const run = async () => {
      for await (const _ of craigslistAdapter.search(DEFAULT_SEARCH, (g) => {
        kinds.push(g.kind);
        if (g.kind === "parse_failure") throw new Error("callback broke");
      }))
        void _;
    };
    await expect(run()).rejects.toThrow("callback broke");
    expect(kinds).toEqual(["parse_failure"]);
  });

  it("reports band_saturated for a full single-price band", async () => {
    const full = Array.from({ length: 300 }, (_, i) => `id${i}`);
    vi.mocked(http.politeFetch).mockImplementation(
      route(
        () => full,
        () => full,
      ),
    );
    const gaps: SourceGap[] = [];
    const out: RawListing[] = [];
    for await (const l of craigslistAdapter.search(
      { ...DEFAULT_SEARCH, maxRentCents: 50 },
      (g) => gaps.push(g),
    ))
      out.push(l);
    expect(out).toHaveLength(300);
    expect(gaps).toEqual([
      { kind: "band_saturated", detail: expect.any(String), count: 300 },
    ]);
  });

  it("rejects when an HTML page fails mid-search", async () => {
    const full = Array.from({ length: 300 }, (_, i) => `id${i}`);
    let htmlCalls = 0;
    vi.mocked(http.politeFetch).mockImplementation(async (url) => {
      if (url.includes("sapi."))
        return { status: 200, text: apiPage(full), url };
      htmlCalls++;
      return htmlCalls === 1
        ? { status: 200, text: page(full), url }
        : { status: 503, text: "", url };
    });
    const got: string[] = [];
    await expect(
      (async () => {
        for await (const l of craigslistAdapter.search(DEFAULT_SEARCH))
          got.push(l.sourceListingId);
      })(),
    ).rejects.toThrow(/503/);
    expect(got).toHaveLength(300);
  });

  it("keeps going when the API gap-fill fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(http.politeFetch).mockImplementation(async (url) => {
      if (url.includes("sapi.")) throw new Error("blocked");
      return { status: 200, text: page(["a"]), url };
    });
    expect((await collect()).map((l) => l.sourceListingId)).toEqual(["a"]);
  });

  it("splits a full page by price band and de-duplicates across bands", async () => {
    const full = Array.from({ length: 300 }, (_, i) => `id${i}`);
    const ids = (p: URLSearchParams) =>
      !p.has("min_price") && p.get("max_price") === "3000"
        ? full
        : ["id0", `new${p.get("max_price")}`];
    vi.mocked(http.politeFetch).mockImplementation(route(ids, ids));
    const out = await collect();
    expect(new Set(out.map((l) => l.sourceListingId)).size).toBe(out.length);
    expect(out.length).toBe(302);
    const bands = calls("www").map((u) => [
      u.searchParams.get("min_price"),
      u.searchParams.get("max_price"),
    ]);
    expect(bands).toEqual([
      [null, "3000"],
      [null, "1500"],
      ["1501", "3000"],
    ]);
  });

  it("throws on a non-200 so a blocked run is never mistaken for an empty one", async () => {
    vi.mocked(http.politeFetch).mockResolvedValue({
      status: 403,
      text: "",
      url: "",
    });
    await expect(collect()).rejects.toThrow(/403/);
  });

  const detailBase: RawListing = {
    source: "craigslist",
    sourceListingId: "x",
    url: "https://www.craigslist.org/view/d/x/x",
    title: "t",
    photos: [],
  };

  it("detail() rejects with a DetailError when the fetch fails, so the run counts it", async () => {
    vi.mocked(http.politeFetch).mockRejectedValue(new Error("down"));
    const err = await craigslistAdapter.detail!(detailBase).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DetailError);
    expect(err).toMatchObject({ status: null, gone: false });
  });

  it("detail() rejects on a non-200; 404 and 410 mean the post is gone", async () => {
    for (const [status, gone] of [
      [404, true],
      [410, true],
      [403, false],
      [503, false],
    ] as const) {
      vi.mocked(http.politeFetch).mockResolvedValue({ status, text: "", url: "" });
      const err = await craigslistAdapter.detail!(detailBase).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(DetailError);
      expect(err).toMatchObject({ status, gone });
    }
  });

  it("detail() merges the parsed post page", async () => {
    vi.mocked(http.politeFetch).mockResolvedValue({
      status: 200,
      text: detailHtml,
      url: "",
    });
    const base: RawListing = {
      source: "craigslist",
      sourceListingId: "x",
      url: "https://www.craigslist.org/view/d/x/x",
      title: "t",
      photos: [],
    };
    expect(
      (await craigslistAdapter.detail!(base)).photos.length,
    ).toBeGreaterThan(0);
  });
});
