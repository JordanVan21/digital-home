import { useEffect, useRef, useState } from "react";
import { useStore } from "zustand";
import {
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Home,
  X,
} from "lucide-react";
import { editor } from "../state/editor";
import { Button } from "./Button";
import { FloatingPanel, usePhoneLayout } from "./FloatingPanel";
import {
  loadRoomListing,
  signPlanImage,
  type RoomListing,
} from "../listings/roomListing";

const money = (cents: number) =>
  `$${Math.round(cents / 100).toLocaleString("en-US")}`;
const count = (n: number) => String(Number.isInteger(n) ? n : n.toFixed(1));
function facts(l: RoomListing) {
  const out: string[] = [];
  if (l.beds != null) out.push(l.beds === 0 ? "Studio" : `${count(l.beds)} bed`);
  if (l.baths != null) out.push(`${count(l.baths)} bath`);
  if (l.sqftMin != null)
    out.push(`${l.sqftMin.toLocaleString("en-US")} sq ft`);
  if (l.rentMinCents != null) out.push(`from ${money(l.rentMinCents)}/mo`);
  return out;
}

/** "Terra House Apartments" + "A1" -> "Terra House A1", for the collapsed chip. */
export function listingChipName(l: Pick<RoomListing, "building" | "unitLabel">) {
  const building = l.building.replace(/\s+(apartment homes|apartments|residences)$/i, "").trim() || l.building;
  return `${building} ${l.unitLabel}`.trim();
}

type Shot = { src: string; alt: string };

/** Full-screen viewer. Arrow keys and Escape work here and never reach the editor's shortcuts. */
function Lightbox({
  shots,
  index,
  onIndex,
  onClose,
}: {
  shots: Shot[];
  index: number;
  onIndex: (i: number) => void;
  onClose: () => void;
}) {
  const many = shots.length > 1;
  const step = (d: number) => onIndex((index + d + shots.length) % shots.length);
  const stepRef = useRef(step);
  stepRef.current = step;
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      else if (e.key === "ArrowRight" && many) stepRef.current(1);
      else if (e.key === "ArrowLeft" && many) stepRef.current(-1);
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener("keydown", key, true);
    return () => window.removeEventListener("keydown", key, true);
  }, [many, onClose]);
  const shot = shots[index];
  return (
    <div
      className="listing-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={shot.alt}
      onClick={onClose}
    >
      <Button
        label="Close"
        className="lightbox-close glass-button"
        onClick={onClose}
      >
        <X size={18} />
      </Button>
      {many && (
        <Button
          label="Previous photo"
          className="lightbox-step lightbox-prev glass-button"
          onClick={(e) => {
            e.stopPropagation();
            step(-1);
          }}
        >
          <ChevronLeft size={22} />
        </Button>
      )}
      <img
        src={shot.src}
        alt={shot.alt}
        referrerPolicy="no-referrer"
        onClick={(e) => e.stopPropagation()}
      />
      {many && (
        <Button
          label="Next photo"
          className="lightbox-step lightbox-next glass-button"
          onClick={(e) => {
            e.stopPropagation();
            step(1);
          }}
        >
          <ChevronRight size={22} />
        </Button>
      )}
      {many && (
        <span className="lightbox-count" aria-live="polite">
          {index + 1} of {shots.length}
        </span>
      )}
    </div>
  );
}

/**
 * Listing details for a rebuilt apartment: floor plan, photos and links.
 * Renders nothing for rooms that are not linked to a saved listing.
 */
