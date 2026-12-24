/**
 * The one embedding model for vibe search (AGE-48). The worker embeds listing photos
 * and ad text with it; the web app embeds queries with the same id, so vectors share
 * one space. Changing either value means re-embedding every stored vector.
 * Decision and numbers: docs/superpowers/specs/2026-12-23-vibe-model-choice.md.
 */
export const EMBED_MODEL = "Xenova/siglip-base-patch16-224";
export const EMBED_DIM = 768;
