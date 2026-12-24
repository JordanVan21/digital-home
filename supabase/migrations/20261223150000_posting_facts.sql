-- AGE-24: store each ad's own facts. Until now only the unit kept beds/baths/size/street/
-- pin/photo hash, so once ads were merged nothing could re-check the merge (a unit with an
-- address fingerprint can hold 60+ postings), and after a split the kept unit could not
-- recompute its facts. All columns are nullable: an ad that does not say leaves them null,
-- and the worker never overwrites a known value with null. No backfill here: the worker's
-- `backfill-facts` and `backfill-details` commands fill them. photo_hash is signed
-- bigint like listing_units.photo_hash (the worker writes BigInt.asIntN(64, h) as text).
-- No new indexes: nothing queries postings by these columns.
alter table public.listing_postings
  add column beds numeric,
  add column baths numeric,
  add column sqft int,
  add column street text,
  add column unit text,
  add column lat float8,
  add column lon float8,
  add column photo_hash bigint;