export function ListingPanel({ roomId }: { roomId: string }) {
  const [state, setState] = useState<
    | { kind: "loading" }
    | { kind: "none" }
    | { kind: "error" }
    | { kind: "ready"; listing: RoomListing; plan: string | null }
  >({ kind: "loading" });
  // Starts as a small chip so the house stays in view; a click opens the details.
  const [open, setOpen] = useState(false);
  const phone = usePhoneLayout();
  const [view, setView] = useState<
    { set: "plan" | "photos"; index: number } | null
  >(null);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    setState({ kind: "loading" });
    setView(null);
    loadRoomListing(roomId)
      .then(async (listing) => {
        if (!live) return;
        if (!listing) return setState({ kind: "none" });
        const plan = await signPlanImage(listing.planImages).catch(() => null);
        if (live) setState({ kind: "ready", listing, plan });
      })
      .catch(() => live && setState({ kind: "error" }));
    return () => {
      live = false;
    };
  }, [roomId, tries]);

  if (state.kind === "none") return null;
  if (state.kind === "loading") return null;
  const body =
    state.kind === "error" ? (
      <div className="listing-body">
        <p className="subtle">Couldn’t load the listing for this home.</p>
        <Button
          label="Try again"
          className="secondary-button"
          onClick={() => setTries((n) => n + 1)}
        >
          Try again
        </Button>
      </div>
    ) : (
      <ListingBody
        listing={state.listing}
        plan={state.plan}
        onView={setView}
      />
    );
  const shots: Shot[] =
    state.kind === "ready"
      ? view?.set === "plan" && state.plan
        ? [{ src: state.plan, alt: `Floor plan, ${state.listing.unitLabel}` }]
        : state.listing.photos.map((src, i) => ({
            src,
            alt: `${state.listing.building}, photo ${i + 1}`,
          }))
      : [];
  return (
    <>
      <FloatingPanel
        id="listing"
        label="Listing"
        as="aside"
        aria-label="Listing"
        className={`listing-panel glass${open ? "" : " is-collapsed"}`}
        sheet={phone && open}
      >
        <button
          type="button"
          className="panel-toggle"
          aria-expanded={open}
          title={open ? "Hide the listing" : "Show the listing: floor plan, photos and links"}
          onClick={() => setOpen(!open)}
        >
          <Home size={14} aria-hidden />
          <span className="panel-toggle-text">
            {state.kind === "ready" && !open ? `Listing · ${listingChipName(state.listing)}` : "Listing"}
          </span>
          <ChevronDown size={14} className="panel-chevron" aria-hidden />
        </button>
        {open && body}
      </FloatingPanel>
      {view && shots[view.index] && (
        <Lightbox
          shots={shots}
          index={view.index}
          onIndex={(index) => setView({ ...view, index })}
          onClose={() => setView(null)}
        />
      )}
    </>
  );
}

function ListingBody({
  listing,
  plan,
  onView,
}: {
  listing: RoomListing;
  plan: string | null;
  onView: (v: { set: "plan" | "photos"; index: number }) => void;
}) {
  const f = facts(listing);
  return (
    <div className="listing-body">
      <h2>{listing.building}</h2>
      <p className="subtle">
        {listing.unitLabel}
        {f.length > 0 && ` · ${f.join(" · ")}`}
      </p>
      {listing.address && <p className="subtle">{listing.address}</p>}
      <section className="inspector-section">
        <h3>Floor plan</h3>
        {plan ? (
          <button
            type="button"
            className="listing-plan"
            aria-label="Enlarge floor plan"
            onClick={() => onView({ set: "plan", index: 0 })}
          >
            <img src={plan} alt={`Floor plan, ${listing.unitLabel}`} />
          </button>
        ) : (
          <p className="subtle">No floor plan image for this home.</p>
        )}
      </section>
      <section className="inspector-section">
        <h3>Photos</h3>
        {listing.photos.length > 0 ? (
          <ul className="listing-photos">
            {listing.photos.map((src, i) => (
              <li key={src}>
                <button
                  type="button"
                  aria-label={`Enlarge photo ${i + 1} of ${listing.photos.length}`}
                  onClick={() => onView({ set: "photos", index: i })}
                >
                  <img
                    src={src}
                    alt={`${listing.building}, photo ${i + 1}`}
                    loading="lazy"
                    referrerPolicy="no-referrer"
                  />
                </button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="subtle">No photos saved for this building.</p>
        )}
      </section>
      <div className="listing-links">
        {listing.sourceUrl && (
          <a href={listing.sourceUrl} target="_blank" rel="noreferrer">
            View on Apartment List <ExternalLink size={12} />
          </a>
        )}
        {listing.website && (
          <a href={listing.website} target="_blank" rel="noreferrer">
            Building website <ExternalLink size={12} />
          </a>
        )}
      </div>
    </div>
  );
}

/** Mounted in the editor: follows whichever room is open. */
export function RoomListingPanel() {
  const roomId = useStore(editor.room, (s) => s.room.roomId);
  return <ListingPanel roomId={roomId} />;
}
