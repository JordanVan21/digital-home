-- AGE-23: unrelated ads were merged into one apartment when they shared a city-level map
-- pin. Craigslist places ads without an address on a shared neighbourhood or city point,
-- and a `geo:<lat>,<lon>|b<beds>|ba<baths>` fingerprint merged every such ad of the same
-- size into one unit with no scoring at all. The worker no longer makes pin fingerprints;
-- pin-only postings go through listing_unit_candidates and the scorer, which now needs
-- the same street or a matching photo. Existing pin fingerprints are cleared so new ads
-- cannot fingerprint-merge into them. The partial unique index on non-null fingerprints
-- (listing_units_fingerprint_key) stays as it is: nulls may repeat.
update public.listing_units set fingerprint = null where fingerprint like 'geo:%';
