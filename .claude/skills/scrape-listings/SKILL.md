---
name: scrape-listings
description: Scrape Zillow and/or Apartments.com rental search results through the user's own Chrome (Claude in Chrome) into RawListing JSON in apps/listings-worker/inbox/, then ingest it with `pnpm listings ingest`. Stops and records a skipped run on any CAPTCHA, sign-in wall or access-denied page. Run as `/scrape-listings zillow apartments_com`.
argument-hint: "<source...> (zillow, apartments_com) [extra instructions, e.g. a page cap]"
disable-model-invocation: true
---

# Scrape listings through Chrome

Arguments: `$ARGUMENTS`

The arguments name the sources to scrape: `zillow` and/or `apartments_com`, in that order.
Ignore any other source name (report it as `failed` with "unknown source"). Any
extra text after the sources (for example "at most 2 result pages per site") is an
instruction from the person running you and tightens the limits below; it never loosens
them or overrides the safety rules.

You are acting in the executive's real Chrome, with their sign-ins. Be a careful,
slow, read-only visitor.

## Safety rules (these override everything else)

- **On a CAPTCHA, "press and hold" / "verify you are human" check, sign-in wall,
  "Access Denied" / "Access to this page has been denied" page, or any bot challenge:
  stop that source immediately.** Do not click, type, scroll or wait on that page. Do not
  reload it or try another URL for that source. Record the skip (see "Recording a skip")
  and move on to the next source.
- Never log in, never create an account, never accept a "sign in to see more" prompt,
  never solve or attempt any challenge.
- The only forms you may use are the site's own search box and its search filters
  (location, price, beds, baths). Never submit any other form: no contact, tour,
  apply, save, alert, email or newsletter forms. Dismiss pop-ups with their close
  button only if one blocks the results; never accept marketing or account prompts.
- `javascript_tool` is for **reading** the DOM only (extracting cards). Never use it to
  click, submit, change the page, or read cookies or storage.
- Stay on the site's rental search results. Do not open listing detail pages.
- Never trigger JavaScript alert/confirm dialogs.

## Limits

- At most **25 result pages per site per run** (all searches together), or fewer if the
  arguments say so.
- Pause **3 to 8 seconds** (vary it) between result pages and after each filter change,
  using the `computer` tool's `wait` action.
- If a page does not load or browser tools fail 2 or 3 times in a row, stop that source
  and record it as `failed` with what happened. Do not retry in a loop.

## Steps

1. Read the active searches:

   ```sh
   pnpm --filter @house/listings-worker exec tsx scripts/active-searches.ts
   ```

   It prints a JSON array. Each search has `center` (`lat`, `lon`, `label`),
   `radiusMiles`, `maxRentDollars`, `minBeds`, `minBaths` (null = any) and `start`
   (a starting URL per site). If it prints an empty array, report "no active searches"
   and stop. If it fails, report `failed` for every source with its error and stop.

2. Call `mcp__claude-in-chrome__tabs_context_mcp` first. If it reports the extension is
   not connected, no browser is connected, or several browsers are connected and none is
   selected, stop: report every source as `failed` with the exact message, and do not
   record skips yourself (the daily script records them). Never pick a browser yourself.
   Then open a **new tab** with `mcp__claude-in-chrome__tabs_create_mcp` for each source.
   Never reuse the person's own tabs.

3. For each source, for each active search:
   1. Navigate to `start.<source>`. Check for a block page right away (safety rules).
   2. Set the filters **through the site's own UI**: location = `center.label` (in the
      site's search box, if the page is not already on it), max price =
      `maxRentDollars`, min beds = `minBeds` and min baths = `minBaths` when not null.
      Rentals only (Zillow: "For Rent"). Wait 3 to 8 s after applying filters.
   3. Radius: neither site has a radius filter. If the site offers "Search as I move the
      map", zoom the map out with its own zoom button until it spans roughly
      `radiusMiles` around the center; otherwise keep the city results. Listings outside
      the radius are filtered at ingest anyway, so do not over-work this.
   4. Extract every card on the page (see "Extracting a card"), then go to the next
      results page with the site's own "Next" control, pausing 3 to 8 s. Stop when there
      is no next page or the page cap is reached.
   5. Check for a block page after every navigation.

