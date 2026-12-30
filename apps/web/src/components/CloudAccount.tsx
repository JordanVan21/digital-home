import { useEffect, useRef, useState } from "react";
import { CloudUpload, LogOut, UserRound } from "lucide-react";
import { loadCloudRooms, signOutCloud, supabase } from "../state/cloud";

// Loaded on demand so the listings route never creates the editor.
const loadEditor = () => import("../state/editor").then((m) => m.editor);

const COPY = {
  rooms: {
    signedIn: "My scans",
    signInLabel: "Sign in to open your scans",
    title: "Open your scans",
    body: "Sign in with the same account as the House iPhone app.",
  },
  listings: {
    signedIn: "Account",
    signInLabel: "Sign in",
    title: "Sign in to House",
    body: "Your search, likes and passes are saved to your account.",
  },
} as const;

type Purpose = keyof typeof COPY;

/** Email + password form; inline on the listings sign-in panel, or in the account menu. */
export function CloudSignInForm({
  purpose = "rooms",
  onSignedIn,
  showIntro = true,
}: {
  purpose?: Purpose;
  onSignedIn: (email: string) => void | Promise<void>;
  showIntro?: boolean;
}) {
  const copy = COPY[purpose];
  const [form, setForm] = useState({ email: "", password: "" });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const signIn = async () => {
    setBusy(true);
    setError(null);
    const { data, error } = await supabase.auth.signInWithPassword(form);
    if (error) {
      setError(error.message);
      setBusy(false);
      return;
    }
    await onSignedIn(data.user.email ?? form.email);
    setBusy(false);
  };
  return (
    <form
      className="cloud-signin"
      onSubmit={(e) => {
        e.preventDefault();
        void signIn();
      }}
    >
      {showIntro && (
        <>
          <p className="cloud-title">{copy.title}</p>
          <p>{copy.body}</p>
        </>
      )}
      <input
        type="email"
        placeholder="Email"
        aria-label="Email"
        autoComplete="username"
        value={form.email}
        onChange={(e) => setForm({ ...form, email: e.target.value })}
      />
      <input
        type="password"
        placeholder="Password"
        aria-label="Password"
        autoComplete="current-password"
        value={form.password}
        onChange={(e) => setForm({ ...form, password: e.target.value })}
      />
      {error && <p className="cloud-error">{error}</p>}
      <button
        type="submit"
        className="cloud-submit"
        disabled={busy || !form.email || !form.password}
      >
        <span>{busy ? "Signing in…" : "Sign in"}</span>
      </button>
    </form>
  );
}

/**
 * Sign in with the same account as the iPhone app to open its scanned rooms.
 * Signing in adds them to the room switcher and opens the newest one.
 * With `purpose="listings"` the copy is about apartments and no rooms are loaded.
 */
export function CloudAccount({
  purpose = "rooms",
  onSignedIn,
}: {
  purpose?: Purpose;
  onSignedIn?: () => void;
} = {}) {
  const copy = COPY[purpose];
  const [email, setEmail] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);

  useEffect(() => {
    void supabase.auth
      .getSession()
      .then(({ data }) => setEmail(data.session?.user.email ?? null));
    const { data } = supabase.auth.onAuthStateChange((_event, session) =>
      setEmail(session?.user.email ?? null),
    );
    return () => data.subscription.unsubscribe();
  }, []);
  useEffect(() => {
    if (!open) return;
    const close = (e: PointerEvent) => {
      if (!container.current?.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [open]);

  const signedIn = async (address: string) => {
    setEmail(address);
    if (purpose === "listings") {
      setOpen(false);
      onSignedIn?.();
      return;
    }
    const ids = await loadCloudRooms();
    setOpen(false);
    const editor = await loadEditor();
    // A rebuilt apartment opens whole (its house view).
    const { houseViewForRoom } = await import("../state/house");
    if (ids[0]) await editor.switchRoom(houseViewForRoom(ids[0]) ?? ids[0]);
    editor.notify(
      ids.length
        ? `Loaded ${ids.length} scanned room${ids.length === 1 ? "" : "s"}.`
        : "Signed in. No processed scans yet.",
    );
    onSignedIn?.();
  };

  const signOut = async () => {
    setOpen(false);
    await signOutCloud();
    setEmail(null);
    if (purpose === "rooms")
      (await loadEditor()).notify("Signed out. Scanned rooms stay on the server.");
  };

  return (
    <div className="menu-container" ref={container}>
      <button
        className="room-switcher glass-inset"
        aria-label={email ? `Account: ${email}` : copy.signInLabel}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        {email || purpose === "listings" ? (
          <UserRound size={16} />
        ) : (
          <CloudUpload size={16} />
        )}
        <span>{email ? copy.signedIn : "Sign in"}</span>
      </button>
      {open && (
        <div className="room-menu cloud-menu glass" role="dialog" aria-label="Account">
          {email ? (
            <>
              <p className="cloud-account-email">{email}</p>
              <button onClick={() => void signOut()}>
                <LogOut size={14} />
                <span>Sign out</span>
              </button>
            </>
          ) : (
            <CloudSignInForm purpose={purpose} onSignedIn={signedIn} />
          )}
        </div>
      )}
    </div>
  );
}
