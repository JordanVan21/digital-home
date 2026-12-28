(() => {
  const PAGE = 0;
  const el = document.getElementById('__NEXT_DATA__');
  if (!el) return JSON.stringify({ url: location.href, error: 'no __NEXT_DATA__' });
  const skip = /^(contexts|preferences|head|user|allocations|cachedPageTests|locations|favorites|propertyTourInfo)$/;
  const seen = new Map();
  const walk = (v, p, d) => {
    if (d > 9 || !v || typeof v !== 'object') return;
    if (Array.isArray(v)) { if (v.length) walk(v[0], p + '[]', d + 1); return; }
    for (const k of Object.keys(v)) {
      if (skip.test(k)) continue;
      const q = p + '.' + (/^p[0-9]+$/.test(k) ? 'P' : k);
      const x = v[k];
      if (!seen.has(q)) seen.set(q, x && typeof x === 'object' ? (Array.isArray(x) ? '#' + x.length : '') : '=' + String(x).slice(0, 14));
      walk(x, q, d + 1);
    }
  };
  walk(JSON.parse(el.textContent).props.pageProps, '', 0);
  const s = [...seen].map(([k, v]) => k.split('.').slice(-2).join('.') + v).join(' ');
  return JSON.stringify({ url: location.href, total: s.length, page: PAGE, text: s.slice(PAGE * 900, PAGE * 900 + 900) });
})()
