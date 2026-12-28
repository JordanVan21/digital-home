(() => {
  const PAGE = 1;
  const SIZE = 16;
  const el = document.getElementById('__NEXT_DATA__');
  if (!el) return JSON.stringify({ kind: 'units', url: location.href, error: 'no __NEXT_DATA__' });
  const c = ((JSON.parse(el.textContent).props || {}).pageProps || {}).component || {};
  const l = (c.bundle || {}).listing || {};
  const all = l.available_units || [];
  const num = (v) => (typeof v === 'number' && isFinite(v) ? Math.round(v * 10) / 10 : null);
  const rows = all.slice(PAGE * SIZE, PAGE * SIZE + SIZE).map((u) => [String(u.name == null ? '' : u.name).slice(0, 24), num(u.bed), num(u.bath), num(u.sqft), num(u.sqft_max), num(u.price), num(u.price_max), (u.units || []).length]);
  const s = JSON.stringify({ kind: 'units', url: location.href, id: l.rental_id, page: PAGE, total: all.length, rows });
  return s.length > 950 ? JSON.stringify({ kind: 'units', url: location.href, id: l.rental_id, page: PAGE, total: all.length, cut: true, rows: rows.slice(0, 10) }) : s;
})()
