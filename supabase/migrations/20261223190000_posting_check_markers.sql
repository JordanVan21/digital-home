-- AGE-26 fix round 1: the worker's "already checked" markers move out of listing_postings.raw
-- into their own columns. In raw they were lost: every search-page sighting rewrites raw
-- (so a posting checked yesterday was selected again), and two markers written from the
-- same stale copy of raw erased each other (a gone post lost its 'gone' marker as soon as
-- the facts marker was written). Ingest never writes these columns; each backfill sets its
-- own with a single-column update.
--   details_checked_at  backfill-details read the page and it had nothing to add (no photos)
--   facts_checked_at    backfill-details --missing-facts read the page (facts found or not)
--   counts_checked_at   backfill-details --recheck-counts re-read the exact beds/baths
--   gone_at             the source said the post is gone (404/410); never fetched again
-- No indexes: the backfill selectors scan a few thousand postings in first_seen order and
-- filter on these together with other columns; a partial index would not pay for itself.
alter table public.listing_postings
  add column details_checked_at timestamptz,
  add column facts_checked_at timestamptz,
  add column counts_checked_at timestamptz,
  add column gone_at timestamptz;

-- Carry over the markers that survived in raw ({"at": iso, "outcome": ...}); raw keeps
-- them too, untouched. Only well-formed ISO timestamps are copied.
update public.listing_postings
   set details_checked_at = (raw->'detailsChecked'->>'at')::timestamptz
 where jsonb_typeof(raw) = 'object'
   and raw->'detailsChecked'->>'outcome' = 'no_photos'
   and raw->'detailsChecked'->>'at' ~ '^\d{4}-\d{2}-\d{2}T';
update public.listing_postings
   set gone_at = (raw->'detailsChecked'->>'at')::timestamptz
 where jsonb_typeof(raw) = 'object'
   and raw->'detailsChecked'->>'outcome' = 'gone'
   and raw->'detailsChecked'->>'at' ~ '^\d{4}-\d{2}-\d{2}T';
update public.listing_postings
   set facts_checked_at = (raw->'factsChecked'->>'at')::timestamptz
 where jsonb_typeof(raw) = 'object'
   and raw->'factsChecked'->>'at' ~ '^\d{4}-\d{2}-\d{2}T';
update public.listing_postings
   set counts_checked_at = (raw->'countsChecked'->>'at')::timestamptz
 where jsonb_typeof(raw) = 'object'
   and raw->'countsChecked'->>'at' ~ '^\d{4}-\d{2}-\d{2}T';
