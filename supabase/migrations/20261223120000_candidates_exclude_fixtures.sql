-- Near-match lookup must not see test fixtures. Fixture apartments sit at real
-- city-center coordinates, so a real ad could otherwise merge into one, and wiping
-- the fixtures would then cascade-delete the real posting. Fixture postings opt in
-- with p_include_fixtures = true. Only the worker calls this function.
drop function public.listing_unit_candidates(float8, float8, numeric, numeric, int);

create function public.listing_unit_candidates(
  p_lat float8, p_lon float8, p_beds numeric, p_baths numeric, p_price_cents int,
  p_include_fixtures boolean default false
) returns setof public.listing_units
language sql stable security definer set search_path = '' as $$
  select u.*
  from public.listing_units u
  where extensions.earth_box(extensions.ll_to_earth(p_lat, p_lon), 100)
          operator(extensions.@>) extensions.ll_to_earth(u.lat, u.lon) -- empty search_path: qualify the operator
    and extensions.earth_distance(extensions.ll_to_earth(p_lat, p_lon),
                                  extensions.ll_to_earth(u.lat, u.lon)) <= 100
    and u.beds is not distinct from p_beds
    and u.baths is not distinct from p_baths
    and (p_price_cents is null or u.price_cents is null
         or u.price_cents between p_price_cents * 0.9 and p_price_cents * 1.1)
    and (p_include_fixtures or not u.is_fixture)
$$;
revoke execute on function public.listing_unit_candidates(float8, float8, numeric, numeric, int, boolean)
  from public, anon, authenticated;
grant execute on function public.listing_unit_candidates(float8, float8, numeric, numeric, int, boolean)
  to service_role;
