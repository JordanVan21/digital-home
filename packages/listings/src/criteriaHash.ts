import type { SearchCriteria } from "@house/contracts";

const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK_64 = (1n << 64n) - 1n;

/**
 * A short key for the criteria a run scraped with (AGE-60): center (4 decimals, ~11 m),
 * radius, max rent and min beds/baths; never the label. A run is only compared with
 * earlier runs of the same key, so editing the search starts a new baseline. A minimum
 * of 0 filters nothing, so it keys the same as no minimum. 64-bit FNV-1a, as hex.
 */
export function criteriaHash(c: SearchCriteria): string {
  const min = (n: number | undefined) => (n ? String(n) : "");
  const key = [
    "v1",
    c.center.lat.toFixed(4),
    c.center.lon.toFixed(4),
    String(c.radiusMiles),
    String(c.maxRentCents),
    min(c.minBeds),
    min(c.minBaths),
  ].join("|");
  let h = FNV_OFFSET;
  for (const byte of new TextEncoder().encode(key)) {
    h ^= BigInt(byte);
    h = (h * FNV_PRIME) & MASK_64;
  }
  return h.toString(16).padStart(16, "0");
}
