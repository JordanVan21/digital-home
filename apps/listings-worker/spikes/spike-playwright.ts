/**
 * NOTE: unmaintained one-off. Not in package.json deps or tsconfig (spikes/ is excluded
 * from typecheck). Run from apps/listings-worker with `npx tsx spikes/<file>`; it relies
 * on the root-hoisted Playwright install (@playwright/test) and, if the pinned headless
 * shell is not cached, HOUSE_BROWSER_EXECUTABLE.
 */
/**
 * SPIKE (AGE-15, Task 13) - throwaway. Headless Playwright (Chromium headless shell,
 * persistent profile, honest default UA, no stealth/evasion) loading rental search pages
 * >= 3 s apart. Stops at the first block/captcha page. HTML is never saved.
 * Usage: tsx spikes/spike-playwright.ts <profileDir> <url> [<url>...]
 */
import { chromium } from "@playwright/test";

const [profileDir, ...urls] = process.argv.slice(2);
if (!profileDir || urls.length === 0) throw new Error("usage: <profileDir> <url>...");

const ctx = await chromium.launchPersistentContext(profileDir, {
  headless: true,
  ...(process.env.HOUSE_BROWSER_EXECUTABLE
    ? { executablePath: process.env.HOUSE_BROWSER_EXECUTABLE }
    : {}),
});
const page = ctx.pages()[0] ?? (await ctx.newPage());

const blockRe =
  /Access Denied|Press\s*(&amp;|&)?\s*Hold|px-captcha|Access to this page has been denied|are you a human|captcha-delivery/i;

for (const [i, url] of urls.entries()) {
  if (i > 0) await new Promise((r) => setTimeout(r, 3000 + Math.random() * 1000));
  const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch((e) => e);
  await page.waitForTimeout(2500);
  const html = await page.content();
  const info = {
    url,
    status: resp instanceof Error ? String(resp) : resp?.status(),
    finalUrl: page.url(),
    title: await page.title(),
    bytes: html.length,
    blocked: blockRe.test(html.slice(0, 20_000)) || /denied|captcha/i.test(await page.title()),
    nextData: html.includes("__NEXT_DATA__"),
    jsonLdItems: (html.match(/application\/ld\+json/g) ?? []).length,
    placards: (html.match(/class="placard[ "]/g) ?? []).length,
    zpids: new Set(html.match(/"zpid":"?\d+/g) ?? []).size,
    latLong: (html.match(/"latLong"|"latitude"/g) ?? []).length,
  };
  console.log(JSON.stringify(info));
  if (info.blocked) {
    console.log("BLOCKED - stopping (no evasion).");
    break;
  }
}
await ctx.close();
