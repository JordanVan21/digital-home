/**
 * The one embedding model for vibe search (AGE-48). The worker embeds listing photos
 * and ad text with it; the web app embeds queries with the same id, so vectors share
 * one space. Changing either value means re-embedding every stored vector.
 * Decision and numbers: docs/superpowers/specs/2026-12-23-vibe-model-choice.md.
 */
export const EMBED_MODEL = "Xenova/siglip-base-patch16-224";
export const EMBED_DIM = 768;
/**
 * The Hugging Face Hub commit of EMBED_MODEL that worker and browser both load (passed
 * as `revision`), so a re-upload of the weights cannot drift the shared vector space.
 */
export const EMBED_REVISION = "4649052661e53c7000355844105f8a1792088239";

/**
 * How unit text vectors are made, stored in `listing_text_embeddings.model` as
 * `<EMBED_MODEL>@<TEXT_EMBED_VERSION>`: the normalized mean of ~40-word chunk vectors
 * (SigLIP reads 64 tokens). Read text rows by this marker; a row with another one is
 * re-embedded. v2: sentences split only at . ! ? followed by whitespace.
 */
export const TEXT_EMBED_VERSION = "chunked-v2";
export const textModelId = (modelId: string = EMBED_MODEL): string => `${modelId}@${TEXT_EMBED_VERSION}`;
