import { useEffect, type ReactNode } from "react";
import { Box, X } from "lucide-react";
import { Button } from "../components/Button";

/** "Build 3D home": visible everywhere, not available until M2. */
export function BuildButton({ compact = false }: { compact?: boolean }) {
  return (
    <button
      type="button"
      className={`build-3d glass-button${compact ? " compact" : ""}`}
      aria-disabled="true"
      aria-label="Build 3D home (coming soon)"
      title="Coming soon"
      data-tip="Coming soon"
      onClick={(e) => e.preventDefault()}
    >
      <Box size={15} />
      {!compact && <span>Build 3D home</span>}
    </button>
  );
}

export function Chips({ labels }: { labels: string[] }) {
  if (!labels.length) return null;
  return (
    <ul className="flag-chips" aria-label="About this information">
      {labels.map((l) => (
        <li key={l} className="flag-chip glass-inset">
          {l}
        </li>
      ))}
    </ul>
  );
}

/** A centred error panel with the raw message tucked under "Details". */
export function ErrorPanel({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}) {
  return (
    <div className="listings-panel glass" role="alert">
      <h2>Couldn't load your apartments.</h2>
      <p>Check your connection and try again.</p>
      <button className="glass-button pill-button" onClick={onRetry}>
        Try again
      </button>
      <details className="run-details">
        <summary>Details</summary>
        <p>{message}</p>
      </details>
    </div>
  );
}

/** One toast at a time; dismissed after 6 s or with ×. */
export function Toast({
  message,
  onDismiss,
}: {
  message: string | null;
  onDismiss: () => void;
}) {
  useEffect(() => {
    if (!message) return;
    const t = setTimeout(onDismiss, 6000);
    return () => clearTimeout(t);
  }, [message, onDismiss]);
  if (!message) return null;
  return (
    <div className="toast glass listings-toast" role="status">
      <span>{message}</span>
      <Button
        label="Dismiss notification"
        className="tiny-button"
        onClick={onDismiss}
      >
        <X size={14} />
      </Button>
    </div>
  );
}

export function EmptyPanel({
  title,
  children,
}: {
  title: string;
  children?: ReactNode;
}) {
  return (
    <div className="listings-panel glass">
      <h2>{title}</h2>
      {children}
    </div>
  );
}

/** "Include rooms" switch, shared by the deck and the shortlist (AGE-27). */
export function IncludeRoomsSwitch({
  on,
  onChange,
}: {
  on: boolean;
  onChange: (on: boolean) => void;
}) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-checked={on}
      onClick={() => onChange(!on)}
    >
      <span className="switch-track" aria-hidden="true">
        <span className="switch-thumb" />
      </span>
      Include rooms
    </button>
  );
}

/** Small badge for a room in a shared home (AGE-27). */
export function RoomBadge() {
  return (
    <span className="room-badge" title="This is a room, not a whole apartment.">
      Room in a shared home
    </span>
  );
}
