/**
 * NOTE: unmaintained one-off. Not in package.json deps or tsconfig (spikes/ is excluded
 * from typecheck). Run from apps/listings-worker with `npx tsx spikes/<file>`; it relies
 * on the root-hoisted Playwright install (@playwright/test) and, if the pinned headless
 * shell is not cached, HOUSE_BROWSER_EXECUTABLE.
 */
/**
 * SPIKE (AGE-15, Task 13) - throwaway. Plain politeFetch of Zillow / Apartments.com
 * rental search pages. Prints status, final URL, size and listing-data markers only;
 * writes the HTML only if SPIKE_SAVE_DIR is set (point it outside the repo). Usage: tsx spikes/spike-plain-fetch.ts <url> [<url>...]
 */
import { writeFileSync } from "node:fs";
import { politeFetch } from "../src/http.ts";

const markers: Record<string, RegExp> = {
  nextData: /__NEXT_DATA__/,
  searchResults: /searchResults|listResults/,
  jsonLd: /application\/ld\+json/,
  placard: /class="placard|data-listingid|placardContainer/,
  pressHold: /Press\s*(&amp;|&)\s*Hold|px-captcha|PerimeterX/i,
  akamai: /Access Denied|akamai|Reference&#32;&#35;|_abck/i,
  captcha: /captcha/i,
};

for (const url of process.argv.slice(2)) {
  try {
    const r = await politeFetch(url);
    if (process.env.SPIKE_SAVE_DIR)
      writeFileSync(`${process.env.SPIKE_SAVE_DIR}/${Date.now()}.html`, r.text);
    const hits = Object.entries(markers)
      .filter(([, re]) => re.test(r.text))
      .map(([k]) => k);
    console.log(
      JSON.stringify({ url, status: r.status, finalUrl: r.url, bytes: r.text.length, hits }),
    );
    console.log("title:", /<title[^>]*>([^<]*)/i.exec(r.text)?.[1]?.trim());
  } catch (e) {
    console.log(JSON.stringify({ url, error: String(e) }));
  }
}
