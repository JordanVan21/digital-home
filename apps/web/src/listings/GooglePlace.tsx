import { useEffect, useRef, useState, type RefObject } from "react";
import { cachedPlace, loadPlace, type PlaceInfo, type PlacePhoto } from "./places";

/** The few card fields the Google pieces need (deck, shortlist and vibe cards all have them). */
export type PlaceCard = {
  photos: string[];
  placeId: string | null;
  placeKind: "building" | "address" | null;
};

/**
 * Google data for a card once it is visible (AGE-47). Only a `building` match is looked up: a
 * bare address match has no rating or photos and each Details call is billed. Photos are asked
 * for only when the apartment has none of its own. Null until loaded, and null on any failure.
 */
export function useGooglePlace(card: PlaceCard | null | undefined, visible: boolean): PlaceInfo | null {
  const placeId = card?.placeKind === "building" ? card.placeId : null;
  const withPhotos = (card?.photos.length ?? 0) === 0;
  const [, rerender] = useState(0);
  useEffect(() => {
    if (!placeId || !visible || cachedPlace(placeId, withPhotos) !== undefined) return;
    let live = true;
    void loadPlace(placeId, withPhotos).then(() => {
      if (live) rerender((n) => n + 1);
    });
    return () => {
      live = false;
    };
  }, [placeId, withPhotos, visible]);
  if (!placeId || !visible) return null;
  return cachedPlace(placeId, withPhotos) ?? null;
}

/** True once the element has come within `margin` of the viewport (stays true). */
export function useSeen(ref: RefObject<Element | null>, margin = "100px"): boolean {
  const [seen, setSeen] = useState(() => typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const el = ref.current;
    if (seen || !el) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setSeen(true);
          io.disconnect();
        }
      },
      { rootMargin: margin },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [ref, seen, margin]);
  return seen;
}

/** The photos a card shows: its own first; Google's only when it has none. */
export function cardPhotos(card: PlaceCard, place: PlaceInfo | null): { srcs: string[]; google: PlacePhoto[] | null } {
  if (card.photos.length > 0 || !place?.photos.length) return { srcs: card.photos, google: null };
  return { srcs: place.photos.map((p) => p.src), google: place.photos };
}

const COUNT = new Intl.NumberFormat("en-US");

/** "4.0 ★ (127) on Google", linked to the place on Google Maps. Nothing without a rating. */
export function GoogleRating({ place, className = "" }: { place: PlaceInfo | null; className?: string }) {
  if (!place || place.rating === null) return null;
  const text = `${place.rating.toFixed(1)} ★${
    place.userRatingCount === null ? "" : ` (${COUNT.format(place.userRatingCount)})`
  } on Google`;
  const label = `Rated ${place.rating.toFixed(1)} out of 5${
    place.userRatingCount === null ? "" : ` from ${COUNT.format(place.userRatingCount)} reviews`
  } on Google`;
  return (
    <p className={`google-rating ${className}`}>
      {place.googleMapsUri ? (
        <a href={place.googleMapsUri} target="_blank" rel="noopener noreferrer" aria-label={`${label}. Open in Google Maps`} title="Open in Google Maps">
          {text}
        </a>
      ) : (
        <span aria-label={label}>{text}</span>
      )}
    </p>
  );
}

/**
 * The credit line under Google photos: "Photos from Google", the shown photo's authors (linked,
 * as Google requires) and the Google Maps attribution.
 */
export function GooglePhotoCredit({ photo }: { photo: PlacePhoto | undefined }) {
  if (!photo) return null;
  return (
    <p className="google-credit" data-testid="google-credit">
      <span className="google-credit-label">Photos from Google</span>
      {photo.attributions.length > 0 && (
        <span className="google-credit-authors">
          {"Photo: "}
          {photo.attributions.map((a, i) => (
            <span key={`${a.displayName}-${i}`}>
              {i > 0 && ", "}
              {a.uri ? (
                <a href={a.uri} target="_blank" rel="noopener noreferrer">
                  {a.displayName}
                </a>
              ) : (
                a.displayName
              )}
            </span>
          ))}
        </span>
      )}
      <span className="google-maps-attribution" translate="no">
        Google Maps
      </span>
    </p>
  );
}

/** A visible-only wrapper: the ref to observe and whether it has been seen. */
export function useSeenRef<T extends Element>(margin?: string) {
  const ref = useRef<T>(null);
  const seen = useSeen(ref, margin);
  return [ref, seen] as const;
}
