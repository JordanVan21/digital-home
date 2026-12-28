(() => {
  const PAGE = 0;
  const BED = /\bstudio\b|\b\d+(?:\.\d)?\s*(?:bed(?:room)?s?|bd|br)\b|\b(?:one|two|three|four)[\s-]+bed(?:room)?s?\b/i;
  const BEDG = new RegExp(BED.source, 'gi');
  const sq = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const rel = (u) => { try { const x = new URL(u, location.href); if (!/^https?:$/.test(x.protocol)) return null; return x.origin === location.origin ? x.pathname + x.search : x.href; } catch { return null; } };
  const card = (el) => {
    let n = el;
    for (let d = 0; n && d < 14; d++, n = n.parentElement) {
      const t = sq(n.innerText);
      if (t.length > 4000) return null;
      const m = t.match(BEDG);
      if (m) return new Set(m.map((x) => x.toLowerCase())).size === 1 ? n : null;
    }
    return null;
  };
  const nameOf = (c) => {
    for (const s of ['[class*=fp-name]', '[class*=plan-name]', '[class*=floorplan-name]', '[class*=name]', 'h1', 'h2', 'h3', 'h4', 'h5', '[class*=title]'])
      for (const e of c.querySelectorAll(s)) { const t = sq(e.innerText); if (t && t.length <= 40 && !BED.test(t) && !/^(photos?|floor ?plans?|details|view|select|apply|tour|gallery|more)$/i.test(t)) return t; }
    return '';
  };
  const hints = (el) => {
    const o = [];
    for (let n = el, d = 0; n && d < 8; d++, n = n.parentElement) {
      const s = ((typeof n.className === 'string' ? n.className : '') + ' ' + (n.id ? '#' + n.id : '')).match(/[\w#-]*(floor|plan|fp|unit|model|layout|hero|banner|logo|gallery|amenit|card)[\w-]*/gi);
      if (s) o.push(...s);
    }
    return [...new Set(o)].join(' ').slice(0, 60);
  };
  const found = [];
  const push = (el, u) => { if (u && !/^(data|blob):/.test(u)) { const r = rel(u); if (r) found.push([el, r]); } };
  for (const el of document.querySelectorAll('img, source')) {
    push(el, el.currentSrc); push(el, el.getAttribute('src')); push(el, el.getAttribute('data-src'));
    for (const s of [el.getAttribute('srcset'), el.getAttribute('data-srcset')]) for (const p of (s || '').split(/,\s+/)) push(el, p.trim().split(/\s+/)[0]);
  }
  for (const el of document.querySelectorAll('[data-src], [data-bg], [style*=background]')) {
    if (/^(IMG|SOURCE)$/.test(el.tagName)) continue;
    push(el, el.getAttribute('data-src') || el.getAttribute('data-bg'));
    const m = /url\(\s*['"]?([^'")]+)/.exec(el.getAttribute('style') || '');
    if (m) push(el, m[1]);
  }
  for (const el of document.querySelectorAll('a[href]')) if (/\.(jpe?g|png|webp)(\?|$)/i.test(el.getAttribute('href'))) push(el, el.getAttribute('href'));
  const seen = new Set();
  const rows = [];
  for (const [el, u] of found) {
    if (seen.has(u) || /\.(svg|gif|ico)(\?|$)/i.test(u)) continue;
    seen.add(u);
    const alt = sq(el.getAttribute('alt') || el.getAttribute('title') || '').slice(0, 50);
    const h = hints(el);
    const c = card(el);
    if (!c && !/floor|plan|fp/i.test(u + ' ' + alt + ' ' + h)) continue;
    const t = c ? sq(c.innerText) : '';
    const bed = (t.match(BED) || [''])[0];
    const bath = (t.match(/\b\d+(?:\.\d)?\s*(?:bath(?:room)?s?|ba)\b/i) || [''])[0];
    const i = t.search(/sq\.?\s*ft|sqft|square feet|\bsf\b/i);
    rows.push([u, alt, h, c ? nameOf(c) : '', bed, bath, i < 0 ? '' : t.slice(Math.max(0, i - 16), i + 14)]);
  }
  const pages = [];
  let cur = [];
  let len = 0;
  for (const r of rows) {
    const n = JSON.stringify(r).length + 1;
    if (n > 760) continue;
    if (len + n > 760 && cur.length) { pages.push(cur); cur = []; len = 0; }
    cur.push(r);
    len += n;
  }
  if (cur.length) pages.push(cur);
  return JSON.stringify({ kind: 'site', url: location.href.slice(0, 120), page: PAGE, pages: pages.length, rows: pages[PAGE] || [] });
})()
