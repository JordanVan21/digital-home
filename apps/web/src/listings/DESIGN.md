# Listings: screen spec

AGE-10 · M1 Task 11 (design part). Build target for the frontend agent. Covers the `?listings` route: the review deck, the shortlist, the search editor and the run summary.

## 1. Purpose

**Help one person get through each morning's new apartments in a few minutes (Like or Pass on each), keep a shortlist they trust, and see at a glance whether the daily scraper actually ran.**

The user is moving in June 2027, within 25 miles of Fremont, under $3,000/month, and expects the best options in San Jose. About 4,600 apartments exist today; a normal morning adds dozens. Speed matters more than browsing comfort: photos first, the few facts that decide a Pass, then one keystroke.

## 2. Words we use (and never use)

| Say | Never say |
|---|---|
| apartment | unit, listing unit, property |
| ad (one post on one site) | posting, listing record |
| Like / Pass | approve / reject, decision |
| daily check / the scraper ran | run, ingest, scrape job, cron, launchd |
| matched to an apartment already here | merged, deduped, fingerprint |
| couldn't be read | parse failure, gap |
| Craigslist, Zillow, Apartments.com, Test data | `craigslist`, `apartments_com`, `fixture` |

Source names: `craigslist` → "Craigslist", `zillow` → "Zillow", `apartments_com` → "Apartments.com", `fixture` → "Test data".

## 3. Visual language

Reuse the existing primitives from `styles.css`; do not restyle them.

