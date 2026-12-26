import type { SearchCriteria } from "@house/contracts";
import { describe, expect, it } from "vitest";
import { criteriaHash } from "./criteriaHash";

const FREMONT: SearchCriteria = {
  center: { lat: 37.5485, lon: -121.9886, label: "Fremont, CA" },
  radiusMiles: 25,
  maxRentCents: 300000,
};

describe("criteriaHash", () => {
  it("is a stable hex string for the same criteria", () => {
    const h = criteriaHash(FREMONT);
    expect(h).toMatch(/^[0-9a-f]{16}$/);
    expect(criteriaHash(structuredClone(FREMONT))).toBe(h);
  });

  it("ignores the label and center differences below 4 decimals", () => {
    const same = {
      ...FREMONT,
      center: { lat: 37.54851, lon: -121.98864, label: "Fremont" },
    };
    expect(criteriaHash(same)).toBe(criteriaHash(FREMONT));
  });

  it("changes with the center, radius, max rent, min beds and min baths", () => {
    const base = criteriaHash(FREMONT);
    const edits: SearchCriteria[] = [
      { ...FREMONT, center: { lat: 37.3382, lon: -121.8863, label: "San Jose, CA" } },
      { ...FREMONT, center: { ...FREMONT.center, lat: 37.5486 } },
      { ...FREMONT, radiusMiles: 15 },
      { ...FREMONT, maxRentCents: 350000 },
      { ...FREMONT, minBeds: 1 },
      { ...FREMONT, minBaths: 1 },
    ];
    const hashes = edits.map(criteriaHash);
    for (const h of hashes) expect(h).not.toBe(base);
    expect(new Set(hashes).size).toBe(hashes.length);
  });

  it("treats a minimum of 0 as no minimum (it filters nothing); beds and baths stay apart", () => {
    expect(criteriaHash({ ...FREMONT, minBeds: 0, minBaths: 0 })).toBe(criteriaHash(FREMONT));
    expect(criteriaHash({ ...FREMONT, minBeds: 1 })).not.toBe(criteriaHash({ ...FREMONT, minBaths: 1 }));
  });
});
