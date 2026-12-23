import sharp from "sharp";
import { USER_AGENT } from "./http";

/** One shared implementation of the distance; the matcher uses the same one. */
export { hammingDistance as hamming } from "@house/listings";

const FETCH_TIMEOUT_MS = 15_000;

/**
 * 64-bit difference hash: grayscale, squash to 9x8, then each bit says whether a
 * pixel is brighter than its right-hand neighbour. Robust to resizing and
 * recompression; returned as an unsigned bigint.
 */
export async function dHash(image: Buffer): Promise<bigint> {
  const px = await sharp(image)
    .grayscale()
    .resize(9, 8, { fit: "fill" })
    .raw()
    .toBuffer();
  let h = 0n;
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      const left = px[y * 9 + x]!;
      const right = px[y * 9 + x + 1]!;
      h = (h << 1n) | (left > right ? 1n : 0n);
    }
  }
  return h;
}

/** Fetch and hash a photo. A photo that cannot be fetched or decoded yields null, never an error. */
export async function hashPhotoUrl(url: string): Promise<bigint | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": USER_AGENT },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return await dHash(Buffer.from(await res.arrayBuffer()));
  } catch {
    return null;
  }
}
