(() => {
  const el = document.getElementById('__NEXT_DATA__');
  if (!el) return JSON.stringify({ url: location.href, error: 'no __NEXT_DATA__' });
  const out = [];
  const walk = (v, p, d) => {
    if (!v || typeof v !== 'object' || d > 5) return;
    for (const k of Object.keys(v)) {
      const n = JSON.stringify(v[k] ?? null).length;
      if (n > 3000) { out.push([p + '.' + k + (Array.isArray(v[k]) ? '[' + v[k].length + ']' : ''), n]); walk(v[k], p + '.' + k, d + 1); }
    }
  };
  walk(JSON.parse(el.textContent), '', 0);
  out.sort((a, b) => b[1] - a[1]);
  return JSON.stringify({ url: location.href, size: el.textContent.length, big: out.slice(0, 30).map((x) => x[0].replace('.props.pageProps', '~') + ':' + Math.round(x[1] / 1000)) }).slice(0, 950);
})()
