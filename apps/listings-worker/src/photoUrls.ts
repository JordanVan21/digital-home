import type { ListingSource, RawListing } from "@house/contracts";

/**
 * The image hosts a Chrome-scraped card's photo may come from (AGE-44). The URLs were
 * read off untrusted pages by a model, and the worker fetches them to hash them, so
 * anything else (other hosts, http:, credentials, ports, internal addresses) is never
 * fetched, stored as a photo or shown.
 */
const PHOTO_HOSTS: Partial<Record<ListingSource, RegExp>> = {
  zillow: /^photos\.zillowstatic\.com$/,
  apartments_com: /^images\d*\.apartments\.com$/,
};

export function photoUrlAllowed(source: ListingSource, url: string): boolean {
  const host = PHOTO_HOSTS[source];
  if (!host) return true;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  return u.protocol === "https:" && !u.username && !u.password && !u.port && host.test(u.hostname);
}

/**
 * Keep only allowed photo URLs. Refused ones are not dropped silently: they stay in the
 * posting's `raw` as `rejectedPhotos`.
 */
export function guardPhotos(raw: RawListing): RawListing {
  const rejected = raw.photos.filter((p) => !photoUrlAllowed(raw.source, p));
  if (rejected.length === 0) return raw;
  const r = raw.raw;
  // A card's own raw object is kept as is; anything else is wrapped so it survives too.
  const base = r && typeof r === "object" && !Array.isArray(r) ? r : r === undefined ? {} : { value: r };
  return {
    ...raw,
    photos: raw.photos.filter((p) => photoUrlAllowed(raw.source, p)),
    raw: { ...base, rejectedPhotos: rejected },
  };
}
