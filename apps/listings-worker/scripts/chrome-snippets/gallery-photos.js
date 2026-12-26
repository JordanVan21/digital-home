(() => {
  // AGE-58: read-only. Returns this page's listing photo URLs as a JSON array.
  // It only reads the page: no network, no clicks, no DOM writes, no timers.
  const parts = [document.documentElement.outerHTML];
  for (const el of document.querySelectorAll('img, source')) {
    parts.push(el.currentSrc || '');
    for (const a of ['src', 'srcset', 'data-src']) parts.push(el.getAttribute(a) || '');
  }
  // Undo the escaping of inline JSON and HTML attributes, so every URL is plain text.
  const bs = String.fromCharCode(92);
  let text = parts.join(' ');
  for (const [from, to] of [[bs + 'u002F', '/'], [bs + 'u002f', '/'], [bs, ''], ['&quot;', ' '], ['&amp;', '&']])
    text = text.split(from).join(to);
  const re = /https:[/][/](photos[.]zillowstatic[.]com[/]fp|images[0-9]*[.]apartments[.]com)[/][-A-Za-z0-9._~/?=&%+:;@!*$]+/g;
  // Zillow names each size of a photo <hash>-<size>.<ext>: keep its largest size.
  const best = new Map();
  for (const url of text.match(re) || []) {
    const z = url.match(/[/]fp[/]([^-/]+)-([^./]+)[.]/);
    const key = z ? z[1] : url;
    const size = z ? Math.max(0, ...(z[2].match(/[0-9]+/g) || []).map(Number)) : 0;
    if (!best.has(key) || size > best.get(key).size) best.set(key, { url, size });
  }
  return JSON.stringify([...best.values()].map((b) => b.url).slice(0, 40));
})()