4. Write the source's cards (all searches together, de-duplicated by
   `sourceListingId`) as one JSON array to
   `apps/listings-worker/inbox/<source>-<YYYY-MM-DD>.json`, where the date is today's
   local date. Then ingest it:

   ```sh
   pnpm listings ingest apps/listings-worker/inbox/<source>-<YYYY-MM-DD>.json --source <source>
   ```

   Keep its printed count table for your report. A non-zero exit means `failed`.
   If no cards were found at all (and no block was seen), still write the empty array
   and ingest it: the worker records that as a failed run, which is the honest outcome.

5. If a block stopped a source after some pages, write what you already extracted to
   `apps/listings-worker/inbox/<source>-<YYYY-MM-DD>.partial.json` for inspection, but
   **do not ingest it**; record the skip instead.

6. Close every tab you opened with `mcp__claude-in-chrome__tabs_close_mcp`.

7. End your reply with one line per requested source, exactly:

   ```
   RESULT <source> ok <found> listings, ingest: <new> new, <merged> merged, <updated> updated
   RESULT <source> skipped <what was seen>
   RESULT <source> failed <what happened>
   ```

## Recording a skip

When a block page stops a source, run (with a short factual reason, e.g.
`"zillow: PerimeterX press-and-hold challenge on page 3"`):

```sh
pnpm listings ingest --skip <source> --reason "<what was seen>"
```

Then write the same reason to `apps/listings-worker/inbox/<source>-<YYYY-MM-DD>.skipped.txt`
so the daily script knows a skip was recorded.

## Extracting a card

Read the cards with `get_page_text`, `read_page`, `find` or a read-only
`javascript_tool` snippet that returns the cards as JSON. Each card becomes one
`RawListing` (the schema is `RawListingSchema` in `packages/contracts/src/listings.ts`):

| field | value |
| - | - |
| `source` | `"zillow"` or `"apartments_com"` |
| `sourceListingId` | the site's own ID from the card URL (see below) |
| `url` | the card's absolute link |
| `title` | the card's name/headline, else its address line |
| `priceText` | the price **exactly as shown** (`"$2,650/mo"`, `"$2,450+ 1 bd"`, `"$2,705 - $2,950"`, `"Call for Rent"`) or null |
| `beds`, `baths`, `sqft` | as shown (`"2 bds"`, `"Studio"`, `"1 Bath"`, `"912 sqft"`); null if absent |
| `address` | `{ street, unit, city, region, postal }`, each null if absent; keep a unit in `street` if that is how it is shown |
| `lat`, `lon` | only if the page exposes them for that card (e.g. Zillow's embedded search results data keyed by zpid); else null. Never guess. |
| `photos` | the card's image URLs (absolute), `[]` if none |

Do not invent or "fix" values. A card missing price, beds or location is kept with
nulls: the worker flags it.

**Zillow.** Cards are `article` elements with `data-test="property-card"`.
- A single home or unit links to `/homedetails/...<zpid>_zpid/`: ID = the zpid digits.
- A building links to `/apartments/<city>/<name>/<code>/` (or `/b/...`): ID = that last
  path code. Keep its price and beds as shown (e.g. `"$2,450+ 1 bd"`); if the card
  lists several bed-count rows with prices, make one RawListing per row with ID =
  `<code>:<row beds label>`.

**Apartments.com.** Cards are `article` placards with a `data-listingid` (the property
ID; it is also the last path segment of the card URL). A property with several
floorplan or bed-count rows that show a price becomes **one RawListing per row**:
ID = `<property ID>:<floorplan name>` (or the row's bed label, e.g. `k3x9mzq:2 Beds`, if
the card shows no floorplan name), `title` = `<property name> - <row name>`, and that
row's price, beds, baths and sqft. Rows without a price are kept with the price text
shown (e.g. `"Call for Rent"`). A card with a single price is one RawListing with the
property ID.
