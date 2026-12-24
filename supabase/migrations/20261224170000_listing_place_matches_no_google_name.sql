-- AGE-47 fix round 1: Google's display name is not stored. Under the Google Maps Platform
-- terms only the place id is exempt from the caching limits; a place name is Google content
-- like a rating or a photo, and 20261224160000 kept it with no expiry (and readable by every
-- signed-in user). The column stays (additive only: nothing is dropped) but is emptied and
-- held empty by a check; audits use our own query, the place id and the match reason.
update public.listing_place_matches set display_name = null where display_name is not null;

alter table public.listing_place_matches
  add constraint listing_place_matches_no_google_name_check check (display_name is null);

comment on column public.listing_place_matches.display_name is
  'Deprecated (AGE-47 fix round 1): always null. Google place names may not be stored under the Maps Platform terms; only place_id is kept.';

-- Reviewer minors: the reason vocabulary (too_far was missing from the comment in
-- 20261224160000) is now checked, and a no_match row carries none of the match fields.
alter table public.listing_place_matches
  add constraint listing_place_matches_reason_check check (
    reason is null or reason in ('no_address', 'no_results', 'not_residential', 'address_mismatch', 'too_far')
  ),
  add constraint listing_place_matches_no_match_fields_check check (
    status = 'matched'
    or (matched_by is null and place_kind is null and confidence is null and distance_m is null)
  );

comment on column public.listing_place_matches.reason is
  'no_match only: no_address | no_results | not_residential | address_mismatch | too_far';
