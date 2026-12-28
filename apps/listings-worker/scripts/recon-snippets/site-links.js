(() => {
  const sq = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const site = (h) => h.toLowerCase().replace(/^www\./, '');
  const links = [];
  for (const a of document.querySelectorAll('a[href]')) {
    let u;
    try { u = new URL(a.getAttribute('href'), location.href); } catch { continue; }
    u.hash = '';
    if (!/^https?:$/.test(u.protocol) || site(u.hostname) !== site(location.hostname)) continue;
    if (!/floor[-_ ]?plans?|floorplans/i.test(u.pathname + ' ' + sq(a.innerText))) continue;
    if (u.href !== location.href.split('#')[0] && !links.includes(u.href)) links.push(u.href);
  }
  const frames = [...document.querySelectorAll('iframe[src]')].map((f) => { try { return new URL(f.src).hostname; } catch { return ''; } }).filter(Boolean);
  const text = sq(document.body ? document.body.innerText : '');
  const block = /captcha|verify you are (a )?human|are you a robot|access denied|just a moment/i.test(text.slice(0, 3000)) && text.length < 3000;
  return JSON.stringify({ kind: 'links', url: location.href.slice(0, 160), title: sq(document.title).slice(0, 80), textLen: text.length, block, links: links.slice(0, 5).map((l) => l.slice(0, 140)), frames: [...new Set(frames)].slice(0, 6) }).slice(0, 950);
})()
