(() => {
  const PAGE = 3;
  const SIZE = 22;
  const el = document.getElementById('__NEXT_DATA__');
  if (!el) return JSON.stringify({ kind: 'photos', url: location.href, error: 'no __NEXT_DATA__' });
  const c = ((JSON.parse(el.textContent).props || {}).pageProps || {}).component || {};
  const l = (c.bundle || {}).listing || {};
  const ids = (l.all_photos || []).map((p) => (p && typeof p.id === 'string' && /^[a-z0-9_-]{1,40}$/i.test(p.id) ? p.id : null)).filter(Boolean);
  return JSON.stringify({ kind: 'photos', id: l.rental_id, page: PAGE, total: ids.length, ids: ids.slice(PAGE * SIZE, PAGE * SIZE + SIZE) });
})()
