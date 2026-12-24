# Vibe search: embedding model choice (AGE-48)

**Decision (recommended, pending orchestrator review of the contact sheets):**
`Xenova/siglip-base-patch16-224`, **768 dimensions**, `@huggingface/transformers` **4.3.2** (exact pin).
`EMBED_MODEL` / `EMBED_DIM` live in `packages/contracts/src/embedding.ts`. To switch to CLIP, set them to
`Xenova/clip-vit-base-patch32` / `512`. `model.ts` and its test work unchanged for both models.

## Method

- **Photos:** 200 real Craigslist photos, read-only from `listing_postings`. These are the first and middle photo of the 100 most recently seen postings. They were downloaded once at 1.1 s spacing and cached in `.superpowers/sdd/vibe/photos/` (git-ignored).
- **Phrases:** 30 in total.
  - The executive's 4: high rise, large windows, floor to ceiling windows, city view.
  - 26 covering the tag vocabulary.
  - Phrases are embedded raw, as a user would type them, with no prompt template.
- **Script:** `pnpm --filter @house/listings-worker model-sanity` (`apps/listings-worker/scripts/model-sanity.ts`).
- **Contact sheets** (local files, top 10 per phrase):
  - `.superpowers/sdd/vibe/contact-clip-vit-base-patch32.html`
  - `.superpowers/sdd/vibe/contact-siglip-base-patch16-224.html`
- **Raw rankings:** `results-*.json` in the same folder.
- **Precision@10:** judged by eye from the sheets by the backend agent. A hit is a photo that clearly shows the phrase.
  - Judgements on subjective phrases (dated interior, bedroom among empty rooms) are rough.
  - Duplicate reposts of one photo each count as a hit. The 200-photo set has some reposts; Task 3's dedupe removes them in production.
  - Where the set holds fewer than 10 true matches (floor plans: 4; in-unit laundry: 1), both models are capped.

## Precision@10 (hits out of 10)

| # | Phrase | CLIP B/32 | SigLIP B/16 |
|---|---|---|---|
| 1 | **high rise** | 2 | **5** |
| 2 | **large windows** | 5 | **8** |
| 3 | **floor to ceiling windows** | 4 | **6** |
| 4 | **city view** | **7** | 5 |
| 5 | low rise apartment building | 4 | **9** |
| 6 | townhouse | 4 | **8** |
| 7 | hill view | 2 | 3 |
| 8 | water view | 1 | 2 |
| 9 | balcony | 3 | **9** |
| 10 | natural light | 7 | 8 |
| 11 | dark room | 3 | 4 |
| 12 | modern interior | 5 | **8** |
| 13 | updated kitchen | 6 | **10** |
| 14 | dated interior | 4 | 4 |
| 15 | hardwood floors | 9 | 9 |
| 16 | carpet | 4 | **7** |
| 17 | tile floor | 2 | 2 |
| 18 | high ceilings | 4 | 4 |
| 19 | open plan living room | 4 | 6 |
| 20 | in-unit washer and dryer | 1 | 1 |
| 21 | swimming pool | 10 | 10 |
| 22 | gym | 6 | 6 |
| 23 | doorman lobby | 3 | 5 |
| 24 | building exterior | 9 | 10 |
| 25 | kitchen | 9 | 10 |
| 26 | bathroom | 9 | 10 |
| 27 | bedroom | **5** | 3 |
| 28 | living room | **5** | 4 |
| 29 | floor plan | 4 | 4 |
| 30 | small cottage with garden | 1 | 3 |
| | **Executive's 4** | **18 / 40** | **24 / 40** |
| | **All 30** | **142 / 300 (0.47)** | **183 / 300 (0.61)** |

How the models fail:
- **CLIP B/32** ranks floor plans and generic interiors at the top of "high rise", "townhouse" and "low rise". It finds architecture poorly.
- **SigLIP** is markedly better on building type, windows, balconies and finish (modern/updated). It loses on city view, and on bedroom/living room, where it prefers empty rooms.
- **Neither** finds water/hill views, tile or laundry well. Codex tags (Task 4) are meant to cover those.