- **Panels:** `.glass` (translucent, 26px blur, soft top highlight). Radius: 28px for large panels, 18px for cards and menus (as `.room-menu`), 999px for pills. Inner controls use `.glass-inset` / `.glass-button`.
- **Backdrop:** `var(--backdrop)` (`#e9e5de`). No 3D scene behind this route, so put one very soft radial warm gradient behind the content (`radial-gradient(ellipse at 30% 0%, #f3ede4, var(--backdrop) 60%)`). It stops the glass looking flat.
- **Photos are the hero.** The photo is the biggest thing on the review screen. Chrome is quiet: neutral ink, small type (13px base, `DM Sans`); headings in `Manrope` 600.
- **Warm accent is for Like only.** In the app today `--accent` is charcoal `#3a3a3a`, and the warm lighting-preset accents are not wired to CSS. Add one scoped token in `listings.css`: `.listings { --like: #bc6848; --like-ink: #fff; }` (the golden-hour accent from `theme.ts`). Dark panel theme: `--like: #c88165`. Like uses `--like`. Everything else (Pass, Undo, filters) is a neutral glass button. **Do not use blue anywhere.** Blue means 3D selection.
- **Caution colour** (run problems only): text `#8a5a1c`, dot `#c08a3e`; dark theme text `#e8c08a`. Use it for the header status dot and run problem lines, never for apartment flags.
- **Flags** are neutral inset chips: `.glass-inset`, 11px text in `--ink-soft`, radius 999px, 3px × 9px padding. Flags tell you about the data; they aren't warnings.
- **Panel theme:** honour the existing light/dark panel preference. `ListingsView` sets `document.documentElement.dataset.uiTheme` from `usePanelTheme` on mount (`ThemeSync` isn't mounted on this route). It has no toggle of its own.
- **Icons:** lucide-react only. Like `Heart`, Pass `X`, Undo `Undo2`, prev/next `ChevronLeft`/`ChevronRight`, external link `ArrowUpRight`, distance `MapPin`, run status `Activity`, search `SlidersHorizontal`, Build 3D home `Box`, no photo `ImageOff`, nav entry `Building2`.
- **Motion:** 160–200 ms ease-out. The global `prefers-reduced-motion` rule already shortens these; under it, slides become crossfades.

## 4. Route, chrome and sign-in

- Route `/?listings`, lazy-loaded in `main.tsx` like `?planner-lab` (`<Suspense fallback={<p className="listings-boot">Loading apartments…</p>}>`). This route doesn't need the editor and should not import `state/editor`.
- **TopBar entry (main app):** a `.glass-button` pill, `Building2` icon + "Listings". It goes just before `<CloudAccount />` and links to `/?listings` (a real `<a href>`, so Cmd-click works). At ≤760 px it shows the icon only, with `aria-label="Listings"` and a title. The phone top bar already overflows at 390 px today. Don't make it worse: at ≤760 px, also hide "Design my space" (it stays reachable on desktop).
- **Listings header** (own component inside `ListingsView`; not the editor `TopBar`, which depends on the editor stores). A floating `.glass` pill, the same geometry as `.topbar` (24px insets, 64px tall, radius 999px). From left to right:
  1. Brand: `House` icon + "House", linking to `/`. `aria-label="House: back to your room"`.
  2. Tabs: segmented control "Review" | "Shortlist", shown as `role="tablist"`. The Review tab shows a count badge with the number left to review ("37"; no badge at 0). The Shortlist tab shows the liked count. The tab state is kept in the URL: `?listings` = Review, `?listings=shortlist` = Shortlist (`history.replaceState`, no reload).
  3. Spacer.
  4. Search pill (`.glass-inset`): `SlidersHorizontal` icon + "Fremont · 25 mi · under $3,000". The label comes from the search: the part of the center label before the first comma, the radius and the max rent. Clicking it opens the Search editor.
  5. Status pill: a dot + short text (see §8). Clicking it opens the Run summary popover.
  6. `<CloudAccount />` (account control).
- **Sign-in reuse.** `CloudAccount` today says "Open your scans" / "My scans", and after sign-in it calls `loadCloudRooms` and `editor.switchRoom`. On this route that copy is wrong and it pulls in the editor. Give it a `purpose: "scans" | "listings"` prop (default `"scans"`). With `"listings"`, use the copy below and skip the room loading and `editor.notify`, then call an `onSignedIn` callback. The signed-out panel (§6.1) renders the same form inline.

  | | scans (today) | listings |
  |---|---|---|
  | button, signed out | Sign in | Sign in |
  | button, signed in | My scans | Account |
  | form title | Open your scans | Sign in to House |
  | form body | Sign in with the same account as the House iPhone app. | Your search, likes and passes are saved to your account. |

## 5. Wireframes

### 5.1 Review, desktop 1440 × 900

```
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ ( ⌂ House   [ Review 37 | Shortlist 18 ]          ( ⚙ Fremont · 25 mi · under $3,000 )  (● Updated this morning)  (👤 Account) ) │
├──────────────────────────────────────────────────────────────────────────────────────────────────┤
│                                                                                                  │
│   ┌─────────────────────────────────────────────────────────┐  ┌──────────────────────────────┐  │
│   │ [Possibly no longer listed]                     3 / 12  │  │ $2,320–$2,590 /mo            │  │
│   │                                                         │  │ 2 bd · 1 ba · 850 sq ft      │  │
│   │                                                         │  │                              │  │
│   │                  PHOTO (hero)                           │  │ 1234 N 1st St                │  │
│   │  ‹                                                   ›  │  │ San Jose                     │  │
│   │                 ~ 900 × 600, object-fit: cover          │  │ ⌖ 8.4 mi from Fremont        │  │
│   │                                                         │  │                              │  │
│   │                                                         │  │ (Price is a starting price)  │  │
│   │                       • • ● • • • •                     │  │ (Bathrooms not listed)       │  │
│   └─────────────────────────────────────────────────────────┘  │                              │  │
│   ▢ ▢ ▣ ▢ ▢ ▢ ▢   ← thumbnail strip (64 × 44, max 10 + "+2")  │ In 2 ads                     │  │
│                                                                │  Craigslist · $2,320    ↗    │  │
│                                                                │  Craigslist · $2,590    ↗    │  │
│                                                                │ Found Dec 20                 │  │
│                                                                │                              │  │
│                                                                │ [ ▢ Build 3D home ] (dimmed) │  │
│                                                                ├──────────────────────────────┤  │
│                                                                │ [  ✕ Pass  X ] [ ♥ Like  L ] │  │
│                                                                │      ↶ Undo  U               │  │
│                                                                │ 37 left to review            │  │
│                                                                └──────────────────────────────┘  │
│                                                                                                  │
│   ←/→ photos · L like · X pass · U undo                    (shortcut hint, 11px, muted)         │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- Content area: top 104px (below the header), centred, max width 1320px, 24px gutters. Two columns: the photo column takes the rest (≈ 900px at 1440); the facts panel is 360px wide and its height matches the photo.
- Photo panel: `.glass` radius 28px, 8px padding, photo radius 22px, aspect 3:2. The thumbnail strip sits under it.
- Facts panel: `.glass` radius 28px, 24px padding. The decision area is pinned to the panel's bottom, above a hairline (`var(--line)`).
- Like: `.primary-pill` geometry (44px tall) but with `background: var(--like)`. Pass: `.glass-button` pill of the same size. Both are equal width, side by side, and each has its `kbd` hint inside, right-aligned at 70% opacity.
- Undo: a text button under them, centred, disabled (35% opacity) when there's nothing to undo.

### 5.2 Review, phone 390 × 844

```
┌──────────────────────────────────┐
│ ( ⌂  [Review 37|Shortlist 18]  ⚙ ● 👤 ) │  ← 56px pill, 12px insets; search & status pills icon-only
├──────────────────────────────────┤
│ ┌──────────────────────────────┐ │
│ │[Possibly no longer listed]   │ │
│ │                              │ │
│ │        PHOTO 4:3             │ │  ← full width minus 16px gutters (358 × 268)
│ │                       3 / 12 │ │
│ │          • • ● • •           │ │
│ └──────────────────────────────┘ │
│ $2,320–$2,590 /mo                │
│ 2 bd · 1 ba · 850 sq ft          │
│ 1234 N 1st St, San Jose          │
│ ⌖ 8.4 mi from Fremont            │
│ (Price is a starting price)      │
│ In 2 ads                         │
│  Craigslist · $2,320   ↗         │
│  Craigslist · $2,590   ↗         │
│ Found Dec 20                     │
│ [ ▢ Build 3D home ] (dimmed)     │
│                                  │  ← scrolls under the bar
├──────────────────────────────────┤
│ ( ↶ )  [  ✕ Pass  ] [  ♥ Like  ] │  ← sticky bottom .glass bar, 72px + safe-area inset
│        37 left to review         │
└──────────────────────────────────┘
```

- Swipe on the photo changes the photo (same as ←/→). **Swiping never decides.** A stray swipe must not Pass a good apartment.
- No thumbnail strip and no shortcut hint on phone. The kbd hints inside the buttons are hidden.
- Pass and Like are each 48px tall: big thumb targets. Undo is a 44px round glass button.

### 5.3 Shortlist, desktop 1440

```
┌──────────────────────────────────────────────────────────────────────────────────────────────────┐
│ ( ⌂ House   [ Review 37 | Shortlist 18 ]          ( ⚙ Fremont · 25 mi · under $3,000 )  (● …)  (👤) ) │
├──────────────────────────────────────────────────────────────────────────────────────────────────┤
│  ( City: Any city ▾ )  ( Max rent: Any ▾ )  ( Within: Any distance ▾ )   [◯ Show passed]   18 liked │
│                                                                                                  │
│  ┌────────────────────┐ ┌────────────────────┐ ┌────────────────────┐ ┌────────────────────┐     │
│  │  PHOTO 4:3   ‹ ›   │ │  PHOTO             │ │ [Possibly no longer│ │  (no photo)        │     │
│  │           • ● •    │ │                    │ │  listed]  PHOTO    │ │   ImageOff         │     │
│  ├────────────────────┤ ├────────────────────┤ ├────────────────────┤ ├────────────────────┤     │
│  │ $2,450 /mo         │ │ $2,320–$2,590 /mo  │ │ Price not listed   │ │ $2,100 /mo         │     │
│  │ 2 bd · 1 ba · 850  │ │ 1 bd · 1 ba        │ │ Studio · 1 ba      │ │ 1 bd · 1 ba · 640  │     │
│  │ San Jose · 8.4 mi  │ │ Santa Clara · 11 mi│ │ Milpitas · 5.2 mi  │ │ San Jose · 9.9 mi  │     │
│  │ (Location approx.) │ │                    │ │                    │ │                    │     │
│  │ [♥ Liked|✕ Pass]   │ │ [♥ Liked|✕ Pass]   │ │ [♥ Liked|✕ Pass]   │ │ [♥ Liked|✕ Pass]   │     │
│  │ Craigslist ↗  ▢3D  │ │ Craigslist ↗  ▢3D  │ │ Craigslist ↗  ▢3D  │ │ Craigslist ↗  ▢3D  │     │
│  └────────────────────┘ └────────────────────┘ └────────────────────┘ └────────────────────┘     │
│  … more rows load on scroll …                                                                    │
│                                                                                                  │
│  ── Passed (when "Show passed" is on) ─────────────────────────────────────────────────────────  │
│  same cards, photo at 60% opacity until hover/focus, control reads [♥ Like|✕ Passed]             │
└──────────────────────────────────────────────────────────────────────────────────────────────────┘
```

- Grid: `repeat(auto-fill, minmax(280px, 1fr))`, 20px gap, max width 1320px. Four columns at 1440.
- Card: `.glass` radius 18px, no padding on the photo (photo has 18px top corners), 14px body padding.
- Filter bar: plain row (no panel), 40px pills, `.glass-inset` selects. The count is right-aligned: "18 liked" (with filters: "6 of 18 liked").
- "Show passed" is a switch (`role="switch"`), label to the right.

### 5.4 Shortlist, phone 390

```
┌──────────────────────────────────┐
│ ( ⌂  [Review 37|Shortlist 18]  ⚙ ● 👤 ) │
├──────────────────────────────────┤
│ (City ▾)(Max rent ▾)(Within ▾) → │  ← one row, horizontal scroll, 36px pills
│ [◯ Show passed]        18 liked  │
│ ┌──────────────────────────────┐ │
│ │ PHOTO 16:10                  │ │  ← one column, full width
│ ├──────────────────────────────┤ │
│ │ $2,450 /mo · 2 bd · 1 ba     │ │
│ │ San Jose · 8.4 mi            │ │
│ │ [♥ Liked | ✕ Pass]  ↗  ▢3D   │ │
│ └──────────────────────────────┘ │
│ ┌──────────────────────────────┐ │
│ │ …                            │ │
└──────────────────────────────────┘
```

On phone the horizontal filter row is the only horizontal scroll, and it scrolls inside itself. The page itself never scrolls sideways.

### 5.5 Search editor

Desktop: a `.glass` popover (380px wide, radius 18px) anchored under the search pill, with `role="dialog"` and `aria-label="Search"`. Phone: a bottom sheet, full width, up to 90% of the screen height. It also renders inline (as a centred 440px panel) in the "no search" empty state.

```
┌ Your search ─────────────────────────┐
│ Center                                │
│ [ Fremont, CA                     ]   │
│ ▸ Exact location                      │  ← disclosure, closed by default
│     Latitude  [ 37.5485 ]             │
│     Longitude [ -121.9886 ]           │
│ Within        [ 25 ] miles            │
│ Max rent      $[ 3,000 ] /month       │
│ Bedrooms      ( Any ▾ )               │  Any · Studio or more · 1+ · 2+ · 3+
│ Bathrooms     ( Any ▾ )               │  Any · 1+ · 1.5+ · 2+
│                                       │
│ Changes apply right away to           │
│ apartments already found.             │
│ A wider search finds new apartments   │
│ at the next daily check.              │
│               [ Cancel ] [ Save ]     │  ← Save is the warm button here (only primary action)
└───────────────────────────────────────┘
```

### 5.6 Run summary popover

Desktop: `.glass` popover (360px) under the status pill. Phone: a bottom sheet. Also shown inline (without the title) in the "no apartments yet" and "all caught up" empty states.

```
┌ Daily check ──────────────────────────┐
│ Runs every morning at 8 AM.           │
│                                       │
│ Craigslist                            │
│ ● Ran this morning: 42 new            │
│   4,612 ads checked · 37 updated ·    │
│   9 matched to apartments already     │
│   here · 120 didn't fit your search   │
│   ⚠ 12 ads couldn't be read           │
│                                       │
│ Zillow                                │
│ ● Skipped this morning: blocked by    │
│   captcha                             │
└───────────────────────────────────────┘
```

## 6. States

The view resolves state in this order. The first match wins.

### 6.1 Checking sign-in
While `supabase.auth.getSession()` is pending: the header shows only the brand, and the content area is empty backdrop. No spinner for the first 400 ms; after that, a centred muted "Loading…".

### 6.2 Signed out
Instead of the content, show a centred `.glass` panel (420px, radius 28px, 32px padding). It replaces the content entirely: never an empty list behind it.

> **Sign in to see your apartments**
> Your search, likes and passes are saved to your account.
> [ Email ] [ Password ] [ Sign in ]   (the `CloudAccount` form, `purpose="listings"`)
> error line, if any: the Supabase message as-is, e.g. "Invalid login credentials"

The header shows brand + `CloudAccount` only (no tabs, no search, no status). After sign-in, the view loads in place, with no reload.

### 6.3 Loading searches / first batch
A skeleton of the review layout: the photo panel with a flat `--glass-inset` fill, three grey bars in the facts panel, and the decision buttons shown but disabled. Pulse is opacity 0.6↔1 at 1.4 s (none under reduced motion). The header tabs show no counts yet.

### 6.4 No search (`listMySearches()` returns `[]`)
A centred panel with the Search editor inline, prefilled from `DEFAULT_SEARCH` (Fremont, CA · 37.5485, -121.9886 · 25 mi · $3,000):

> **Set up your apartment search**
> Pick where you're moving and your budget. We'll look for apartments that fit.
> *(editor)* [ Save search ]

After Save: `saveSearch({ ...criteria, label })`. The label is generated as `"{center before comma} {radius} mi under ${rent}"`, e.g. "Fremont 25 mi under $3,000" (the same format as the seeded search). Then go to 6.5.

If there are several searches (not expected in M1): use the first one, and the search pill gets a chevron to open a list of the others by label. Creating a second search from the UI is out of scope.

### 6.5 No apartments yet
The deck is empty (`listUnits(…, {decision:"unreviewed"})` total 0). A follow-up `listUnits(searchId, {decision:"all"}, {limit:1})` also has total 0.

> **No apartments yet**
> New apartments will show up here as they are found. 
> *(Run summary, inline: it promises a daily check only if a run finished in the last 26 hours.)*

If there are no runs at all, the inline summary reads: "Not run yet." It makes no schedule promise.

### 6.6 All caught up
Unreviewed total is 0 but the `decision:"all"` probe is > 0.

> **You're all caught up**
> You've been through every apartment. New ones arrive after the next daily check, tomorrow at 8 AM.

(Use "today at 8 AM" before 8 AM Pacific. Keep the schedule phrase only if a run finished in the last 26 hours, the same rule as the popover's "Runs every morning at 8 AM." Otherwise: "You've been through every apartment. New ones appear after the next check.")
> [ See shortlist (18) ]    ↶ Undo last  *(only if this session has something to undo)*
> *(Run summary, inline, compact: one line per source)*

`U` still works here and brings back the last apartment.

### 6.7 Reviewing (normal)
As in the wireframes, with a few rules:

- **Price:**
  - Unknown (`priceCents` and `priceMinCents` null, or flag `price_unknown`): "Price not listed" in `--ink-soft` at the price's size. The flag chip isn't shown as well (no duplicate).
  - `priceMinCents !== priceMaxCents`: a range, `$2,320–$2,590` (en dash, no spaces).
  - Otherwise the single price `$2,450`.
  - Suffix ` /mo` (smaller, muted) unless flag `not_monthly`.
  - With flag `price_from` and a single price: prefix "From ": "From $2,320 /mo".
  - Whole dollars, `Intl.NumberFormat("en-US", {style:"currency", currency:"USD", maximumFractionDigits:0})`.
- **Facts line:** joined with " · ", and missing parts are left out:
  - beds: `0` → "Studio", n → "n bd"
  - baths: "1 ba", "1.5 ba"
  - sqft: "850 sq ft" (thousands separator)
  - If both beds and baths are missing and there's no sqft: "Size not listed".
- **Heading:** `street` if present, else the first ad title (2 lines max, ellipsis). If both are missing, "Apartment". The city goes on the line below; when the city is null, the line is left out.
- **Distance:**
  - `"{n} mi from {center}"`, where n has one decimal (`8.4`) and center is `search.center.label` before the first comma ("Fremont").
  - `distanceMiles` null: "Distance unknown".
  - With flag `location_unknown`: show the distance (if any) prefixed "About " ("About 8.4 mi from Fremont") and the chip "Location approximate".
- **Flags (chips, in this order):**

  | flag | chip copy |
  |---|---|
  | `price_from` | Price is a starting price |
  | `not_monthly` | Price may not be monthly |
  | `location_unknown` | Location approximate |
  | `beds_unknown` | Bedrooms not listed |
  | `baths_unknown` | Bathrooms not listed |
  | `price_unknown` | *(shown as the price line, no chip)* |

  An unknown flag value shows no chip and never shows the raw key.
- **Status badge:** `status === "possibly_gone"` → a pill on the photo's top-left, `--contrast-fill` background, `--contrast-ink` text: "Possibly no longer listed". Title: "None of its ads have been seen for 3 days."
- **Sources:**
  - Heading "In 1 ad" / "In {n} ads".
  - Each row: "{Source} · {price}" (or "{Source} · Price not listed"), plus `ArrowUpRight`.
  - The whole row is an `<a href={url} target="_blank" rel="noopener noreferrer">`, with the ad title as its `title`.
  - Rows are ordered by price ascending, unknown prices last.
- **Found line:** "New today" if `firstSeenAt` is today (Pacific), "Found yesterday", else "Found Dec 20" (add the year if it isn't this year).
- **Photos:**
  - The counter "3 / 12" (bottom-right, contrast pill) and the dots show only when there are 2 or more photos. With more than 7 photos, the dots become the counter alone.
  - Arrows show on hover/focus on desktop and are always visible on phone.
  - Preload the next photo of the current apartment and the first photo of the next 2 apartments.
- **No photos:** the photo panel shows `ImageOff` + "No photos in this ad" + link "Open the ad ↗" (the first ad).
- **A photo fails to load:** that slide shows `ImageOff` + "Photo unavailable", and the counter is unchanged. Don't skip it automatically, or the counter would lie.
- **Build 3D home:**
  - `.glass-button` pill with `Box` icon + "Build 3D home".
  - Use `aria-disabled="true"`, **not** the `disabled` attribute, so it stays focusable and the tooltip shows on hover and focus.
  - Styled at 45% opacity, `cursor: not-allowed`. Clicking does nothing.
  - Tooltip (`title`, and a visible small tooltip on focus): "Coming soon". Accessible name: "Build 3D home (coming soon)".
  - Appears on every apartment, in the deck and on every shortlist card (icon-only on shortlist cards with the same name and tooltip).

### 6.8 Shortlist states
- **Loading:** 8 skeleton cards.
- **No likes:** "**No liked apartments yet**", then "Press L or Like on an apartment you'd want to see in person.", then [ Start reviewing ] (switches to Review).
- **Likes exist but filters exclude all:** "No liked apartments match these filters." [ Clear filters ].
- **Passed section, empty:** "Nothing passed yet."
- **Passed section, filtered empty:** "No passed apartments match these filters."
- **End of list:** a muted line "That's all 18." (or "That's all 6 that match.").
- **Load-more failure:** an inline row at the end: "Couldn't load more apartments." [ Try again ].

### 6.9 Errors
| Where | Copy | Behaviour |
|---|---|---|
| Searches or first batch fail | **Couldn't load your apartments.** Check your connection and try again. [ Try again ] | Centred panel. The raw message is in a `<details>` "Details" for debugging. |
| Next batch fails (background) | *(nothing until the queue is empty)*, then "Couldn't load more apartments." [ Try again ] | Retry once automatically after 3 s before showing it. |
| Like/Pass doesn't save | Toast: "Couldn't save that. The apartment is back. Try again." | The card animates back in front. Its decision is removed from the undo stack. |
| Undo doesn't save | Toast: "Couldn't undo. Try again." | The apartment stays out of the deck. The undo entry is kept. |
| Shortlist decision change fails | Toast: "Couldn't change that. Try again." | The card's control goes back to its previous state. |
| Search save fails | Inline under the buttons: "Couldn't save your search. {message}" | The editor stays open with the values kept. |
| Search editor validation | "Enter a place name." · "Latitude must be between -90 and 90." · "Longitude must be between -180 and 180." · "Distance must be more than 0." · "Enter a rent above $0." | Shown under the field. Save is disabled while any error is showing. |
| Run summary fails | Status pill: "Status unavailable" (no dot). Popover: "Couldn't load the scraper status." [ Try again ] | Never blocks reviewing. |
| Signed out mid-session (`onAuthStateChange` → null) | Go to 6.2 | The unsaved undo stack is dropped. |

Toasts reuse `.toast.glass` (top 100px, centred, `role="status"`), dismiss after 6 s or with their × button.

## 7. Interactions

### 7.1 Deck data flow
1. Load: `listUnits(searchId, {decision:"unreviewed"}, {limit:50})`. This returns the queue (newest first), `total` and `nextCursor`.
2. **Count left** = `total` of the most recent page minus decisions made since that page was fetched, plus undos since then. It shows in the Review tab badge and as "37 left to review". "1 left to review" in the singular.
3. **Next batch:** when 10 or fewer cards remain in the local queue and `nextCursor` is set, fetch `listUnits(…, {cursor: nextCursor})` once (no parallel fetches). Append the new cards, dropping any id already in the queue or already decided this session.
4. The deck never refetches from the start while the user is reviewing. Coming back to the Review tab keeps the queue.

### 7.2 Like / Pass
- **Triggers:** the Like button or `L`; the Pass button or `X`.
- **Optimistic:** the card leaves at once. Like slides right 40px and fades; Pass slides left 40px and fades; 180 ms. The next card fades up from 8px below, 160 ms. Photo index resets to 1.
- Push `{ card, decision }` onto the session **undo stack**. Call `setDecision(card.id, decision)` in the background.
- Liked count in the Shortlist tab +1 on Like.
- **Announce** (visually hidden `aria-live="polite"`): "Liked 1234 N 1st St. Next: 455 Elm Ave, $2,400." (or "Passed …"). If nothing is left: "Passed 1234 N 1st St. You're all caught up."
- **Rapid presses** are fine. Each acts on the card that's showing. Ignore a key press during the 180 ms exit only if it would act on the card that's leaving.
- **No confirmation dialogs.**

### 7.3 Undo
- **Triggers:** `U` or the Undo button. It undoes the most recent decision **made in this session on the Review tab**. It can be repeated until the session stack is empty. The stack isn't saved across reloads.
- It calls `setDecision(card.id, null)` (the card was unreviewed before). The card slides back in from the side it left (Like ← from the right, Pass ← from the left) and becomes the current card. The card that was current goes back to second place. The count left +1, and the liked count −1 if it was a Like.
- **Announce:** "Undid Like on 1234 N 1st St."
- **Nothing to undo:** the button is disabled, and `U` does nothing (no toast).
- Decisions changed on the Shortlist aren't on this stack; the Shortlist control is its own undo.

### 7.4 Keyboard shortcuts
| Key | Action | Where |
|---|---|---|
| `L` | Like | Review tab, a card showing |
| `X` | Pass | Review tab, a card showing |
| `U` | Undo last decision | Review tab (also on "All caught up") |
| `←` / `→` | Previous / next photo (no wrap) | Review tab, a card showing |

Shortcuts are **inactive** when:
- focus is in an `input`, `textarea`, `select` or `[contenteditable]`;
- any modifier key is held (`metaKey`, `ctrlKey`, `altKey`; Shift is allowed so caps lock still works);
- a popover, sheet or the account menu is open;
- the view is in a loading, error or signed-out state;
- `event.repeat` is true for `L`/`X`/`U` (holding the key must not Pass ten apartments).

Keys are matched case-insensitively on `event.key`. `Esc` closes any open popover or sheet and returns focus to the control that opened it. The shortcut hint under the deck (desktop only) reads: "←/→ photos · L like · X pass · U undo".

### 7.5 Focus order (Review, desktop)
Brand → Review tab → Shortlist tab → search pill → status pill → account → photo previous → photo next → thumbnails (one tab stop, arrow keys move within) → source links → Build 3D home → Pass → Like → Undo.

After a decision made with a button, focus stays on that button (now for the next card). After a shortcut, focus doesn't move. On first load, focus isn't moved programmatically, so shortcuts work right away because the body has focus.

**Phone order:** header, photo arrows, facts and links, Build 3D home, then the sticky bar (Undo, Pass, Like).

### 7.6 Shortlist
- **Data:** liked grid via `listUnits(searchId, {decision:"like", city, maxPriceCents, maxMiles}, {limit:50, cursor})`, newest Like first. It loads the next page when a sentinel 600px above the end becomes visible (IntersectionObserver).
- **Filters:**
  - **City:** replaced by the Cities filter in the shared filter panel (§13, AGE-52).
  - **Max rent:** Any, $2,000, $2,250, $2,500, $2,750, $3,000.
  - **Within:** Any distance, 5 mi, 10 mi, 15 mi, 20 mi, 25 mi.
  - Changing a filter resets the cursor and reloads (debounce: none for selects). Filters live in component state only (not the URL) and reset on reload.
- **Show passed:** off by default. When on, a "Passed" section appears under the liked grid, loaded with `decision:"pass"` and the same filters, with its own cursor. It starts loading when the switch turns on, and pages on its own sentinel. Its heading shows its total: "Passed · 212".
- **Card decision control:** a two-option segmented control. On a liked card: `[♥ Liked | ✕ Pass]` with Liked pressed. On a passed card: `[♥ Like | ✕ Passed]`.
  - Choosing the other option calls `setDecision(id, other)` optimistically. The card stays where it is for this session, the control flips, and a 1.5 s muted note under it says "Moved to Passed" / "Moved to Liked". Its section and counts update on the next reload or filter change, so the user can flip it back without the card jumping away.
  - A small text button "Review again" under the control calls `setDecision(id, null)`. The card fades out of the grid, the Review count +1, and the card is added to the **front** of the review queue (if the queue is loaded).
- **Card details:**
  - Clicking the photo steps through photos (arrows on hover/focus).
  - The source link "{Source} ↗" opens the first (cheapest) ad. With more than one ad: "{Source} +1 ↗", where the title lists all ads.
  - No separate detail page in M1.

### 7.7 Search editor
- Open from the search pill (or inline in 6.4). Focus goes to the Center field. `Esc` or Cancel closes it without saving.
- Number inputs: `inputmode="decimal"`. Rent is entered in dollars and stored in cents (`× 100`, rounded). Bedrooms/Bathrooms "Any" means the field is omitted.
- Save calls `saveSearch({ id, label, center:{label, lat, lon}, radiusMiles, maxRentCents, minBeds?, minBaths? })`. The label is regenerated (§6.4).
- After saving:
  - The popover closes.
  - Toast: "Search saved. Your apartments are updated; new ones arrive with the next daily check."
  - The header pill updates.
  - Once pending Like/Pass saves have settled, the deck and Shortlist reload from the server with a fresh position, so the queue and the undo stack start over. The server re-checks every criterion (rent, distance from the current center, bedrooms, bathrooms) at read time (AGE-31), so the reload shows only apartments that fit; widening brings earlier matches back with their Like/Pass. Apartments only a wider search covers arrive with the next daily check. If the reload fails, the screen shows the error panel with Retry and no "updated" toast.

### 7.8 Run summary
- Load `latestRuns(searchId)` once on entering the view and again when the popover opens (if the last load is more than 60 s old). It's read-only.
- The popover lists sources in this order: Craigslist, Zillow, Apartments.com, Test data. A source with no run is left out.

## 8. Run summary copy

All dates are America/Los_Angeles. Let *day* be:
- "this morning" if `runDate` is today (the schedule runs at 8 AM);
- "yesterday";
- otherwise "on Mon, Dec 21".

| Status | Line (with dot) |
|---|---|
| `ok` | ● neutral: "Ran {day}: {new} new" (`0 new` → "Ran this morning: nothing new") |
| `running` | ● pulsing neutral: "Checking now…" |
| `skipped` | ● caution: "Skipped {day}: {reason}". Reason = `error`, first letter lower-cased, no trailing period; null → "no reason given". E.g. "Skipped this morning: blocked by captcha". |
| `failed` | ● caution: "Didn't finish {day}: {plain reason}. Your apartments weren't changed." |

**Plain reasons for `failed`** (matched on the `error` text):
- starts with `suspiciously few results` → "it found far fewer ads than usual";
- starts with `deadline exceeded` → "it took too long and was stopped";
- anything else → "something went wrong".

The raw `error` text goes in a `<details>` "Details" under the line, in 11px muted type.

**Hasn't run today.** No row exists for a day the Mac was asleep or off; only `skipped` runs carry a reason. If the latest `runDate` for a source is before today and it's after 9 AM Pacific, show this line above the source's last line, with a caution dot:
"Hasn't run today. The Mac may have been asleep or off."
This is how "Skipped: Mac was asleep" is shown. The data can't tell the reason for sure, so the copy says "may have been".
Zillow and Apartments.com run only on Mondays and Thursdays (AGE-42): between those days their older run is current and gets no line. If one has not run since its latest scheduled day (that day after 9 AM, or an earlier one), show instead: "Missed its {Monday|Thursday} check. The Mac may have been asleep or off."

**Count line** (under `ok` and `failed`, when `counts` is present). Join with " · " and leave out zero parts:
- "{found} ads checked"
- "{updated} updated"
- "{merged} matched to apartments already here"
- "{sum of filtered} didn't fit your search"

**Problem lines** (caution, one per non-zero item):
- `parseFailures` → "{n} ads couldn't be read"
- `gaps.supplement_failed` → "Some extra results couldn't be loaded"
- `gaps.band_saturated` → "Too many ads at one price; up to {n} may be missing"
- `skippedDetails` → "{n} ads were saved without full details"

Use the singular for 1: "1 ad couldn't be read". Numbers use thousands separators.

**Header status pill** (worst status wins):

| Condition | Dot | Text |
|---|---|---|
| any `running` | pulsing neutral | Checking now… |
| any `failed` | caution | Last check had a problem |
| any source hasn't run today (rule above) | caution | Not updated today |
| any `skipped` today | caution | Partly updated this morning |
| all `ok` today (a twice-weekly source not due today counts with its last run) | neutral | Updated this morning |
| no runs | none | Not run yet |
| load error | none | Status unavailable |

On phone the pill is just the dot inside a 38px round button (`aria-label` = the text).

## 9. Component list

| File | Renders | Calls (from `data.ts`) |
|---|---|---|
| `ListingsView.tsx` | Route root (default export, lazy). Sets `.listings` scope and panel theme. Auth gate (6.1/6.2). Header (brand, tabs, search pill, status pill, `CloudAccount purpose="listings"`). Owns: current search, tab (URL), liked/left counts, toast, live region. Picks state 6.3–6.5. | `listMySearches()` · probe `listUnits(searchId, {decision:"all"}, {limit:1})` for 6.5 vs 6.6 · `listUnits(searchId, {decision:"like"}, {limit:1})` for the liked count (`total`) |
| `ReviewDeck.tsx` | Photo carousel, facts panel, flags, sources, Build 3D home, Pass/Like/Undo, shortcut handler (§7.4), queue + undo stack, states 6.6/6.7. Exposes `onDecided(delta)` so the view updates counts. | `listUnits(searchId, {decision:"unreviewed"}, {limit:50, cursor})` · `setDecision(id, "like" \| "pass" \| null)` |
| `Shortlist.tsx` | Filter bar, liked grid, "Show passed" section, card decision control, "Review again", infinite scroll, states 6.8. | `listUnits(searchId, {decision:"like" \| "pass", city, maxPriceCents, maxMiles}, {limit:50, cursor})` · `setDecision(id, …)` |
| `SearchEditor.tsx` | Form (§5.5, §7.7), popover/sheet/inline variants, validation. | `saveSearch(…)` (then the view re-reads `listMySearches()`) |
| `RunSummary.tsx` | Status pill + popover/sheet + inline variant, copy rules §8. Pure formatting helpers (`describeRun(run, now)`, `headerStatus(runs, now)`) exported for unit tests. | `latestRuns(searchId)` |
| `listings.css` | `.listings` tokens (`--like`, caution colours), layout grids, deck animations, skeletons, chips, phone breakpoints (≤760 px). Builds on `.glass`, `.glass-inset`, `.glass-button`, `.primary-pill`, `.toast`, `.round` from `styles.css`. | none |

Shared helpers (fine to put in `ReviewDeck.tsx` or a small `format.ts`): `formatPrice(card)`, `formatFacts(card)`, `formatDistance(card, centerLabel)`, `flagLabel(flag)`, `sourceLabel(source)`, `formatFound(iso, now)`. These are what the component tests should hit together with the shortcut and empty-state tests.

Also touched: `main.tsx` (route), `components/TopBar.tsx` (Listings entry, phone overflow), `components/CloudAccount.tsx` (`purpose` prop).

## 10. Deliberately left out

- **Swipe-to-decide gestures:** too easy to Pass by accident. Buttons and keys only.
- **A map view and a map of distances.** The distance number is enough for M1.
- **A separate apartment detail page or modal.** The deck card is the detail view; shortlist cards link to the ad.
- **Notes, ratings, tags, or "maybe".** Two decisions only.
- **Sorting controls.** Review is newest-first; the shortlist is most-recently-liked first.
- **Price history.** It's stored but not shown yet.
- **Creating or deleting more than one search.** Editing the one search is enough for M1.
- **Re-running the scraper from the UI.** It runs on the Mac on a schedule; the UI only reports.
- **Zillow and Apartments.com.** They appear automatically once their runs exist (Task 13+).
- **Contacting landlords, saving ads offline, sharing the shortlist.**
- **Keyboard shortcuts on the Shortlist.** It's a browsing view; L/X there would be ambiguous.
- **A theme toggle on this route.** It follows the existing panel preference.

## 11. Addendum: rooms, "New today", count and phone header (AGE-27, AGE-28)

- **Include rooms** is a switch (the existing `.switch`) labelled "Include rooms", off by default and remembered per browser (`localStorage`, `listings.includeRooms`; storage errors are ignored and it just isn't remembered). It sits right-aligned above the deck and in the Shortlist filter bar, and both share one value. Changing it reloads the deck, the shortlist and the liked count from the start (cursor reset).
- A card whose `kind` is `room` shows a small pill "Room in a shared home" on the photo, bottom-left (same look as the "Possibly no longer listed" pill, which stays top-left).
- **"New today"** appears only for an apartment first seen at or after the start of the latest **ok** Craigslist check (`latestRuns[].lastOkStartedAt`). The same day but earlier (for example an interrupted attempt created it) reads "Found today". With no ok check on record the line reads "Found today" or the older wording; it never claims "New today".
- **"N left to review"** is the server's total from the last load, less the decisions made here that the server had not yet saved when that load began (plus undos not yet saved). Loading the next batch never resets it.
- **Phone header (390 px):** the tab buttons and their counts tighten, and the account button drops its chevron, so everything stays inside the pill.

## 12. Addendum: minimap on each card (AGE-46)

- **Where:** `MiniMap` sits under the distance line on the deck's facts panel and under the city line on each shortlist card (150 px tall, 14 px radius, full width of its column; same at 390 px).
- **Map:** Leaflet with OpenStreetMap tiles (no key). The attribution "© OpenStreetMap" stays visible and clickable. The map is not draggable or zoomable; the whole map is one link that opens the spot in OpenStreetMap in a new tab ("Open this location in OpenStreetMap"). Its bottom 18 px are left free for the attribution link.
- **Markers:** the apartment is a round `--like`-coloured dot; the search centre (e.g. Fremont) is a dark rounded square. A small key at the top-left names both ("Apartment", "Fremont"). The view fits both markers (padding 22 px, never closer than zoom 15).
- **No coordinates:** a quiet inset row, pin icon + "Location not listed · San Jose" (city omitted when unknown). No map and no tiles are requested; no pin is ever invented.
- **Lazy:** Leaflet is imported and the map built only when the element is within 100 px of the viewport (IntersectionObserver). The deck renders only the current card, so it builds one map at a time; the shortlist builds maps as cards scroll in.
- **"Approximate":** not shown. The geocoder does not record how precise a location was (see report), so there is nothing true to label with.

## 13. Addendum: rule filters (AGE-52)

- **Filters button:** a 40 px `.glass-inset` pill, `ListFilter` icon + "Filters", with a small dark count badge when filters are set ("Filters, 3 set" to screen readers; one per kind of filter, so two sites count once). `aria-expanded` / `aria-controls` point at the panel. On Review it sits left of "Include rooms" above the deck; on Shortlist it is the first pill of the filter row (it replaces the fixed City select). 36 px at ≤760 px.
- **Panel:** inline under that row (not a popover), `.glass`, radius 18 px, full content width, the same at 390 px (no sideways page scroll). Opening it on one tab opens it on the other. Sections, top to bottom:
  - **Sites:** toggle chips (`aria-pressed`) for the sites present in this search's apartments only: "Craigslist", "Zillow", "Apartments.com" ("Test data" for fixtures). An apartment passes if **any** of its ads is from a chosen site.
  - **Cities:** toggle chips for the cities present in this search's apartments (A to Z, spellings merged). Any of the chosen cities. An apartment with no city is hidden while a city is chosen. A remembered city that is no longer present stays shown (pressed) so it can be turned off.
  - **At least:** Beds (Any, 1+ … 4+ bd), Baths (Any, 1+, 1.5+, 2+, 3+ ba), Size (Any, 500+ … 1,500+ sq ft); note "Apartments whose ad doesn't say are kept."
  - Footer: **Has photos** switch (its own photos, or a building's Google photos, the same rule as photos-first ordering) and **Clear filters** (dimmed when nothing is set).
  - Chosen chips use the dark contrast fill; never blue, never the Like colour.
- **States:** sites and cities load when the panel first opens ("Loading…" in each section); on failure one line "Couldn't load the sites and cities." + Try again. Minimums and Has photos work regardless.
- **Behaviour:** all filters AND together and with the search. They apply on the server before anything else and reload the deck and the shortlist from the start, like Include rooms. They are shared by Review and Shortlist and remembered in this browser per account (`localStorage`, `listings.filters.<user id>`; damaged values are ignored and storage errors mean it just isn't remembered). The Shortlist tab's liked count stays unfiltered; the shortlist count reads "2 of 18 liked" while filters are set.
- **Empty:** Review with nothing matching: "No apartments match these filters." [ Clear filters ]. Caught up while filtered: the usual panel plus "Only apartments that match your filters were shown." and a Clear filters button. The shortlist's "Clear filters" clears its own selects and the panel.

## 14. Addendum: the Vibe tab (AGE-54)

- **Tab:** a third tab "Vibe" after Review and Shortlist (no count). URL `?listings=vibe`. Once opened it stays mounted, so its matches survive a look at another tab; coming back re-ranks quietly so apartments decided on Review drop out.
- **Search bar:** a 48 px `.glass-inset` pill with a `Search` icon and the box "Describe the place you want, e.g. high rise, large windows" (`type="search"`, accessible name "Describe the place you want"), then a `.glass-button` pill "Find matches" (Enter also submits; neutral, since warm is for Like). 44 px at ≤760 px.
- **Controls row** (wraps on phone, no sideways scroll):
  1. A slot for the "Rank by collection" picker (Task 8, AGE-55).
  2. "Top 20 / Top 50 / Top 100" select (`aria-label="How many matches"`, default 50). Changing it ranks again with the vibe already worked out.
  3. The shared Filters button (§13) and its panel under the row. The same rule filters as Review and Shortlist; vibe_rank has no max rent or distance filters.
  4. "Show liked" switch, off by default: liked apartments are on the Shortlist, so they're left out unless asked for.
  5. "Include rooms" (§11), the same shared value.
- **States:**
  - Nothing searched yet: panel "**Find apartments by feel**", "Describe what you want in a few words, like “high rise, large windows”. The closest matches come first, judged from their photos and ads." and, muted, "Like and Pass work as usual and never change the order."
  - Blank box and no collection: the line "Describe the place you want, or pick a collection" under the controls. Nothing is sent.
  - First use: panel "**Getting vibe search ready**" with a thin neutral progress bar (`role="progressbar"`, "Downloading the search model"). The line under the title follows the load phase the worker reports:
    - downloading the model: "The search model runs on this device. The first time, it downloads once: 42 of 99 MB." (the only phase with bytes);
    - loading the runtime: "Starting the search model…" (bar full);
    - creating the session: "Almost ready…" (bar full).
    The model runs in a Web Worker and is kept in the browser's cache, so later visits skip the download. With the model already loaded, a new phrase shows the card skeleton instead (no panel flash).
  - Ranking: 8 skeleton cards, as on the Shortlist.
  - Results: a muted line "Best matches for “high rise, large windows” · 50 of 124 ranked" (124 = apartments that could be ranked under the filters), then the shortlist grid (§5.3), best first.
  - Nothing ranked: with filters set, "No apartments match these filters." [ Clear filters ]; without, "**Nothing to rank yet**" "Apartments are ranked once their photos or ads have been looked at. More are added each night."
  - Model failed to load, or its load stalled: "**Vibe search couldn't load.**" [ Try again ] + Details. A load is stopped when the model download's progress hasn't moved for 30 s (the stall rule covers only that phase; the runtime and session phases report no bytes) or the model isn't ready within 5 minutes overall. The worker is ended and Try again starts a fresh one; files already downloaded stay in the browser cache. The 5-minute cap means a first load (about 126 MB with the runtime) needs roughly 3.5 Mbps or better.
  - Ranking failed: "**Couldn't rank your apartments.**" "Check your connection and try again." [ Try again ] + Details.
  - Every match decided: "You've decided on every match. Try another description."
- **Cards:** the shortlist card (photos, Google rating and photos, minimap, flags), with:
  - the best-matching photo first in the carousel;
  - under the rating, "Matched: city view, high rise": the vocabulary tags found on its photos, in plain words ("floor-to-ceiling windows", "in-unit laundry", "living room");
  - for an apartment whose photos have no vectors yet, a neutral inset chip "Ranked on ad text" (title: "Its photos haven't been looked at yet, so it was matched on its ad's words.");
  - two equal buttons, Pass (glass) and Like (warm), 40 px. A liked card (with "Show liked") reads "Liked", pressed.
  - Like or Pass: the card slides 40 px right/left and fades (180 ms), then leaves the list. The Shortlist count and the Review deck follow. If the save fails, the card comes back in its place with the toast "Couldn't save that. The apartment is back. Try again." No undo stack here; the Shortlist is where a decision is changed.
- **No keyboard shortcuts** on this tab (it has a text box, and L/X would be ambiguous in a grid).
- **Where the files come from:** the model files from the Hugging Face Hub (pinned commit). The onnxruntime-web runtime (`ort-wasm-simd-threaded*.wasm` / `.mjs`, pinned exactly to the version transformers.js 4.3.2 uses) is served from our own origin by Vite in dev and in the build, never from jsdelivr. The asyncify wasm is 26.9 MB (the plain one, used on Safari below 26 without WebGPU, is 14.3 MB). **For later:** some static hosts cap file size (Cloudflare Pages: 25 MiB per file), which the asyncify wasm exceeds; pick a host without that limit, or serve those two files from a bucket/CDN on our own domain.
- A re-rank (K, filters, Show liked, rooms, coming back to the tab) never brings back a card decided here this session, or one whose Like/Pass from any tab is still being saved.
- **Icons:** `Search` in the box. No new colours: the progress bar is `--ink-soft`; only Like uses `--like`.
