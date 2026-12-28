(() => {
  const el = document.getElementById('__NEXT_DATA__');
  if (!el) return JSON.stringify({ kind: 'facts', url: location.href, error: 'no __NEXT_DATA__' });
  const c = ((JSON.parse(el.textContent).props || {}).pageProps || {}).component || {};
  const l = (c.bundle || {}).listing;
  if (!l) return JSON.stringify({ kind: 'facts', url: location.href, error: 'no listing' });
  const t = (v, n) => (v == null ? null : String(v).slice(0, n));
  const bare = (u) => { try { const x = new URL(String(u)); return x.origin + x.pathname; } catch { return null; } };
  const img = [...document.querySelectorAll('img')].map((i) => i.currentSrc || i.src || '').find((u) => u.includes('res.cloudinary.com/apartmentlist')) || null;
  return JSON.stringify({
    kind: 'facts', url: location.href, id: t(l.rental_id, 20), name: t(l.display_name, 80),
    street: t(l.street_address || l.street, 80), city: t(l.city, 40), state: t(l.state, 4), zip: t(l.zip, 10),
    website: t(l.website_url ? bare(l.website_url) : null, 200), lat: l.lat, lon: l.lon, nUnits: (l.available_units || []).length,
    nPhotos: (l.all_photos || []).length, sampleImg: t(img ? bare(img) : null, 220)
  }).slice(0, 950);
})()
