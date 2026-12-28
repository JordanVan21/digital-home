(() => {
  const PAGE = 10;
  const BED = /\bstudio\b|\b\d+(?:\.\d)?\s*(?:bed(?:room)?s?|bdrm?|bd|br)\b|\b(?:one|two|three|four)[\s-]+bed(?:room)?s?\b/i;
  const BEDG = new RegExp(BED.source, 'gi');
  const SKIP = /(^|[^a-z])(logos?|icons?|favicon|sprite|placeholder|spinner|loader|avatar|badge|banner|hero|staticmap|marker|social|facebook|instagram|twitter|youtube|equal[-_ ]?housing|arrow|chevron)([^a-z]|$)/i;
  const NOTNAME = /^(photos?|floor ?plans?|details|view|select|apply|tour|gallery|more|starting.*|call.*|from.*|price.*|rent.*|available.*|\$.*)$/i;
  const sq = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const rel = (u) => { try { const x = new URL(u, location.href); if (!/^https?:$/.test(x.protocol)) return null; return x.origin === location.origin ? x.pathname + x.search : x.href; } catch { return null; } };
  const keyOf = (u) => { try { const x = new URL(u, location.href); return (x.hostname + x.pathname.replace(/\/[a-z]{1,4}_[^/]*(?=\/)/gi, '').replace(/\/\d{2,4}x\d{2,4}[a-z]?(?=\/)/gi, '').replace(/(@\dx|-p-\d{3,4}|[-_]\d{2,4}x\d{2,4})(?=\.[a-z]+$)/i, '')).toLowerCase(); } catch { return u; } };
  const width = (u, d) => { let w = 0; for (const m of String(u).matchAll(/(?:[,/]w_|[?&]w(?:idth)?=)(\d{2,4})/g)) w = Math.max(w, +m[1]); const x = /^(\d{2,4})w$/.exec(d || ''); if (x) w = Math.max(w, +x[1]); const dp = /dpr_(\d)/.exec(u); return w * (dp ? +dp[1] : 1); };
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
      for (const e of c.querySelectorAll(s)) { const t = sq(e.innerText); if (t && t.length <= 40 && !BED.test(t) && !NOTNAME.test(t)) return t; }
    return '';
  };
  const hints = (el) => {
    const o = [];
    for (let n = el, d = 0; n && d < 8; d++, n = n.parentElement) {
      const s = ((typeof n.className === 'string' ? n.className : '') + ' ' + (n.id ? '#' + n.id : '')).match(/[\w#-]*(floor|plan|fp|model|layout|hero|banner|logo|gallery|amenit)[\w-]*/gi);
      if (s) o.push(...s);
    }
    return [...new Set(o)].join(' ').slice(0, 40);
  };
  const found = [];
  const push = (el, u, d) => { if (u && !/^(data|blob):/.test(u)) found.push([el, u, d || '']); };
  for (const el of document.querySelectorAll('img, source')) {
    push(el, el.currentSrc); push(el, el.getAttribute('src')); push(el, el.getAttribute('data-src'));
    for (const s of [el.getAttribute('srcset'), el.getAttribute('data-srcset')]) for (const p of (s || '').split(/,\s+/)) { const [u, d] = p.trim().split(/\s+/); push(el, u, d); }
  }
  for (const el of document.querySelectorAll('[data-src], [data-bg], [style*=background]')) {
    if (/^(IMG|SOURCE)$/.test(el.tagName)) continue;
    push(el, el.getAttribute('data-src') || el.getAttribute('data-bg'));
    const m = /url\(\s*['"]?([^'")]+)/.exec(el.getAttribute('style') || '');
    if (m) push(el, m[1]);
  }
  for (const el of document.querySelectorAll('a[href]')) if (/\.(jpe?g|png|webp)(\?|$)/i.test(el.getAttribute('href'))) push(el, el.getAttribute('href'));
  const best = new Map();
  for (const [el, u, d] of found) {
    const r = rel(u);
    if (!r || /\.(svg|gif|ico)(\?|$)/i.test(r)) continue;
    const alt = sq(el.getAttribute('alt') || el.getAttribute('title') || '').slice(0, 40);
    if (SKIP.test(r.split('?')[0] + ' ' + alt)) continue;
    const k = keyOf(u);
    const w = width(r, d);
    const prev = best.get(k);
    if (!prev || w > prev.w) best.set(k, { el, r, w, alt });
  }
  const rows = [];
  for (const { el, r, alt } of best.values()) {
    const h = hints(el);
    const c = card(el);
    if (!c && !/floor|plan|fp/i.test(r + ' ' + alt + ' ' + h)) continue;
    const t = c ? sq(c.innerText) : '';
    const bed = (t.match(BED) || [''])[0];
    const bath = (t.match(/\b\d+(?:\.\d)?\s*(?:bath(?:room)?s?|ba)\b/i) || [''])[0];
    const i = t.search(/sq\.?\s*ft|sqft|square f|\bsf\b/i);
    rows.push([r, alt, h, c ? nameOf(c) : '', bed, bath, i < 0 ? '' : t.slice(Math.max(0, i - 14), i + 10)]);
  }
  rows.sort((a, b) => (b[4] ? 1 : 0) - (a[4] ? 1 : 0));
  const pages = [];
  let cur = [];
  let len = 0;
  for (const r of rows) {
    const n = JSON.stringify(r).length + 1;
    if (n > 780) continue;
    if (len + n > 780 && cur.length) { pages.push(cur); cur = []; len = 0; }
    cur.push(r);
    len += n;
  }
  if (cur.length) pages.push(cur);
  return JSON.stringify({ kind: 'site', url: location.href.slice(0, 120), page: PAGE, pages: pages.length, rows: pages[PAGE] || [] });
})()
