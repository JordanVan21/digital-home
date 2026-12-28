(() => {
  const el = document.getElementById('__NEXT_DATA__');
  if (!el) return JSON.stringify({ kind: 'shortlist', url: location.href, error: 'no __NEXT_DATA__' });
  const c = (JSON.parse(el.textContent).props || {}).pageProps || {};
  const interests = (c.component || {}).interests || {};
  const byState = {};
  let n = 0;
  for (const v of Object.values(interests)) {
    if (!v || typeof v.rental_id !== 'string') continue;
    const key = String(v.state) + (v.archived_at ? ':archived' : '');
    (byState[key] = byState[key] || []).push(v.rental_id);
    n++;
  }
  const s = JSON.stringify({ kind: 'shortlist', url: location.href, n, byState });
  return s.length > 950 ? JSON.stringify({ kind: 'shortlist', url: location.href, n, cut: true, byState: JSON.stringify(byState).slice(0, 820) }) : s;
})()
