import { useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  ChevronLeft,
  ChevronRight,
  ImageOff,
} from "lucide-react";
import type { UnitCard } from "./data";
import {
  cardPhotos,
  GooglePhotoCredit,
  GoogleRating,
  useGooglePlace,
  useSeenRef,
} from "./GooglePlace";
import { MiniMap } from "./MiniMap";
import {
  centerName,
  flagChips,
  formatFacts,
  formatPrice,
  heading,
  sortedAds,
  sourceLabel,
} from "./format";
import { Chips, RoomBadge } from "./ui";

/**
 * One apartment as a grid card: photos (its own, else the building's Google photos), price,
 * facts, place, Google rating, minimap and flags. Shared by the Shortlist and Vibe grids; each
 * adds its own decision controls as `children`, and `extra` goes between the rating and the map.
 */
export function CardShell({
  card,
  centerLabel,
  center,
  className = "",
  extra,
  children,
}: {
  card: UnitCard;
  centerLabel: string;
  center?: { lat: number; lon: number } | null;
  className?: string;
  extra?: ReactNode;
  children?: ReactNode;
}) {
  const [photo, setPhoto] = useState(0);
  const [failed, setFailed] = useState(false);
  // Google data is fetched only once the card scrolls into view.
  const [cardRef, seen] = useSeenRef<HTMLElement>();
  const place = useGooglePlace(card, seen);
  const { srcs, google } = cardPhotos(card, place);
  const price = formatPrice(card);
  const n = srcs.length;
  const city = [
    card.city,
    card.distanceMiles === null
      ? null
      : `${card.distanceMiles.toFixed(1)} mi from ${centerName(centerLabel)}`,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <article
      ref={cardRef}
      className={`short-card glass ${className}`.trim()}
      aria-label={heading(card)}
    >
      <div className="short-photo">
        {n === 0 || failed ? (
          <div className="photo-missing">
            <ImageOff size={22} />
            <p>{n === 0 ? "No photos in this ad" : "Photo unavailable"}</p>
          </div>
        ) : (
          <img
            src={srcs[photo]}
            alt={`Photo ${photo + 1} of ${heading(card)}`}
            loading="lazy"
            onClick={() => setPhoto((photo + 1) % n)}
            onError={() => setFailed(true)}
          />
        )}
        {card.kind === "room" && <RoomBadge />}
        {card.status === "possibly_gone" && (
          <span
            className="gone-badge"
            title="None of its ads have been seen for 3 days."
          >
            Possibly no longer listed
          </span>
        )}
        {n >= 2 && !failed && (
          <>
            <button
              className="photo-arrow prev"
              aria-label="Previous photo"
              title="Previous photo"
              disabled={photo === 0}
              onClick={() => setPhoto(photo - 1)}
            >
              <ChevronLeft size={18} />
            </button>
            <button
              className="photo-arrow next"
              aria-label="Next photo"
              title="Next photo"
              disabled={photo === n - 1}
              onClick={() => setPhoto(photo + 1)}
            >
              <ChevronRight size={18} />
            </button>
          </>
        )}
      </div>
      {google && !failed && <GooglePhotoCredit photo={google[photo]} />}
      <div className="short-body">
        <p className={`short-price${price.known ? "" : " unknown"}`}>
          {price.text}
          {price.known && price.monthly && <small> /mo</small>}
        </p>
        <p className="short-facts">{formatFacts(card)}</p>
        <p className="short-heading" title={heading(card)}>
          {heading(card)}
        </p>
        {city && <p className="short-city muted">{city}</p>}
        <GoogleRating place={place} className="short-rating" />
        {extra}
        <MiniMap
          point={
            card.lat !== null && card.lon !== null
              ? { lat: card.lat, lon: card.lon }
              : null
          }
          center={center}
          centerLabel={centerLabel}
          city={card.city}
        />
        <Chips labels={flagChips(card)} />
        {children}
      </div>
    </article>
  );
}

/** "{Source} ↗" to the cheapest ad ("{Source} +1 ↗" with more ads; the title lists them all). */
export function SourceLink({ card }: { card: UnitCard }) {
  const ads = sortedAds(card);
  if (!ads[0]) return null;
  return (
    <a
      className="short-source"
      href={ads[0].url}
      target="_blank"
      rel="noopener noreferrer"
      title={ads.map((a) => a.title || sourceLabel(a.source)).join("\n")}
    >
      {sourceLabel(ads[0].source)}
      {ads.length > 1 ? ` +${ads.length - 1}` : ""} <ArrowUpRight size={13} />
    </a>
  );
}