The gap (0.61 vs 0.47, and 24 vs 18 on the executive's phrases) is not a tie, so the "ties go to CLIP" rule does not apply.

## Speed and size

These are second-run numbers, on CPU with fp32 and batches of 8, on this Mac.

| | CLIP B/32 | SigLIP B/16 |
|---|---|---|
| Image embed | **15 ms/image** | **49 ms/image** (54 on a cold first run) |
| Text embed (worker) | ~1 ms/phrase | ~13 ms/phrase |
| Worker weights fp32 (vision + text) | 352 + 254 MB | 372 + 441 MB |
| Backfill of 16k photos (2k units × 8) | ~4 min | ~13 min |

SigLIP's cost is about 3× CLIP's per image and 1.5× the vector storage (768 vs 512). Both are small at this scale.

## Browser (web app embeds queries with the same model)

**Setup:** `dist/transformers.js` 4.3.2 (the self-contained web build, wasm backend), run in Playwright's headless Chromium. Each model was loaded from the Hub by the same model id, then compared with worker fp32 on the 30 phrases × 200 photos.

| Browser text dtype | Download | SigLIP cos vs fp32 (min / mean) | SigLIP top-10 overlap | CLIP top-10 overlap |
|---|---|---|---|---|
| **fp16** | SigLIP 221 MB, CLIP 127 MB | 1.0000 / 1.0000 | **10.0 / 10** | 10.0 / 10 |
| q4f16 | SigLIP 99 MB | 0.989 / 0.996 | 9.1 (min 6) | not run |
| q8 (`_quantized`) | SigLIP 112 MB, CLIP 65 MB | 0.935 / 0.985 | 8.4 (min 5) | **5.9 (min 3)** |

- **Recommendation for the web task:** load the text model with `dtype: "fp16"`.
  - It reproduces the worker's fp32 vectors exactly.
  - It takes ~210 ms per query on wasm.
  - The download (221 MB, cached by the browser after the first query) is the price.
  - q4f16 is the fallback if the download is too heavy.
- **Avoid q8 in the browser.**
  - On node's CPU kernels, q8 matches fp32 well: SigLIP text cos ≥ 0.996, top-10 overlap 9.4.
  - On onnxruntime-web's wasm kernels it drifts: browser q8 vs node q8 text cos is only 0.98 (SigLIP) and 0.93 (CLIP).
- **Uploaded reference photos** need the vision model in the browser too.
  - SigLIP vision: fp16 is 186 MB, q8 is 99.5 MB.
  - Browser q8 image vs worker fp32: cos 0.94.
  - fp16 vision was not measured; the text result suggests it matches.
- **SigLIP specifics:**
  - The text side needs `padding: "max_length", max_length: 64`.
  - Embeddings are `pooler_output`, L2-normalized.

## Notes for later tasks

- **Score scale differs by model.**
  - SigLIP cosines sit around 0.0–0.12 (top-10 scores for a phrase span ~0.03–0.1). CLIP's sit around 0.22–0.33.
  - The spec's blend (0.6 photo + 0.25 text + 0.15 tag score) mixes cosines with a 0–1 tag score. With SigLIP, the tag term will dominate unless cosines are rescaled first, for example min-max within the candidate set or a fixed affine map.
  - Thresholds must not be copied from CLIP examples.
- **Dimension:** the spec text says `vector(512)`; the migration must use `EMBED_DIM` (768). HNSW supports up to 2000 dims.
- **Model cache:** weights cache in `~/.cache/digital-home/transformers` (override with `EMBED_MODEL_CACHE`), outside `node_modules`.
  - The first run of `model.test.ts` downloads ~800 MB. After that it runs offline in ~3 s.
- **Prompt templates:** none are used (raw phrases). A template such as "a photo of …" was not evaluated.
